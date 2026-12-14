import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateSenderDevice } from '@/lib/auth/device';
import { processDueOutboxJobs } from '@/lib/notifications/dispatcher';
import {
  checkRateLimit,
  enforceHttps,
  getClientIpHash,
  verifySameOrigin,
  writeAuditLog,
} from '@/lib/security/http';
import { getSupabaseAdmin } from '@/lib/supabase/server';

const uuidSchema = z.string().uuid();

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const ipHash = getClientIpHash(req);
  const userAgent = req.headers.get('user-agent')?.slice(0, 256) ?? null;

  if (!enforceHttps(req)) {
    return NextResponse.json({ ok: false, error: 'HTTPS_REQUIRED' }, { status: 403 });
  }
  if (!verifySameOrigin(req)) {
    return NextResponse.json({ ok: false, error: 'FORBIDDEN_ORIGIN' }, { status: 403 });
  }

  const device = await authenticateSenderDevice(req);
  if (!device) {
    return NextResponse.json({ ok: false, error: 'UNAUTHORIZED_DEVICE' }, { status: 401 });
  }

  const limit = await checkRateLimit(`sos:safe:${device.deviceId}`, 60, 15);
  if (!limit.allowed) {
    return NextResponse.json({ ok: false, error: 'RATE_LIMITED' }, { status: 429 });
  }

  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    return NextResponse.json({ ok: false, error: 'INVALID_SESSION_ID' }, { status: 400 });
  }

  const admin = getSupabaseAdmin();
  const { data: session, error } = await admin
    .from('emergency_sessions')
    .select('id, sender_device_id, recipient_id, status, safe_reported_at')
    .eq('id', id)
    .maybeSingle();

  if (error || !session) {
    return NextResponse.json({ ok: false, error: 'NOT_FOUND' }, { status: 404 });
  }

  if (session.sender_device_id !== device.deviceId) {
    return NextResponse.json({ ok: false, error: 'FORBIDDEN' }, { status: 403 });
  }

  if (session.status === 'cancelled_false_alarm') {
    return NextResponse.json(
      { ok: false, error: 'SESSION_CANCELLED', message: 'Session was already cancelled.' },
      { status: 409 }
    );
  }

  const nowIso = new Date().toISOString();

  if (!session.safe_reported_at) {
    await admin
      .from('emergency_sessions')
      .update({ safe_reported_at: nowIso })
      .eq('id', id);

    // Queue follow-up SMS & email if dispatch already occurred
    if (
      ['notifications_queued', 'dispatching', 'active', 'acknowledged'].includes(
        session.status as string
      )
    ) {
      await admin
        .from('notification_outbox')
        .upsert(
          [
            {
              session_id: id,
              recipient_id: session.recipient_id,
              channel: 'sms',
              outbox_kind: 'safe_followup',
              outbox_state: 'pending',
              delivery_status: 'queued',
              max_attempts: 4,
              next_attempt_at: nowIso,
            },
            {
              session_id: id,
              recipient_id: session.recipient_id,
              channel: 'email',
              outbox_kind: 'safe_followup',
              outbox_state: 'pending',
              delivery_status: 'queued',
              max_attempts: 4,
              next_attempt_at: nowIso,
            },
          ],
          { onConflict: 'session_id,channel,outbox_kind', ignoreDuplicates: true }
        );
      await processDueOutboxJobs({
        sessionId: id,
        immediate: true,
        appOrigin: req.nextUrl.origin,
      });
    }

    await writeAuditLog({
      eventType: 'sos.safe_reported',
      actorType: 'sender_device',
      actorId: device.deviceId,
      sessionId: id,
      ipHash,
      userAgent,
      outcome: 'success',
      details: { safeReportedAt: nowIso },
    });
  }

  return NextResponse.json(
    {
      ok: true,
      safe_reported_at: session.safe_reported_at ?? nowIso,
    },
    { status: 200, headers: { 'Cache-Control': 'no-store' } }
  );
}
