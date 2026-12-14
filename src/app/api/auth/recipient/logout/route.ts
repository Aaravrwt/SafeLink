import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedRecipientFromRequest } from '@/lib/auth/recipient';
import {
  enforceHttps,
  getClientIpHash,
  verifySameOrigin,
  writeAuditLog,
} from '@/lib/security/http';
import { createSupabaseRouteHandlerClient } from '@/lib/supabase/ssr';

export async function POST(req: NextRequest) {
  if (!enforceHttps(req)) {
    return NextResponse.json(
      { ok: false, error: 'HTTPS_REQUIRED' },
      { status: 403 }
    );
  }

  if (!verifySameOrigin(req)) {
    return NextResponse.json(
      { ok: false, error: 'FORBIDDEN_ORIGIN' },
      { status: 403 }
    );
  }

  const recipient = await getAuthenticatedRecipientFromRequest(req);
  const { supabase, applyCookies } = createSupabaseRouteHandlerClient(req);
  await supabase.auth.signOut();

  if (recipient) {
    await writeAuditLog({
      eventType: 'recipient.logout',
      actorType: 'recipient_user',
      actorId: recipient.userId,
      ipHash: getClientIpHash(req),
      userAgent: req.headers.get('user-agent')?.slice(0, 256) ?? null,
      outcome: 'success',
    });
  }

  return applyCookies(
    NextResponse.json({ ok: true }, { status: 200, headers: { 'Cache-Control': 'no-store' } })
  );
}
