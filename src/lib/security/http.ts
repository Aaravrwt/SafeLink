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

function describeSupabaseConfig(): string {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  let host = 'unset';
  if (url) {
    try {
      host = new URL(url).host;
    } catch {
      host = 'invalid-url';
    }
  }
  const keyType = !key
    ? 'missing'
    : key.startsWith('sb_secret_')
      ? 'sb_secret'
      : key.startsWith('sb_publishable_')
        ? 'sb_publishable'
        : key.startsWith('eyJ')
          ? 'jwt'
          : 'other';
  return `host=${host}, keyType=${keyType}`;
}

async function checkRateLimitViaTable(
  bucketKey: string,
  windowSeconds: number,
  maxRequests: number
): Promise<RateLimitResult> {
  const supabase = getSupabaseAdmin();
  const now = new Date();

  const { data: existing, error: selectError } = await supabase
    .from('rate_limit_buckets')
    .select('window_started_at, request_count')
    .eq('bucket_key', bucketKey)
    .maybeSingle();

  if (selectError) {
    return {
      allowed: false,
      errored: true,
      errorMessage: `${selectError.message} [${describeSupabaseConfig()}]`,
      remaining: 0,
      resetAt: new Date(now.getTime() + windowSeconds * 1000).toISOString(),
    };
  }

  let nextCount = 1;
  let windowStart = now;

  if (existing) {
    const prevStart = new Date(existing.window_started_at as string);
    if (prevStart.getTime() + windowSeconds * 1000 > now.getTime()) {
      windowStart = prevStart;
      nextCount = (existing.request_count as number) + 1;
    }
  }

  const { error: upsertError } = await supabase.from('rate_limit_buckets').upsert(
    {
      bucket_key: bucketKey,
      window_started_at: windowStart.toISOString(),
      request_count: nextCount,
    },
    { onConflict: 'bucket_key' }
  );

  if (upsertError) {
    return {
      allowed: false,
      errored: true,
      errorMessage: `${upsertError.message} [${describeSupabaseConfig()}]`,
      remaining: 0,
      resetAt: new Date(windowStart.getTime() + windowSeconds * 1000).toISOString(),
    };
  }

  return {
    allowed: nextCount <= maxRequests,
    errored: false,
    remaining: Math.max(maxRequests - nextCount, 0),
    resetAt: new Date(windowStart.getTime() + windowSeconds * 1000).toISOString(),
  };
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
    return checkRateLimitViaTable(bucketKey, windowSeconds, maxRequests);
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
