import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateSenderDevice } from '@/lib/auth/device';
import {
  checkRateLimit,
  enforceHttps,
  getClientIpHash,
  verifySameOrigin,
  writeAuditLog,
} from '@/lib/security/http';
import { getSupabaseAdmin } from '@/lib/supabase/server';

const uuidSchema = z.string().uuid();

interface CancelRpcRow {
  cancelled: boolean;
  error_code: string | null;
  status: string | null;
}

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

  const limit = await checkRateLimit(`sos:cancel:${device.deviceId}`, 60, 20);
  if (!limit.allowed) {
    return NextResponse.json({ ok: false, error: 'RATE_LIMITED' }, { status: 429 });
  }

  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    return NextResponse.json({ ok: false, error: 'INVALID_SESSION_ID' }, { status: 400 });
  }

  const admin = getSupabaseAdmin();
  const { data, error } = await admin.rpc('cancel_emergency_session', {
    p_session_id: id,
    p_sender_device_id: device.deviceId,
    p_reason: 'Cancelled by sender within 7-second window',
  });

  if (error || !Array.isArray(data) || data.length === 0) {
    return NextResponse.json({ ok: false, error: 'CANCEL_FAILED' }, { status: 500 });
  }

  const row = data[0] as CancelRpcRow;

  if (!row.cancelled) {
    await writeAuditLog({
      eventType: 'sos.cancel_rejected',
      actorType: 'sender_device',
      actorId: device.deviceId,
      sessionId: id,
      ipHash,
      userAgent,
      outcome: 'rejected',
      details: { errorCode: row.error_code, currentStatus: row.status },
    });

    if (row.error_code === 'NOT_FOUND') {
      return NextResponse.json({ ok: false, error: 'NOT_FOUND' }, { status: 404 });
    }
    if (row.error_code === 'FORBIDDEN') {
      return NextResponse.json({ ok: false, error: 'FORBIDDEN' }, { status: 403 });
    }
    if (row.error_code === 'ALREADY_DISPATCHED') {
      return NextResponse.json(
        {
          ok: false,
          error: 'ALREADY_DISPATCHED',
          status: row.status,
          message: "Alert has already been dispatched. Use 'I\'m safe' to send a follow-up instead.",
        },
        { status: 409 }
      );
    }

    return NextResponse.json(
      { ok: false, error: row.error_code ?? 'CANCEL_REJECTED' },
      { status: 409 }
    );
  }

  return NextResponse.json(
    {
      ok: true,
      cancelled: true,
      status: row.status,
      message: 'Alert cancelled. Nothing was sent to the recipient.',
    },
    { status: 200, headers: { 'Cache-Control': 'no-store' } }
  );
}
