import 'server-only';
import crypto from 'node:crypto';
import type { NextRequest } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase/server';

export function enforceHttps(req: NextRequest): boolean {
  if (process.env.NODE_ENV !== 'production') {
    return true;
  }

  const forwardedProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  if (forwardedProto) {
    return forwardedProto === 'https';
  }

  return req.nextUrl.protocol === 'https:';
}

/**
 * Verifies same-origin for cookie-authenticated state-changing endpoints.
 */
export function verifySameOrigin(req: NextRequest): boolean {
  const origin = req.headers.get('origin');
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host');

  if (!origin) {
    // Allow non-browser / same-origin fetch without Origin only if Sec-Fetch-Site is same-origin
    const fetchSite = req.headers.get('sec-fetch-site');
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return false;
    }
    return process.env.NODE_ENV !== 'production' || fetchSite === 'same-origin';
  }

  try {
    const originUrl = new URL(origin);
    if (process.env.NEXT_PUBLIC_APP_URL) {
      const configured = new URL(process.env.NEXT_PUBLIC_APP_URL);
      if (originUrl.origin === configured.origin) {
        return true;
      }
    }
    return Boolean(host && originUrl.host === host);
  } catch {
    return false;
  }
}

export function hashSensitiveValue(value: string): string {
  const salt = process.env.AUDIT_HASH_SALT ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? 'safelink-dev-salt';
  return crypto.createHmac('sha256', salt).update(value).digest('hex');
}

export function getClientIpHash(req: NextRequest): string | null {
  const forwardedFor = req.headers.get('x-forwarded-for');
  const rawIp = forwardedFor?.split(',')[0]?.trim() ?? req.headers.get('x-real-ip');
  if (!rawIp) {
    return null;
  }
  return hashSensitiveValue(rawIp);
}

export interface RateLimitResult {
  allowed: boolean;
  errored?: boolean;
  errorMessage?: string;
  remaining: number;
  resetAt: string;
}

export async function checkRateLimit(
  bucketKey: string,
  windowSeconds: number,
  maxRequests: number
): Promise<RateLimitResult> {
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase.rpc('check_rate_limit', {
    p_bucket_key: bucketKey,
    p_window_seconds: windowSeconds,
    p_max_requests: maxRequests,
  });

  if (error || !data || !Array.isArray(data) || data.length === 0) {
    // Fail closed, but surface that the rate-limit store errored so callers return 503 instead of a misleading 429
    return {
      allowed: false,
      errored: true,
      errorMessage: error?.message ?? 'RATE_LIMIT_STORE_UNAVAILABLE',
      remaining: 0,
      resetAt: new Date(Date.now() + windowSeconds * 1000).toISOString(),
    };
  }

  const row = data[0] as { allowed: boolean; remaining: number; reset_at: string };
  return {
    allowed: row.allowed,
    errored: false,
    remaining: row.remaining,
    resetAt: row.reset_at,
  };
}

export async function writeAuditLog(params: {
  eventType: string;
  actorType: string;
  actorId?: string | null;
  sessionId?: string | null;
  ipHash?: string | null;
  userAgent?: string | null;
  outcome: 'success' | 'rejected' | 'error' | 'rate_limited';
  details?: Record<string, unknown>;
}): Promise<void> {
  try {
    const supabase = getSupabaseAdmin();
    await supabase.from('audit_logs').insert({
      event_type: params.eventType,
      actor_type: params.actorType,
      actor_id: params.actorId ?? null,
      session_id: params.sessionId ?? null,
      ip_hash: params.ipHash ?? null,
      user_agent: params.userAgent ?? null,
      outcome: params.outcome,
      details: params.details ?? {},
    });
  } catch {
    // Audit logging must not mask the primary error response
  }
}
