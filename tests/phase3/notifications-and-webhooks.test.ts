import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import {
  buildEmergencyEmailPayload,
  buildEmergencySmsBody,
  type NotificationSessionContext,
} from '@/lib/notifications/messages';
import { TwilioTelephonyAdapter } from '@/lib/telephony/twilio';

const mockAdminFrom = vi.fn();
const mockAdminRpc = vi.fn();
const mockGetAuthRecipientFromReq = vi.fn();
const mockCheckRateLimit = vi.fn();
const mockWriteAuditLog = vi.fn();

vi.mock('@/lib/supabase/server', () => ({
  getSupabaseAdmin: () => ({
    from: (...args: unknown[]) => mockAdminFrom(...args),
    rpc: (...args: unknown[]) => mockAdminRpc(...args),
  }),
}));

vi.mock('@/lib/auth/recipient', () => ({
  getAuthenticatedRecipientFromRequest: (...args: unknown[]) =>
    mockGetAuthRecipientFromReq(...args),
}));

vi.mock('@/lib/security/http', async () => {
  const actual = await vi.importActual<typeof import('@/lib/security/http')>('@/lib/security/http');
  return {
    ...actual,
    checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
    writeAuditLog: (...args: unknown[]) => mockWriteAuditLog(...args),
  };
});

import { POST as acknowledgeSession } from '@/app/api/sessions/[id]/acknowledge/route';
import { POST as telephonyWebhook } from '@/app/api/webhooks/telephony/route';

describe('Notification message formatting', () => {
  const baseCtx: NotificationSessionContext = {
    id: '11111111-2222-4333-8444-555555555555',
    status: 'active',
    isTestMode: false,
    serverReceivedAt: '2026-12-14T17:30:00.000Z',
    locationStatus: 'unavailable',
    latitude: null,
    longitude: null,
    accuracyMeters: null,
    locationCapturedAt: null,
    channelStatuses: { voice: 'submitted', sms: 'submitted', email: 'accepted' },
  };

  it('never fabricates missing location and never includes 112 in SMS or email', () => {
    const sms = buildEmergencySmsBody(baseCtx, 'https://safe-link-chi.vercel.app', 'initial');
    const email = buildEmergencyEmailPayload(baseCtx, 'https://safe-link-chi.vercel.app', 'initial');

    expect(sms).toContain('UNAVAILABLE');
    expect(sms).toContain('Coords: unavailable');
    expect(sms).toContain('https://safe-link-chi.vercel.app/recipient?session=');
    expect(sms).not.toContain('112');

    expect(email.subject).toBe(`URGENT — SafeLink SOS Activated — ${baseCtx.id}`);
    expect(email.text).toContain('Location Status: UNAVAILABLE');
    expect(email.text).toContain('Map Link: unavailable');
    expect(email.text).not.toContain('112');
    expect(email.html).not.toContain('112');
  });

  it('formats current coordinates, accuracy, and OpenStreetMap link when GPS exists', () => {
    const withGps: NotificationSessionContext = {
      ...baseCtx,
      locationStatus: 'current',
      latitude: 28.6139,
      longitude: 77.209,
      accuracyMeters: 14.2,
      locationCapturedAt: '2026-12-14T17:29:50.000Z',
    };

    const sms = buildEmergencySmsBody(withGps, 'https://safe-link-chi.vercel.app', 'initial');
    const email = buildEmergencyEmailPayload(withGps, 'https://safe-link-chi.vercel.app', 'initial');

    expect(sms).toContain('Loc: CURRENT');
    expect(sms).toContain('28.61390,77.20900');
    expect(sms).toContain('Acc: 14m');
    expect(email.text).toContain('https://www.openstreetmap.org/?mlat=28.613900&mlon=77.209000');
  });
});

describe('Telephony webhooks & recipient acknowledgement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('TWILIO_AUTH_TOKEN', 'twilio-test-auth-token');
    mockCheckRateLimit.mockResolvedValue({
      allowed: true,
      errored: false,
      remaining: 20,
      resetAt: new Date().toISOString(),
    });
    mockWriteAuditLog.mockResolvedValue(undefined);
  });

  function signTwilio(url: string, params: Record<string, string>, token: string): string {
    const keys = Object.keys(params).sort();
    let str = url;
    for (const k of keys) str += k + params[k];
    return crypto.createHmac('sha1', token).update(str, 'utf8').digest('base64');
  }

  it('rejects invalid Twilio webhook signatures with 403', async () => {
    const adapter = new TwilioTelephonyAdapter();
    expect(
      adapter.verifyWebhookSignature({
        url: 'https://safe-link-chi.vercel.app/api/webhooks/telephony',
        rawBody: 'CallSid=CA123&CallStatus=completed',
        formParams: { CallSid: 'CA123', CallStatus: 'completed' },
        headers: new Headers({ 'x-twilio-signature': 'bad-signature' }),
      })
    ).toBe(false);

    const req = new NextRequest('http://localhost:3000/api/webhooks/telephony', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-twilio-signature': 'invalid',
      },
      body: 'CallSid=CA123&CallStatus=completed',
    });

    const res = await telephonyWebhook(req);
    expect(res.status).toBe(403);
  });

  it('deduplicates repeated provider webhook events by provider_event_id', async () => {
    const url = 'http://localhost:3000/api/webhooks/telephony?provider=twilio&session_id=11111111-1111-4111-8111-111111111111';
    const params = { CallSid: 'CA999', CallStatus: 'completed', SequenceNumber: '2' };
    const sig = signTwilio(url, params, 'twilio-test-auth-token');

    mockAdminFrom.mockImplementation((table: string) => {
      if (table === 'provider_webhook_events') {
        return {
          insert: async () => ({ error: { code: '23505', message: 'duplicate key' } }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const req = new NextRequest(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-twilio-signature': sig,
      },
      body: new URLSearchParams(params).toString(),
    });

    const res = await telephonyWebhook(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.deduplicated).toBe(true);
  });

  it('handles authenticated dashboard acknowledgement and stops retries', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    mockGetAuthRecipientFromReq.mockResolvedValueOnce({
      userId: 'recipient-user-1',
      email: 'aaravrawat171@gmail.com',
      displayName: 'Aarav',
    });
    mockAdminRpc.mockResolvedValueOnce({
      data: [
        {
          acknowledged: true,
          error_code: null,
          status: 'acknowledged',
          acknowledged_at: '2026-12-14T17:35:00.000Z',
        },
      ],
      error: null,
    });

    const req = new NextRequest(`http://localhost:3000/api/sessions/${sessionId}/acknowledge`, {
      method: 'POST',
      headers: {
        host: 'localhost:3000',
        origin: 'http://localhost:3000',
      },
    });

    const res = await acknowledgeSession(req, {
      params: Promise.resolve({ id: sessionId }),
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.acknowledged).toBe(true);
    expect(json.status).toBe('acknowledged');
  });
});
