import { NextRequest, NextResponse } from 'next/server';
import { processDueOutboxJobs } from '@/lib/notifications/dispatcher';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { getTelephonyProvider } from '@/lib/telephony';

export async function POST(req: NextRequest) {
  const provider = getTelephonyProvider();
  const rawBody = await req.text();
  const contentType = req.headers.get('content-type') ?? '';

  const formParams: Record<string, string> = {};
  let jsonBody: Record<string, unknown> | null = null;

  if (contentType.includes('application/x-www-form-urlencoded')) {
    const parsed = new URLSearchParams(rawBody);
    for (const [key, value] of parsed.entries()) {
      formParams[key] = value;
    }
  } else if (contentType.includes('application/json') && rawBody) {
    try {
      jsonBody = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ ok: false, error: 'INVALID_JSON' }, { status: 400 });
    }
  }

  const signatureUrl = process.env.NEXT_PUBLIC_APP_URL
    ? `${process.env.NEXT_PUBLIC_APP_URL.replace(/\/+$/, '')}${req.nextUrl.pathname}${req.nextUrl.search}`
    : req.url;

  const signatureVerified = provider.verifyWebhookSignature({
    url: signatureUrl,
    rawBody,
    formParams,
    headers: req.headers,
  });

  if (!signatureVerified) {
    return NextResponse.json({ ok: false, error: 'INVALID_SIGNATURE' }, { status: 403 });
  }

  const event = provider.parseWebhookEvent({
    url: req.nextUrl,
    formParams,
    jsonBody,
  });

  const admin = getSupabaseAdmin();

  // Deduplicate by (provider, provider_event_id)
  const { error: dedupError } = await admin.from('provider_webhook_events').insert({
    provider: event.provider,
    provider_event_id: event.providerEventId,
    event_type: event.eventType,
    signature_verified: true,
    payload: event.payload,
  });

  if (dedupError) {
    // Unique constraint violation => already processed
    if (dedupError.code === '23505') {
      return NextResponse.json({ ok: true, deduplicated: true });
    }
    return NextResponse.json({ ok: false, error: 'WEBHOOK_LOG_FAILED' }, { status: 500 });
  }

  // Update matching attempt & outbox delivery status
  if (event.providerMessageId) {
    const { data: attempt } = await admin
      .from('notification_attempts')
      .select('id, outbox_id, session_id')
      .eq('provider', event.provider)
      .eq('provider_message_id', event.providerMessageId)
      .maybeSingle();

    if (attempt) {
      await admin
        .from('notification_attempts')
        .update({
          delivery_status: event.deliveryStatus,
          provider_raw_status: event.rawStatus,
        })
        .eq('id', attempt.id);

      await admin
        .from('notification_outbox')
        .update({
          delivery_status: event.deliveryStatus,
          ...(event.deliveryStatus === 'delivered' ? { outbox_state: 'completed' } : {}),
        })
        .eq('id', attempt.outbox_id);
    }
  }

  // Handle DTMF acknowledgement ('1') on voice call
  if (event.dtmfDigit === '1' && event.sessionId) {
    await admin.rpc('acknowledge_emergency_session', {
      p_session_id: event.sessionId,
      p_recipient_user_id: null,
      p_channel: 'voice_dtmf',
    });

    await admin
      .from('provider_webhook_events')
      .update({ processed_at: new Date().toISOString() })
      .eq('provider', event.provider)
      .eq('provider_event_id', event.providerEventId);

    return new NextResponse(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="alice">SafeLink emergency alert acknowledged. Thank you.</Say></Response>',
      { status: 200, headers: { 'Content-Type': 'text/xml; charset=utf-8' } }
    );
  }

  // Send a second SMS after the first unanswered/failed voice call
  if (event.isUnansweredOrFailedCall && event.sessionId) {
    const { data: session } = await admin
      .from('emergency_sessions')
      .select('id, recipient_id, status')
      .eq('id', event.sessionId)
      .maybeSingle();

    if (session && !['acknowledged', 'resolved', 'closed', 'cancelled_false_alarm'].includes(session.status)) {
      await admin.from('notification_outbox').upsert(
        {
          session_id: session.id,
          recipient_id: session.recipient_id,
          channel: 'sms',
          outbox_kind: 'unanswered_call_followup',
          outbox_state: 'pending',
          delivery_status: 'queued',
          max_attempts: 4,
          next_attempt_at: new Date().toISOString(),
        },
        { onConflict: 'session_id,channel,outbox_kind', ignoreDuplicates: true }
      );
      await processDueOutboxJobs({
        sessionId: session.id as string,
        immediate: true,
        appOrigin: req.nextUrl.origin,
      });
    }
  }

  await admin
    .from('provider_webhook_events')
    .update({ processed_at: new Date().toISOString() })
    .eq('provider', event.provider)
    .eq('provider_event_id', event.providerEventId);

  return NextResponse.json({ ok: true });
}
