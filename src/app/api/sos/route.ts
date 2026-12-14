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
import { classifyIncomingLocation } from '@/lib/sos/location';
import { getSupabaseAdmin } from '@/lib/supabase/server';

const locationSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracy_meters: z.number().min(0).max(100_000).nullable().optional(),
  captured_at: z.string().datetime({ offset: true }).nullable().optional(),
  sequence_number: z.number().int().min(0).max(1_000_000).optional(),
});

const createSosSchema = z.object({
  event_id: z.string().uuid(),
  idempotency_key: z.string().min(8).max(128),
  trigger_type: z
    .enum(['hold_button', 'manual_button', 'silent_sos', 'test_sos'])
    .default('hold_button'),
  is_test_mode: z.boolean().default(false),
  is_silent_mode: z.boolean().default(false),
  instant_dispatch: z.boolean().default(false),
  client_created_at: z.string().datetime({ offset: true }).optional(),
  location: locationSchema.nullable().optional(),
});

interface CreateEmergencySessionRpcRow {
  deduplicated: boolean;
  conflict_reason: string | null;
  session_id: string | null;
  status: string | null;
  server_received_at: string | null;
  dispatch_at: string | null;
  is_test_mode: boolean | null;
  is_silent_mode: boolean | null;
  location_status: string | null;
  audio_status: string | null;
}

