import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getAuthenticatedRecipientFromRequest } from '@/lib/auth/recipient';
import {
  enforceHttps,
  getClientIpHash,
  verifySameOrigin,
  writeAuditLog,
} from '@/lib/security/http';
import { getSupabaseAdmin } from '@/lib/supabase/server';

const testRecipientSchema = z.object({
  name: z.string().trim().min(1).max(80).default('Test Recipient'),
  phone_e164: z.string().trim().regex(/^\+[1-9]\d{6,14}$/, 'Use E.164 format like +9198XXXXXXXX'),
  email: z.string().trim().email().max(254),
});

export async function POST(req: NextRequest) {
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

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'INVALID_JSON' }, { status: 400 });
  }

  const parsed = testRecipientSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, error: 'VALIDATION_ERROR', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const admin = getSupabaseAdmin();
  const { data: existing } = await admin
    .from('trusted_recipients')
    .select('id')
    .eq('is_test_recipient', true)
    .eq('is_active', true)
    .maybeSingle();

  let saved;
  if (existing) {
    const { data, error } = await admin
      .from('trusted_recipients')
      .update({
        name: parsed.data.name,
        phone_e164: parsed.data.phone_e164,
        email: parsed.data.email.toLowerCase(),
      })
      .eq('id', existing.id)
      .select('id, name, phone_e164, email')
      .single();

    if (error) {
      return NextResponse.json({ ok: false, error: 'SAVE_FAILED' }, { status: 500 });
    }
    saved = data;
  } else {
    const { data, error } = await admin
      .from('trusted_recipients')
      .insert({
        name: parsed.data.name,
        phone_e164: parsed.data.phone_e164,
        email: parsed.data.email.toLowerCase(),
        is_test_recipient: true,
        is_active: true,
      })
      .select('id, name, phone_e164, email')
      .single();

    if (error) {
      return NextResponse.json({ ok: false, error: 'SAVE_FAILED' }, { status: 500 });
    }
    saved = data;
  }

  await writeAuditLog({
    eventType: 'recipient.test_recipient_updated',
    actorType: 'recipient_user',
    actorId: recipient.userId,
    ipHash: getClientIpHash(req),
    userAgent: req.headers.get('user-agent')?.slice(0, 256) ?? null,
    outcome: 'success',
    details: { testRecipientId: saved.id },
  });

  return NextResponse.json({ ok: true, testRecipient: saved });
}
