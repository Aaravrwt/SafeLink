import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getAuthenticatedRecipientFromRequest } from '@/lib/auth/recipient';
import { hashDeviceToken } from '@/lib/auth/device';
import {
  checkRateLimit,
  enforceHttps,
  getClientIpHash,
  verifySameOrigin,
  writeAuditLog,
} from '@/lib/security/http';
import { getSupabaseAdmin } from '@/lib/supabase/server';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const createPairingSchema = z.object({
  device_label: z.string().trim().min(1).max(60).default("Saesha's iPhone"),
});

function generatePairingCode(length = 10): string {
  const bytes = crypto.randomBytes(length);
  let raw = '';
  for (let i = 0; i < length; i += 1) {
    raw += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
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

  const recipient = await getAuthenticatedRecipientFromRequest(req);
  if (!recipient) {
    return NextResponse.json({ ok: false, error: 'UNAUTHORIZED' }, { status: 401 });
  }

  const limit = await checkRateLimit(`pairing:create:${recipient.userId}`, 900, 10);
  if (!limit.allowed) {
    await writeAuditLog({
      eventType: 'pairing.create_rate_limited',
      actorType: 'recipient_user',
      actorId: recipient.userId,
      ipHash,
      userAgent,
      outcome: 'rate_limited',
    });
    return NextResponse.json(
      { ok: false, error: 'RATE_LIMITED', message: 'Too many pairing codes generated.' },
      { status: 429 }
    );
  }

  let body: unknown = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const parsed = createPairingSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, error: 'VALIDATION_ERROR', message: 'Invalid device label.' },
      { status: 400 }
    );
  }

  const code = generatePairingCode(10);
  const normalized = code.replace(/[^A-Z0-9]/g, '');
  const tokenHash = hashDeviceToken(normalized);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  const admin = getSupabaseAdmin();
  const { data: tokenRow, error } = await admin
    .from('device_pairing_tokens')
    .insert({
      token_hash: tokenHash,
      device_label: parsed.data.device_label,
      created_by: recipient.userId,
      expires_at: expiresAt,
    })
    .select('id, expires_at, device_label')
    .single();

  if (error || !tokenRow) {
    return NextResponse.json(
      { ok: false, error: 'PAIRING_CREATE_FAILED' },
      { status: 500 }
    );
  }

  await writeAuditLog({
    eventType: 'pairing.code_created',
    actorType: 'recipient_user',
    actorId: recipient.userId,
    ipHash,
    userAgent,
    outcome: 'success',
    details: { pairingTokenId: tokenRow.id, expiresAt },
  });

  const appOrigin = process.env.NEXT_PUBLIC_APP_URL ?? req.nextUrl.origin;

  return NextResponse.json(
    {
      ok: true,
      code,
      pairingUrl: `${appOrigin}/pair?code=${encodeURIComponent(code)}`,
      expiresAt: tokenRow.expires_at,
      deviceLabel: tokenRow.device_label,
    },
    { status: 201, headers: { 'Cache-Control': 'no-store' } }
  );
}
