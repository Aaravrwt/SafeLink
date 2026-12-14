import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateSenderDevice } from '@/lib/auth/device';
import { processDueOutboxJobs } from '@/lib/notifications/dispatcher';
import { enforceHttps } from '@/lib/security/http';
import { getSupabaseAdmin } from '@/lib/supabase/server';

const uuidSchema = z.string().uuid();

const CONFIRMED_SENT_STATUSES = new Set([
  'notifications_queued',
  'dispatching',
  'active',
  'acknowledged',
  'resolved',
  'closed',
]);

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  if (!enforceHttps(req)) {
    return NextResponse.json({ ok: false, error: 'HTTPS_REQUIRED' }, { status: 403 });
  }

  const device = await authenticateSenderDevice(req);
  if (!device) {
    return NextResponse.json({ ok: false, error: 'UNAUTHORIZED_DEVICE' }, { status: 401 });
  }

  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    return NextResponse.json({ ok: false, error: 'INVALID_SESSION_ID' }, { status: 400 });
  }

  const admin = getSupabaseAdmin();
  const selectFields =
    'id, sender_device_id, status, server_received_at, dispatch_at, cancelled_at, dispatched_at, acknowledged_at, safe_reported_at, is_test_mode, is_silent_mode, location_status, audio_status';

  const { data: initialSession, error } = await admin
    .from('emergency_sessions')
    .select(selectFields)
    .eq('id', id)
    .maybeSingle();

  let session = initialSession;

  if (error || !session) {
    return NextResponse.json({ ok: false, error: 'NOT_FOUND' }, { status: 404 });
  }

  if (session.sender_device_id !== device.deviceId) {
    return NextResponse.json({ ok: false, error: 'FORBIDDEN' }, { status: 403 });
  }

  let dispatchErrorMessage: string | null = null;

  // If the authoritative server cancel window has elapsed without cancellation,
  // allow the atomic dispatch RPC to queue outbox rows immediately (idempotent & lock-safe).
  if (
    session.status === 'pending_cancel_window' &&
    Date.parse(session.dispatch_at as string) <= Date.now() + 1000
  ) {
    const { error: dispatchError } = await admin.rpc('dispatch_due_emergency_sessions', {
      p_worker_id: 'status-poll-handoff',
      p_limit: 5,
    });

    if (dispatchError) {
      dispatchErrorMessage = dispatchError.message;
    } else {
      await processDueOutboxJobs({
        sessionId: id,
        immediate: true,
        appOrigin: req.nextUrl.origin,
      });
    }

    const refreshed = await admin
      .from('emergency_sessions')
      .select(selectFields)
      .eq('id', id)
      .maybeSingle();

    if (refreshed.data) {
      session = refreshed.data;
    }
  }

  const { count: outboxCount } = await admin
    .from('notification_outbox')
    .select('id', { count: 'exact', head: true })
    .eq('session_id', id);

  const isSentConfirmed =
    CONFIRMED_SENT_STATUSES.has(session.status as string) && (outboxCount ?? 0) > 0;

  return NextResponse.json(
    {
      ok: true,
      session: {
        id: session.id,
        status: session.status,
        server_received_at: session.server_received_at,
        dispatch_at: session.dispatch_at,
        cancelled_at: session.cancelled_at,
        dispatched_at: session.dispatched_at,
        acknowledged_at: session.acknowledged_at,
        safe_reported_at: session.safe_reported_at,
        is_test_mode: session.is_test_mode,
        is_silent_mode: session.is_silent_mode,
        location_status: session.location_status,
        audio_status: session.audio_status,
      },
      outboxQueuedCount: outboxCount ?? 0,
      alertConfirmedSent: isSentConfirmed,
      dispatchError: dispatchErrorMessage,
    },
    { status: 200, headers: { 'Cache-Control': 'no-store' } }
  );
}
