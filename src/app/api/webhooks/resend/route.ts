import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import type { DeliveryStatus } from '@/lib/telephony';
import { getSupabaseAdmin } from '@/lib/supabase/server';

function verifyResendSvixSignature(
  rawBody: string,
  headers: Headers,
  secret: string
): boolean {
  const svixId = headers.get('svix-id');
  const svixTimestamp = headers.get('svix-timestamp');
  const svixSignature = headers.get('svix-signature');
  if (!svixId || !svixTimestamp || !svixSignature) {
    return false;
  }

  const tsNum = Number(svixTimestamp);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > 300) {
    return false;
  }

  const cleanSecret = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret;
  const key = Buffer.from(cleanSecret, 'base64');
  const signedContent = `${svixId}.${svixTimestamp}.${rawBody}`;
  const expected = crypto.createHmac('sha256', key).update(signedContent).digest('base64');

  const signatures = svixSignature
    .split(' ')
    .map((part) => part.split(',')[1])
    .filter((s): s is string => Boolean(s));

  return signatures.some((sig) => {
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
}

function mapResendEventType(type: string): DeliveryStatus {
  switch (type) {
    case 'email.sent':
      return 'submitted';
    case 'email.delivered':
      return 'delivered';
    case 'email.bounced':
    case 'email.failed':
    case 'email.delivery_delayed':
      return type === 'email.delivery_delayed' ? 'accepted' : 'failed';
    default:
      return 'unknown';
  }
}

export async function POST(req: NextRequest) {
  const secret = process.env.RESEND_WEBHOOK_SECRET?.trim();
  if (!secret) {
    return NextResponse.json({ ok: false, error: 'WEBHOOK_SECRET_NOT_CONFIGURED' }, { status: 503 });
  }

  const rawBody = await req.text();
  if (!verifyResendSvixSignature(rawBody, req.headers, secret)) {
    return NextResponse.json({ ok: false, error: 'INVALID_SIGNATURE' }, { status: 403 });
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: 'INVALID_JSON' }, { status: 400 });
  }

  const eventType = typeof payload.type === 'string' ? payload.type : 'unknown';
  const data = (payload.data ?? {}) as Record<string, unknown>;
  const providerMessageId = typeof data.email_id === 'string' ? data.email_id : null;
  const providerEventId =
    req.headers.get('svix-id') ?? `${providerMessageId ?? 'resend'}:${eventType}`;

  const admin = getSupabaseAdmin();
  const { error: dedupError } = await admin.from('provider_webhook_events').insert({
    provider: 'resend',
    provider_event_id: providerEventId,
    event_type: eventType,
    signature_verified: true,
    payload,
  });

  if (dedupError) {
    if (dedupError.code === '23505') {
      return NextResponse.json({ ok: true, deduplicated: true });
    }
    return NextResponse.json({ ok: false, error: 'WEBHOOK_LOG_FAILED' }, { status: 500 });
  }

  if (providerMessageId) {
    const deliveryStatus = mapResendEventType(eventType);
    const { data: attempt } = await admin
      .from('notification_attempts')
      .select('id, outbox_id')
      .eq('provider', 'resend')
      .eq('provider_message_id', providerMessageId)
      .maybeSingle();

    if (attempt) {
      await admin
        .from('notification_attempts')
        .update({ delivery_status: deliveryStatus, provider_raw_status: eventType })
        .eq('id', attempt.id);

      await admin
        .from('notification_outbox')
        .update({
          delivery_status: deliveryStatus,
          ...(deliveryStatus === 'delivered' ? { outbox_state: 'completed' } : {}),
        })
        .eq('id', attempt.outbox_id);
    }
  }

  await admin
    .from('provider_webhook_events')
    .update({ processed_at: new Date().toISOString() })
    .eq('provider', 'resend')
    .eq('provider_event_id', providerEventId);

  return NextResponse.json({ ok: true });
}
