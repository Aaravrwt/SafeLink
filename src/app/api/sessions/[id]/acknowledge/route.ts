import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getAuthenticatedRecipientFromRequest } from '@/lib/auth/recipient';
import {
  checkRateLimit,
  enforceHttps,
  getClientIpHash,
  verifySameOrigin,
  writeAuditLog,
} from '@/lib/security/http';
import { getSupabaseAdmin } from '@/lib/supabase/server';

const uuidSchema = z.string().uuid();

interface AckRpcRow {
  acknowledged: boolean;
  error_code: string | null;
  status: string | null;
  acknowledged_at: string | null;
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

  const recipient = await getAuthenticatedRecipientFromRequest(req);
  if (!recipient) {
    return NextResponse.json({ ok: false, error: 'UNAUTHORIZED' }, { status: 401 });
  }

  const limit = await checkRateLimit(`ack:${recipient.userId}`, 60, 30);
  if (!limit.errored && !limit.allowed) {
    return NextResponse.json({ ok: false, error: 'RATE_LIMITED' }, { status: 429 });
  }

  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    return NextResponse.json({ ok: false, error: 'INVALID_SESSION_ID' }, { status: 400 });
  }

  const admin = getSupabaseAdmin();
  const { data, error } = await admin.rpc('acknowledge_emergency_session', {
    p_session_id: id,
    p_recipient_user_id: recipient.userId,
    p_channel: 'dashboard',
  });

  if (error || !Array.isArray(data) || data.length === 0) {
    return NextResponse.json({ ok: false, error: 'ACKNOWLEDGE_FAILED' }, { status: 500 });
  }

  const row = data[0] as AckRpcRow;
  if (!row.acknowledged) {
    await writeAuditLog({
      eventType: 'sos.acknowledge_rejected',
      actorType: 'recipient_user',
      actorId: recipient.userId,
      sessionId: id,
      ipHash,
      userAgent,
      outcome: 'rejected',
      details: { errorCode: row.error_code },
    });
    const status = row.error_code === 'NOT_FOUND' ? 404 : 409;
    return NextResponse.json({ ok: false, error: row.error_code }, { status });
  }

  return NextResponse.json(
    {
      ok: true,
      acknowledged: true,
      status: row.status,
      acknowledged_at: row.acknowledged_at,
    },
    { status: 200, headers: { 'Cache-Control': 'no-store' } }
  );
}