export async function POST(req: NextRequest) {
  const ipHash = getClientIpHash(req);
  const userAgent = req.headers.get('user-agent')?.slice(0, 256) ?? null;

  if (!enforceHttps(req)) {
    return NextResponse.json(
      { ok: false, error: 'HTTPS_REQUIRED', message: 'HTTPS is required.' },
      { status: 403 }
    );
  }

  if (!verifySameOrigin(req)) {
    await writeAuditLog({
      eventType: 'sos.create_rejected',
      actorType: 'anonymous',
      ipHash,
      userAgent,
      outcome: 'rejected',
      details: { reason: 'ORIGIN_MISMATCH' },
    });
    return NextResponse.json(
      { ok: false, error: 'FORBIDDEN_ORIGIN', message: 'Invalid request origin.' },
      { status: 403 }
    );
  }

  const device = await authenticateSenderDevice(req);
  if (!device) {
    await writeAuditLog({
      eventType: 'sos.create_rejected',
      actorType: 'anonymous',
      ipHash,
      userAgent,
      outcome: 'rejected',
      details: { reason: 'UNAUTHENTICATED_DEVICE' },
    });
    return NextResponse.json(
      { ok: false, error: 'UNAUTHORIZED_DEVICE', message: 'Device is not paired or session expired.' },
      { status: 401 }
    );
  }

  const deviceLimit = await checkRateLimit(`sos:device:${device.deviceId}`, 60, 15);
  if (deviceLimit.errored) {
    return NextResponse.json(
      { ok: false, error: 'DATABASE_NOT_READY', message: 'Rate-limit store unavailable.' },
      { status: 503 }
    );
  }
  if (!deviceLimit.allowed) {
    await writeAuditLog({
      eventType: 'sos.rate_limited',
      actorType: 'sender_device',
      actorId: device.deviceId,
      ipHash,
      userAgent,
      outcome: 'rate_limited',
      details: { scope: 'device', resetAt: deviceLimit.resetAt },
    });
    return NextResponse.json(
      { ok: false, error: 'RATE_LIMITED', message: 'Too many SOS requests.' },
      {
        status: 429,
        headers: { 'Retry-After': '15' },
      }
    );
  }

  if (ipHash) {
    const ipLimit = await checkRateLimit(`sos:ip:${ipHash}`, 60, 30);
    if (!ipLimit.allowed) {
      await writeAuditLog({
        eventType: 'sos.rate_limited',
        actorType: 'sender_device',
        actorId: device.deviceId,
        ipHash,
        userAgent,
        outcome: 'rate_limited',
        details: { scope: 'ip', resetAt: ipLimit.resetAt },
      });
      return NextResponse.json(
        { ok: false, error: 'RATE_LIMITED', message: 'Too many requests from this network.' },
        {
          status: 429,
          headers: { 'Retry-After': '15' },
        }
      );
    }
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: 'INVALID_JSON', message: 'Request body must be valid JSON.' },
      { status: 400 }
    );
  }

  const parsed = createSosSchema.safeParse(rawBody);
  if (!parsed.success) {
    await writeAuditLog({
      eventType: 'sos.create_rejected',
      actorType: 'sender_device',
      actorId: device.deviceId,
      ipHash,
      userAgent,
      outcome: 'rejected',
      details: { reason: 'VALIDATION_FAILED', issues: parsed.error.issues },
    });
    return NextResponse.json(
      {
        ok: false,
        error: 'VALIDATION_ERROR',
        message: 'Invalid SOS payload.',
        details: parsed.error.flatten(),
      },
      { status: 400 }
    );
  }

  const payload = parsed.data;
  const location = classifyIncomingLocation(payload.location);

  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase.rpc('create_emergency_session', {
    p_event_id: payload.event_id,
    p_idempotency_key: payload.idempotency_key,
    p_sender_device_id: device.deviceId,
    p_trigger_type: payload.trigger_type,
    p_is_test_mode: payload.is_test_mode,
    p_is_silent_mode: payload.is_silent_mode,
    p_client_created_at: payload.client_created_at ?? null,
    p_location_status: location.locationStatus,
    p_latitude: location.latitude,
    p_longitude: location.longitude,
    p_accuracy_meters: location.accuracyMeters,
    p_location_captured_at: location.capturedAt,
    p_location_sequence: location.sequenceNumber,
    p_ip_hash: ipHash,
    p_user_agent: userAgent,
  });

  if (error || !Array.isArray(data) || data.length === 0) {
    await writeAuditLog({
      eventType: 'sos.create_error',
      actorType: 'sender_device',
      actorId: device.deviceId,
      sessionId: payload.event_id,
      ipHash,
      userAgent,
      outcome: 'error',
      details: { dbError: error?.message ?? 'EMPTY_RPC_RESPONSE' },
    });
    return NextResponse.json(
      {
        ok: false,
        error: 'PERSISTENCE_FAILED',
        message: 'Server could not persist emergency session.',
      },
      { status: 500 }
    );
  }

  const row = data[0] as CreateEmergencySessionRpcRow;

  if (row.conflict_reason) {
    const status =
      row.conflict_reason === 'NO_TEST_RECIPIENT_CONFIGURED' ||
      row.conflict_reason === 'NO_PRODUCTION_RECIPIENT_CONFIGURED'
        ? 503
        : 409;

    await writeAuditLog({
      eventType: 'sos.create_conflict',
      actorType: 'sender_device',
      actorId: device.deviceId,
      sessionId: payload.event_id,
      ipHash,
      userAgent,
      outcome: 'rejected',
      details: { reason: row.conflict_reason, is_test_mode: payload.is_test_mode },
    });

    return NextResponse.json(
      { ok: false, error: row.conflict_reason, message: 'Unable to create SOS session.' },
      { status }
    );
  }

  let sessionStatus = row.status;
  let dispatchAt = row.dispatch_at;
  let alertConfirmedSent = false;
  let dispatchErrorMessage: string | null = null;
  let deliveries: Array<{
    channel: string;
    deliveryStatus: string;
    provider: string;
    errorCode: string | null;
    errorMessage: string | null;
  }> = [];

  if (payload.instant_dispatch && row.session_id && row.status === 'pending_cancel_window') {
    await supabase.rpc('send_now_emergency_session', {
      p_session_id: row.session_id,
      p_sender_device_id: device.deviceId,
    });
    const { error: dispatchRpcError } = await supabase.rpc('dispatch_due_emergency_sessions', {
      p_worker_id: 'instant-sos-dispatch',
      p_limit: 5,
    });
    if (dispatchRpcError) {
      dispatchErrorMessage = dispatchRpcError.message;
    } else {
      deliveries = await processDueOutboxJobs({
        sessionId: row.session_id,
        immediate: true,
        appOrigin: req.nextUrl.origin,
      });
      const { data: latest } = await supabase
        .from('emergency_sessions')
        .select('status, dispatch_at')
        .eq('id', row.session_id)
        .maybeSingle();
      if (latest) {
        sessionStatus = latest.status as string;
        dispatchAt = latest.dispatch_at as string;
      }
      alertConfirmedSent = true;
    }
  }

  return NextResponse.json(
    {
      ok: true,
      deduplicated: row.deduplicated,
      alertConfirmedSent,
      dispatchError: dispatchErrorMessage,
      deliveries,
      session: {
        id: row.session_id,
        status: sessionStatus,
        server_received_at: row.server_received_at,
        dispatch_at: dispatchAt,
        cancel_window_ms: payload.instant_dispatch ? 0 : 7000,
        is_test_mode: row.is_test_mode,
        is_silent_mode: row.is_silent_mode,
        location_status: row.location_status,
        audio_status: row.audio_status,
      },
    },
    {
      status: row.deduplicated ? 200 : 201,
      headers: {
        'Cache-Control': 'no-store',
      },
    }
  );
}
