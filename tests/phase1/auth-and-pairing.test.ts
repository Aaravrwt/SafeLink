import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

const mockCheckRateLimit = vi.fn();
const mockWriteAuditLog = vi.fn();
const mockSignInWithPassword = vi.fn();
const mockSignOut = vi.fn();
const mockGetAuthRecipientFromReq = vi.fn();
const mockAdminFrom = vi.fn();

vi.mock('@/lib/security/http', async () => {
  const actual = await vi.importActual<typeof import('@/lib/security/http')>('@/lib/security/http');
  return {
    ...actual,
    checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
    writeAuditLog: (...args: unknown[]) => mockWriteAuditLog(...args),
  };
});

vi.mock('@/lib/supabase/ssr', () => ({
  createSupabaseRouteHandlerClient: () => ({
    supabase: {
      auth: {
        signInWithPassword: (...args: unknown[]) => mockSignInWithPassword(...args),
        signOut: (...args: unknown[]) => mockSignOut(...args),
      },
    },
    applyCookies: <T,>(res: T) => res,
  }),
  createSupabaseServerComponentClient: vi.fn(),
}));

vi.mock('@/lib/auth/recipient', () => ({
  getAuthenticatedRecipientFromRequest: (...args: unknown[]) =>
    mockGetAuthRecipientFromReq(...args),
  getAuthenticatedRecipient: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({
  getSupabaseAdmin: () => ({
    from: (...args: unknown[]) => mockAdminFrom(...args),
  }),
}));

import { POST as recipientLogin } from '@/app/api/auth/recipient/login/route';
import { GET as getDeviceStatus } from '@/app/api/device/status/route';
import { POST as createPairing } from '@/app/api/pairing/create/route';
import { POST as redeemPairing } from '@/app/api/pairing/redeem/route';

function makeJsonPost(url: string, body: unknown) {
  return new NextRequest(url, {
    method: 'POST',
    headers: {
      host: 'localhost:3000',
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

describe('Phase 1 Recipient Auth & Device Pairing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-test-key');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role-test-key');
    mockCheckRateLimit.mockResolvedValue({
      allowed: true,
      remaining: 5,
      resetAt: new Date(Date.now() + 60_000).toISOString(),
    });
    mockWriteAuditLog.mockResolvedValue(undefined);
    mockSignOut.mockResolvedValue({ error: null });
  });

  it('rejects recipient login if user profile does not have role=recipient', async () => {
    mockSignInWithPassword.mockResolvedValueOnce({
      data: { user: { id: 'user-1', email: 'other@example.com' } },
      error: null,
    });
    mockAdminFrom.mockReturnValueOnce({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: { id: 'user-1', role: 'sender', display_name: 'Not Recipient' },
            error: null,
          }),
        }),
      }),
    });

    const res = await recipientLogin(
      makeJsonPost('http://localhost:3000/api/auth/recipient/login', {
        email: 'other@example.com',
        password: 'password123',
      })
    );

    expect(res.status).toBe(403);
    expect(mockSignOut).toHaveBeenCalled();
  });

  it('requires authenticated recipient to create a pairing code', async () => {
    mockGetAuthRecipientFromReq.mockResolvedValueOnce(null);

    const res = await createPairing(
      makeJsonPost('http://localhost:3000/api/pairing/create', {
        device_label: "Saesha's iPhone",
      })
    );

    expect(res.status).toBe(401);
  });

  it('redeems valid single-use pairing code and sets HttpOnly session cookie', async () => {
    mockAdminFrom.mockImplementation((table: string) => {
      if (table === 'device_pairing_tokens') {
        return {
          update: () => ({
            eq: () => ({
              is: () => ({
                gt: () => ({
                  select: () => ({
                    maybeSingle: async () => ({
                      data: { id: 'tok-1', device_label: "Saesha's iPhone" },
                      error: null,
                    }),
                  }),
                }),
              }),
              eq: async () => ({ error: null }),
            }),
          }),
        };
      }
      if (table === 'sender_devices') {
        return {
          insert: () => ({
            select: () => ({
              single: async () => ({
                data: {
                  id: 'dev-1',
                  device_name: "Saesha's iPhone",
                  silent_sos_label: 'Sync completed',
                },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'trusted_recipients') {
        return {
          select: () => ({
            eq: async () => ({
              data: [
                { phone_e164: '+919810082728', is_test_recipient: false },
                { phone_e164: '+910000000000', is_test_recipient: true },
              ],
              error: null,
            }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const res = await redeemPairing(
      makeJsonPost('http://localhost:3000/api/pairing/redeem', {
        code: 'ABCDE-23456',
      })
    );

    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.device.id).toBe('dev-1');
    expect(json.hasTestRecipient).toBe(true);

    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('safelink_device_session=');
    expect(setCookie.toLowerCase()).toContain('httponly');
  });

  it('rejects invalid or expired pairing codes with 401', async () => {
    mockAdminFrom.mockImplementation((table: string) => {
      if (table === 'device_pairing_tokens') {
        return {
          update: () => ({
            eq: () => ({
              is: () => ({
                gt: () => ({
                  select: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const res = await redeemPairing(
      makeJsonPost('http://localhost:3000/api/pairing/redeem', {
        code: 'EXPIRED-CODE',
      })
    );

    expect(res.status).toBe(401);
  });

  it('pairs Saesha iPhone via SAESHA_PAIRING_PASSWORD once and locks out a second device', async () => {
    vi.stubEnv('SAESHA_PAIRING_PASSWORD', 'SL-9X4K-7M2P-8Q5W');

    let activeCount = 0;
    mockAdminFrom.mockImplementation((table: string) => {
      if (table === 'device_pairing_tokens') {
        return {
          update: () => ({
            eq: () => ({
              is: () => ({
                gt: () => ({
                  select: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'sender_devices') {
        return {
          select: () => ({
            eq: () => ({
              is: async () => ({ count: activeCount, error: null }),
            }),
          }),
          insert: () => ({
            select: () => ({
              single: async () => {
                activeCount = 1;
                return {
                  data: {
                    id: 'dev-iphone',
                    device_name: "Saesha's iPhone",
                    silent_sos_label: 'Sync completed',
                  },
                  error: null,
                };
              },
            }),
          }),
        };
      }
      if (table === 'trusted_recipients') {
        return {
          select: () => ({
            eq: async () => ({
              data: [{ phone_e164: '+919810082728', is_test_recipient: false }],
              error: null,
            }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const first = await redeemPairing(
      makeJsonPost('http://localhost:3000/api/pairing/redeem', {
        code: 'SL-9X4K-7M2P-8Q5W',
      })
    );
    expect(first.status).toBe(201);
    const cookie = first.headers.get('set-cookie') ?? '';
    expect(cookie.toLowerCase()).toContain('httponly');
    expect(cookie).toContain('Max-Age=34560000');

    // Second device trying the same password is blocked with 403
    const second = await redeemPairing(
      makeJsonPost('http://localhost:3000/api/pairing/redeem', {
        code: 'SL-9X4K-7M2P-8Q5W',
      })
    );
    expect(second.status).toBe(403);
    const secondJson = await second.json();
    expect(secondJson.error).toBe('DEVICE_ALREADY_PAIRED');
  });

  it('renews the HttpOnly device cookie on GET /api/device/status so device stays remembered', async () => {
    const rawToken = 'a'.repeat(40);
    mockAdminFrom.mockImplementation((table: string) => {
      if (table === 'sender_devices') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: 'dev-iphone',
                  owner_user_id: null,
                  device_name: "Saesha's iPhone",
                  silent_sos_label: 'Sync completed',
                  is_active: true,
                  revoked_at: null,
                },
                error: null,
              }),
            }),
          }),
          update: () => ({
            eq: async () => ({ error: null }),
          }),
        };
      }
      if (table === 'trusted_recipients') {
        return {
          select: () => ({
            eq: async () => ({
              data: [{ phone_e164: '+919810082728', is_test_recipient: false }],
              error: null,
            }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const req = new NextRequest('http://localhost:3000/api/device/status', {
      method: 'GET',
      headers: {
        cookie: `safelink_device_session=${rawToken}`,
      },
    });

    const res = await getDeviceStatus(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.paired).toBe(true);
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`safelink_device_session=${rawToken}`);
    expect(setCookie).toContain('Max-Age=34560000');
  });

  it('returns 503 DATABASE_NOT_READY instead of misleading 429 when rate-limit RPC errors', async () => {
    mockCheckRateLimit.mockResolvedValueOnce({
      allowed: false,
      errored: true,
      errorMessage: 'Could not find the function public.check_rate_limit',
      remaining: 0,
      resetAt: new Date().toISOString(),
    });

    const req = new NextRequest('http://localhost:3000/api/pairing/redeem', {
      method: 'POST',
      headers: {
        host: 'localhost:3000',
        origin: 'http://localhost:3000',
        'x-forwarded-for': '203.0.113.10',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ code: '2X3L-7DBS-8QRY-7XS4' }),
    });

    const res = await redeemPairing(req);
    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json.error).toBe('DATABASE_NOT_READY');
  });
});
