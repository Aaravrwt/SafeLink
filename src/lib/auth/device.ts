import 'server-only';
import crypto from 'node:crypto';
import type { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase/server';

export const DEVICE_SESSION_COOKIE_NAME = 'safelink_device_session';
// 400 days is the maximum cookie Max-Age honored by modern browsers (Safari/Chrome);
// paired with sliding renewal in /api/device/status, the device stays remembered indefinitely.
export const DEVICE_SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 400;

export interface AuthenticatedSenderDevice {
  deviceId: string;
  ownerUserId: string | null;
  deviceName: string;
  silentSosLabel: string;
}

export function hashDeviceToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function attachDeviceSessionCookie(res: NextResponse, rawToken: string): void {
  res.cookies.set(DEVICE_SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: DEVICE_SESSION_MAX_AGE_SECONDS,
  });
}

export async function authenticateSenderDevice(
  req: NextRequest
): Promise<AuthenticatedSenderDevice | null> {
  const rawToken = req.cookies.get(DEVICE_SESSION_COOKIE_NAME)?.value;
  if (!rawToken || rawToken.length < 32) {
    return null;
  }

  const tokenHash = hashDeviceToken(rawToken);
  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from('sender_devices')
    .select('id, owner_user_id, device_name, silent_sos_label, is_active, revoked_at')
    .eq('session_token_hash', tokenHash)
    .maybeSingle();

  if (error || !data || !data.is_active || data.revoked_at !== null) {
    return null;
  }

  return {
    deviceId: data.id as string,
    ownerUserId: (data.owner_user_id as string | null) ?? null,
    deviceName: data.device_name as string,
    silentSosLabel: data.silent_sos_label as string,
  };
}
