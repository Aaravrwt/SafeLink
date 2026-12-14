import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { attachDeviceSessionCookie, hashDeviceToken } from '@/lib/auth/device';
import {
  checkRateLimit,
  enforceHttps,
  getClientIpHash,
  verifySameOrigin,
  writeAuditLog,
} from '@/lib/security/http';
import { getSupabaseAdmin } from '@/lib/supabase/server';

const redeemSchema = z.object({
  code: z.string().trim().min(6).max(128),
  device_name: z.string().trim().min(1).max(60).optional(),
});

function timingSafeMatch(candidate: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(candidate).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export async function POST(req: NextRequest) {
  const ipHash = getClientIpHash(req);
  const userAgent = req.headers.get('user-agent')?.slice(0, 256) ?? null;

  if (!enforceHttps(req)) {
    return NextResponse.json({ ok: false, error: 'HTTPS_REQUIRED' }, { status: 403 });
  }

  if (!verifySameOrigin(req)) {
    return NextResponse.json({ ok: false, error: 'FORBIDDEN_ORIGIN' }, { status: 403 });
  }

  if (
    !process.env.NEXT_PUBLIC_SUPABASE_URL ||
    !process.env.SUPABASE_SERVICE_ROLE_KEY
  ) {
    return NextResponse.json(
      {
        ok: false,
        error: 'SERVER_NOT_CONFIGURED',
        message: 'Supabase environment variables are not configured in .env.local yet.',
      },
      { status: 503 }
    );
  }

  if (ipHash) {
    const limit = await checkRateLimit(`pairing:redeem:v2:${ipHash}`, 60, 25);
    if (limit.errored) {
      return NextResponse.json(
        {
          ok: false,
          error: 'DATABASE_NOT_READY',
          message:
            'Database schema or service key is not ready (run 0001_initial_schema.sql in Supabase SQL Editor).',
        },
        { status: 503 }
      );
    }
    if (!limit.allowed) {
      await writeAuditLog({
        eventType: 'pairing.redeem_rate_limited',
        actorType: 'anonymous',
        ipHash,
        userAgent,
        outcome: 'rate_limited',
      });
      return NextResponse.json(
        { ok: false, error: 'RATE_LIMITED', message: 'Too many attempts. Please wait 1 minute.' },
        { status: 429, headers: { 'Retry-After': '60' } }
      );
    }
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'INVALID_JSON' }, { status: 400 });
  }

  const parsed = redeemSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, error: 'VALIDATION_ERROR', message: 'Enter a valid pairing password or code.' },
      { status: 400 }
    );
  }

  const rawInput = parsed.data.code.trim();
  const normalized = rawInput.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const nowIso = new Date().toISOString();
  const admin = getSupabaseAdmin();

  let pairingTokenId: string | null = null;
  let tokenLabel: string | null = null;
  let authMethod: 'one_time_token' | 'pairing_password' = 'one_time_token';

  // 1. Try one-time pairing token from device_pairing_tokens
  if (normalized.length >= 6) {
    const codeHash = hashDeviceToken(normalized);
    const { data: tokenRow } = await admin
      .from('device_pairing_tokens')
      .update({ consumed_at: nowIso })
      .eq('token_hash', codeHash)
      .is('consumed_at', null)
      .gt('expires_at', nowIso)
      .select('id, device_label')
      .maybeSingle();

    if (tokenRow) {
      pairingTokenId = tokenRow.id as string;
      tokenLabel = tokenRow.device_label as string;
    }
  }

  // 2. Otherwise check server-only SAESHA_PAIRING_PASSWORD (locked to 1 active device only)
  if (!pairingTokenId) {
    const configuredPassword = process.env.SAESHA_PAIRING_PASSWORD?.trim();
    const passwordMatches =
      Boolean(configuredPassword && configuredPassword.length >= 8) &&
      (timingSafeMatch(rawInput, configuredPassword!) ||
        timingSafeMatch(normalized, configuredPassword!.toUpperCase().replace(/[^A-Z0-9]/g, '')));

    if (!passwordMatches) {
      await writeAuditLog({
        eventType: 'pairing.redeem_rejected',
        actorType: 'anonymous',
        ipHash,
        userAgent,
        outcome: 'rejected',
        details: { reason: 'INVALID_CREDENTIALS' },
      });
      return NextResponse.json(
        { ok: false, error: 'INVALID_OR_EXPIRED_CODE', message: 'Invalid pairing password or code.' },
        { status: 401 }
      );
    }

    // Enforce single-device lock: once Saesha's iPhone is paired, no other device can use this password
    const { count: activeDevicesCount, error: countError } = await admin
      .from('sender_devices')
      .select('id', { count: 'exact', head: true })
      .eq('is_active', true)
      .is('revoked_at', null);

    if (countError) {
      return NextResponse.json({ ok: false, error: 'DEVICE_CHECK_FAILED' }, { status: 500 });
    }

    if ((activeDevicesCount ?? 0) > 0) {
      await writeAuditLog({
        eventType: 'pairing.redeem_rejected',
        actorType: 'anonymous',
        ipHash,
        userAgent,
        outcome: 'rejected',
        details: { reason: 'SINGLE_DEVICE_ALREADY_PAIRED' },
      });
      return NextResponse.json(
        {
          ok: false,
          error: 'DEVICE_ALREADY_PAIRED',
          message:
            "Saesha's iPhone is already paired. Revoke the existing device from /recipient before pairing a new one.",
        },
        { status: 403 }
      );
    }

    authMethod = 'pairing_password';
  }

  const rawSessionToken = crypto.randomBytes(32).toString('base64url');
  const sessionTokenHash = hashDeviceToken(rawSessionToken);
  const deviceName = parsed.data.device_name ?? tokenLabel ?? "Saesha's iPhone";

  const { data: device, error: deviceError } = await admin
    .from('sender_devices')
    .insert({
      device_name: deviceName,
      session_token_hash: sessionTokenHash,
      pairing_token_id: pairingTokenId,
      is_active: true,
      user_agent: userAgent,
    })
    .select('id, device_name, silent_sos_label')
    .single();

  if (deviceError || !device) {
    return NextResponse.json({ ok: false, error: 'DEVICE_CREATE_FAILED' }, { status: 500 });
  }

  if (pairingTokenId) {
    await admin
      .from('device_pairing_tokens')
      .update({ consumed_device_id: device.id })
      .eq('id', pairingTokenId);
  }

  const { data: recipients } = await admin
    .from('trusted_recipients')
    .select('phone_e164, is_test_recipient')
    .eq('is_active', true);

  const prodRecipient = (recipients ?? []).find((r) => !r.is_test_recipient);
  const hasTestRecipient = (recipients ?? []).some((r) => r.is_test_recipient);

  await writeAuditLog({
    eventType: 'pairing.device_paired',
    actorType: 'sender_device',
    actorId: device.id as string,
    ipHash,
    userAgent,
    outcome: 'success',
    details: { authMethod, pairingTokenId, deviceName: device.device_name },
  });

  const res = NextResponse.json(
    {
      ok: true,
      device: {
        id: device.id,
        deviceName: device.device_name,
        silentSosLabel: device.silent_sos_label,
      },
      fallbackRecipientPhone: (prodRecipient?.phone_e164 as string | undefined) ?? null,
      hasTestRecipient,
    },
    { status: 201, headers: { 'Cache-Control': 'no-store' } }
  );

  attachDeviceSessionCookie(res, rawSessionToken);
  return res;
}
