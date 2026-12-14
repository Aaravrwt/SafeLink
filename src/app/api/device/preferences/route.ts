import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateSenderDevice } from '@/lib/auth/device';
import {
  enforceHttps,
  getClientIpHash,
  verifySameOrigin,
  writeAuditLog,
} from '@/lib/security/http';
import { getSupabaseAdmin } from '@/lib/supabase/server';

const prefsSchema = z.object({
  silent_sos_label: z.string().trim().min(2).max(60),
});

export async function PATCH(req: NextRequest) {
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

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'INVALID_JSON' }, { status: 400 });
  }

  const parsed = prefsSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, error: 'VALIDATION_ERROR', message: 'Label must be 2–60 characters.' },
      { status: 400 }
    );
  }

  const admin = getSupabaseAdmin();
  const { data, error } = await admin
    .from('sender_devices')
    .update({ silent_sos_label: parsed.data.silent_sos_label })
    .eq('id', device.deviceId)
    .select('silent_sos_label')
    .single();

  if (error || !data) {
    return NextResponse.json({ ok: false, error: 'UPDATE_FAILED' }, { status: 500 });
  }

  await writeAuditLog({
    eventType: 'device.preferences_updated',
    actorType: 'sender_device',
    actorId: device.deviceId,
    ipHash: getClientIpHash(req),
    userAgent: req.headers.get('user-agent')?.slice(0, 256) ?? null,
    outcome: 'success',
  });

  return NextResponse.json({
    ok: true,
    silentSosLabel: data.silent_sos_label,
  });
}
