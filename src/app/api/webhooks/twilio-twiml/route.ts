import { NextRequest, NextResponse } from 'next/server';
import { VOICE_ANNOUNCEMENT_TEXT } from '@/lib/notifications/messages';
import { getTelephonyProvider } from '@/lib/telephony';

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

async function handleTwimlRequest(req: NextRequest) {
  const provider = getTelephonyProvider();
  const rawBody = req.method === 'POST' ? await req.text() : '';
  const formParams: Record<string, string> = {};
  if (rawBody) {
    const parsed = new URLSearchParams(rawBody);
    for (const [k, v] of parsed.entries()) {
      formParams[k] = v;
    }
  }

  // Verify Twilio signature if signature header is present
  if (req.headers.get('x-twilio-signature')) {
    const signatureUrl = process.env.NEXT_PUBLIC_APP_URL
      ? `${process.env.NEXT_PUBLIC_APP_URL.replace(/\/+$/, '')}${req.nextUrl.pathname}${req.nextUrl.search}`
      : req.url;

    const valid = provider.verifyWebhookSignature({
      url: signatureUrl,
      rawBody,
      formParams,
      headers: req.headers,
    });
    if (!valid) {
      return NextResponse.json({ ok: false, error: 'INVALID_SIGNATURE' }, { status: 403 });
    }
  }

  const spoken = escapeXml(VOICE_ANNOUNCEMENT_TEXT);
  const xml = `<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="alice">${spoken}</Say><Pause length="1"/><Say voice="alice">${spoken}</Say></Response>`;

  return new NextResponse(xml, {
    status: 200,
    headers: { 'Content-Type': 'text/xml; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

export async function POST(req: NextRequest) {
  return handleTwimlRequest(req);
}

export async function GET(req: NextRequest) {
  return handleTwimlRequest(req);
}
