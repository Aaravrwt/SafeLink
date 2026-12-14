import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateSenderDevice } from '@/lib/auth/device';
import { processDueOutboxJobs } from '@/lib/notifications/dispatcher';
import {
  checkRateLimit,
  enforceHttps,
  verifySameOrigin,
} from '@/lib/security/http';
import { getSupabaseAdmin } from '@/lib/supabase/server';

const uuidSchema = z.string().uuid();

interface SendNowRpcRow {
  accepted: boolean;
  error_code: string | null;
  status: string | null;
  dispatch_at: string | null;
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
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

  const limit = await checkRateLimit(`sos:send_now:${device.deviceId}`, 60, 20);
  if (!limit.allowed) {
    return NextResponse.json({ ok: false, error: 'RATE_LIMITED' }, { status: 429 });
  }

  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    return NextResponse.json({ ok: false, error: 'INVALID_SESSION_ID' }, { status: 400 });
  }

  const admin = getSupabaseAdmin();
  const { data, error } = await admin.rpc('send_now_emergency_session', {
    p_session_id: id,
    p_sender_device_id: device.deviceId,
  });

  if (error || !Array.isArray(data) || data.length === 0) {
    return NextResponse.json({ ok: false, error: 'SEND_NOW_FAILED' }, { status: 500 });
  }

  const row = data[0] as SendNowRpcRow;
  if (!row.accepted) {
    const status =
      row.error_code === 'NOT_FOUND' ? 404 : row.error_code === 'FORBIDDEN' ? 403 : 409;
    return NextResponse.json({ ok: false, error: row.error_code }, { status });
  }

  const { error: dispatchRpcError } = await admin.rpc('dispatch_due_emergency_sessions', {
    p_worker_id: 'send-now-handoff',
    p_limit: 5,
  });

  if (dispatchRpcError) {
    return NextResponse.json(
      {
        ok: true,
        status: row.status,
        dispatch_at: row.dispatch_at,
        alertConfirmedSent: false,
        dispatchError: dispatchRpcError.message,
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const deliveries = await processDueOutboxJobs({
    sessionId: id,
    immediate: true,
    appOrigin: req.nextUrl.origin,
  });

  const { data: latest } = await admin
    .from('emergency_sessions')
    .select('status')
    .eq('id', id)
    .maybeSingle();

  return NextResponse.json(
    {
      ok: true,
      status: (latest?.status as string | undefined) ?? row.status,
      dispatch_at: row.dispatch_at,
      alertConfirmedSent: true,
      deliveries,
    },
    { status: 200, headers: { 'Cache-Control': 'no-store' } }
  );
}
