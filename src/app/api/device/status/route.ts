import { NextRequest, NextResponse } from 'next/server';
import {
  attachDeviceSessionCookie,
  authenticateSenderDevice,
  DEVICE_SESSION_COOKIE_NAME,
} from '@/lib/auth/device';
import { enforceHttps } from '@/lib/security/http';
import { getSupabaseAdmin } from '@/lib/supabase/server';

export async function GET(req: NextRequest) {
  if (!enforceHttps(req)) {
    return NextResponse.json({ ok: false, error: 'HTTPS_REQUIRED' }, { status: 403 });
  }

  if (
    !process.env.NEXT_PUBLIC_SUPABASE_URL ||
    !process.env.SUPABASE_SERVICE_ROLE_KEY
  ) {
    return NextResponse.json(
      { ok: true, paired: false },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const device = await authenticateSenderDevice(req);
  if (!device) {
    return NextResponse.json(
      { ok: true, paired: false },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const admin = getSupabaseAdmin();
  await admin
    .from('sender_devices')
    .update({ last_seen_at: new Date().toISOString() })
    .eq('id', device.deviceId);

  const { data: recipients } = await admin
    .from('trusted_recipients')
    .select('phone_e164, is_test_recipient')
    .eq('is_active', true);

  const prodRecipient = (recipients ?? []).find((r) => !r.is_test_recipient);
  const hasTestRecipient = (recipients ?? []).some((r) => r.is_test_recipient);

  const res = NextResponse.json(
    {
      ok: true,
      paired: true,
      device: {
        id: device.deviceId,
        deviceName: device.deviceName,
        silentSosLabel: device.silentSosLabel,
      },
      fallbackRecipientPhone: (prodRecipient?.phone_e164 as string | undefined) ?? null,
      hasTestRecipient,
    },
    { status: 200, headers: { 'Cache-Control': 'no-store' } }
  );

  // Sliding renewal: refresh the HttpOnly cookie lifetime on every visit so the device stays remembered
  const rawToken = req.cookies.get(DEVICE_SESSION_COOKIE_NAME)?.value;
  if (rawToken) {
    attachDeviceSessionCookie(res, rawToken);
  }

  return res;
}
