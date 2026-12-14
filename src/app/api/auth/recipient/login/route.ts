import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import {
  checkRateLimit,
  enforceHttps,
  getClientIpHash,
  hashSensitiveValue,
  verifySameOrigin,
  writeAuditLog,
} from '@/lib/security/http';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { createSupabaseRouteHandlerClient } from '@/lib/supabase/ssr';

const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(8).max(256),
});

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
    return NextResponse.json(
      { ok: false, error: 'FORBIDDEN_ORIGIN', message: 'Invalid request origin.' },
      { status: 403 }
    );
  }

  if (
    !process.env.NEXT_PUBLIC_SUPABASE_URL ||
    !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    !process.env.SUPABASE_SERVICE_ROLE_KEY
  ) {
    return NextResponse.json(
      {
        ok: false,
        error: 'SERVER_NOT_CONFIGURED',
        message: 'Supabase environment variables are not configured in .env.local yet.',
      },
      { status: 503 }
    );
  }

  if (ipHash) {
    const ipLimit = await checkRateLimit(`login:ip:${ipHash}`, 900, 15);
    if (ipLimit.errored) {
      return NextResponse.json(
        {
          ok: false,
          error: 'DATABASE_NOT_READY',
          message:
            'Database schema or service key is not ready (run 0001_initial_schema.sql in Supabase SQL Editor).',
        },
        { status: 503 }
      );
    }
    if (!ipLimit.allowed) {
      await writeAuditLog({
        eventType: 'recipient.login_rate_limited',
        actorType: 'anonymous',
        ipHash,
        userAgent,
        outcome: 'rate_limited',
        details: { scope: 'ip', resetAt: ipLimit.resetAt },
      });
      return NextResponse.json(
        { ok: false, error: 'RATE_LIMITED', message: 'Too many login attempts. Try again later.' },
        { status: 429, headers: { 'Retry-After': '60' } }
      );
    }
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: 'INVALID_JSON', message: 'Request body must be valid JSON.' },
      { status: 400 }
    );
  }

  const parsed = loginSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, error: 'VALIDATION_ERROR', message: 'Valid email and password are required.' },
      { status: 400 }
    );
  }

  const normalizedEmail = parsed.data.email.trim().toLowerCase();
  const emailHash = hashSensitiveValue(normalizedEmail);
  const emailLimit = await checkRateLimit(`login:email:${emailHash}`, 900, 8);
  if (!emailLimit.allowed) {
    await writeAuditLog({
      eventType: 'recipient.login_rate_limited',
      actorType: 'anonymous',
      ipHash,
      userAgent,
      outcome: 'rate_limited',
      details: { scope: 'email', resetAt: emailLimit.resetAt },
    });
    return NextResponse.json(
      { ok: false, error: 'RATE_LIMITED', message: 'Too many login attempts. Try again later.' },
      { status: 429, headers: { 'Retry-After': '60' } }
    );
  }

  const { supabase, applyCookies } = createSupabaseRouteHandlerClient(req);

  const { data, error } = await supabase.auth.signInWithPassword({
    email: normalizedEmail,
    password: parsed.data.password,
  });

  if (error || !data.user) {
    await writeAuditLog({
      eventType: 'recipient.login_rejected',
      actorType: 'anonymous',
      ipHash,
      userAgent,
      outcome: 'rejected',
      details: { reason: 'INVALID_CREDENTIALS' },
    });
    return NextResponse.json(
      { ok: false, error: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' },
      { status: 401 }
    );
  }

  const admin = getSupabaseAdmin();
  const { data: profile } = await admin
    .from('profiles')
    .select('id, role, display_name')
    .eq('id', data.user.id)
    .maybeSingle();

  if (!profile || profile.role !== 'recipient') {
    await supabase.auth.signOut();
    await writeAuditLog({
      eventType: 'recipient.login_rejected',
      actorType: 'auth_user',
      actorId: data.user.id,
      ipHash,
      userAgent,
      outcome: 'rejected',
      details: { reason: 'NOT_RECIPIENT_ROLE' },
    });
    return applyCookies(
      NextResponse.json(
        { ok: false, error: 'FORBIDDEN_ROLE', message: 'Account is not authorized as a recipient.' },
        { status: 403 }
      )
    );
  }

  await writeAuditLog({
    eventType: 'recipient.login_success',
    actorType: 'recipient_user',
    actorId: data.user.id,
    ipHash,
    userAgent,
    outcome: 'success',
  });

  return applyCookies(
    NextResponse.json(
      {
        ok: true,
        recipient: {
          userId: data.user.id,
          displayName: profile.display_name,
        },
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    )
  );
}
