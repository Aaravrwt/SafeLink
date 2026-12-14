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

const uuidSchema = z.string().uuid();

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

  const recipient = await getAuthenticatedRecipientFromRequest(req);
  if (!recipient) {
    return NextResponse.json({ ok: false, error: 'UNAUTHORIZED' }, { status: 401 });
  }

  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    return NextResponse.json({ ok: false, error: 'INVALID_DEVICE_ID' }, { status: 400 });
  }

  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from('sender_devices')
    .update({ is_active: false, revoked_at: new Date().toISOString() })
    .eq('id', id)
    .is('revoked_at', null)
    .select('id, device_name')
    .maybeSingle();

  if (error || !data) {
    return NextResponse.json({ ok: false, error: 'DEVICE_NOT_FOUND' }, { status: 404 });
  }

  await writeAuditLog({
    eventType: 'device.revoked',
    actorType: 'recipient_user',
    actorId: recipient.userId,
    ipHash: getClientIpHash(req),
    userAgent: req.headers.get('user-agent')?.slice(0, 256) ?? null,
    outcome: 'success',
    details: { deviceId: data.id, deviceName: data.device_name },
  });

  return NextResponse.json({ ok: true, revokedDeviceId: data.id });
}
