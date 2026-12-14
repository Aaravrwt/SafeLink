import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

const mockAuthDevice = vi.fn();
const mockCheckRateLimit = vi.fn();
const mockWriteAuditLog = vi.fn();
const mockRpc = vi.fn();
const mockFrom = vi.fn();

vi.mock('@/lib/auth/device', () => ({
  authenticateSenderDevice: (...args: unknown[]) => mockAuthDevice(...args),
  DEVICE_SESSION_COOKIE_NAME: 'safelink_device_session',
  hashDeviceToken: (v: string) => `hash:${v}`,
}));

const mockProcessDueOutboxJobs = vi.fn();
vi.mock('@/lib/notifications/dispatcher', () => ({
  processDueOutboxJobs: (...args: unknown[]) => mockProcessDueOutboxJobs(...args),
}));

vi.mock('@/lib/security/http', async () => {
  const actual = await vi.importActual<typeof import('@/lib/security/http')>('@/lib/security/http');
  return {
    ...actual,
    checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
    writeAuditLog: (...args: unknown[]) => mockWriteAuditLog(...args),
  };
});

vi.mock('@/lib/supabase/server', () => ({
  getSupabaseAdmin: () => ({
    rpc: (...args: unknown[]) => mockRpc(...args),
    from: (...args: unknown[]) => mockFrom(...args),
  }),
}));

import { POST as createSos } from '@/app/api/sos/route';
import { GET as getSosStatus } from '@/app/api/sos/[id]/route';
import { POST as cancelSos } from '@/app/api/sos/[id]/cancel/route';
import { POST as sendNowSos } from '@/app/api/sos/[id]/send-now/route';

function makeRequest(
  url: string,
  options: {
    method?: string;
    body?: unknown;
    origin?: string;
    proto?: string;
  } = {}
) {
  const headers = new Headers();
  headers.set('host', 'localhost:3000');
  if (options.origin !== undefined) {
    if (options.origin) headers.set('origin', options.origin);
  } else {
    headers.set('origin', 'http://localhost:3000');
  }
  if (options.proto) {
    headers.set('x-forwarded-proto', options.proto);
  }
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json');
  }

  return new NextRequest(url, {
    method: options.method ?? 'POST',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

describe('Phase 1 SOS API flow', () => {
  const validDevice = {
    deviceId: '11111111-1111-4111-8111-111111111111',
    ownerUserId: null,
    deviceName: "Saesha's iPhone",
    silentSosLabel: 'Sync completed',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('NODE_ENV', 'test');
    mockAuthDevice.mockResolvedValue(validDevice);
    mockCheckRateLimit.mockResolvedValue({
      allowed: true,
      remaining: 14,
      resetAt: new Date(Date.now() + 60_000).toISOString(),
    });
    mockProcessDueOutboxJobs.mockResolvedValue([]);
    mockWriteAuditLog.mockResolvedValue(undefined);
  });

  it('rejects unauthenticated devices with 401 and audit log', async () => {
    mockAuthDevice.mockResolvedValue(null);
    const req = makeRequest('http://localhost:3000/api/sos', {
      body: {
        event_id: '22222222-2222-4222-8222-222222222222',
        idempotency_key: '22222222-2222-4222-8222-222222222222:create',
      },
    });

    const res = await createSos(req);
    expect(res.status).toBe(401);
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'sos.create_rejected', outcome: 'rejected' })
    );
  });

  it('rejects cross-origin requests with 403', async () => {
    const req = makeRequest('http://localhost:3000/api/sos', {
      origin: 'https://evil.example',
      body: {},
    });

    const res = await createSos(req);
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.error).toBe('FORBIDDEN_ORIGIN');
  });

  it('enforces HTTPS in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const req = makeRequest('http://localhost:3000/api/sos', {
      proto: 'http',
      body: {},
    });

    const res = await createSos(req);
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.error).toBe('HTTPS_REQUIRED');
  });

  it('enforces rate limiting with 429', async () => {
    mockCheckRateLimit.mockResolvedValueOnce({
      allowed: false,
      remaining: 0,
      resetAt: new Date().toISOString(),
    });

    const req = makeRequest('http://localhost:3000/api/sos', {
      body: {
        event_id: '22222222-2222-4222-8222-222222222222',
        idempotency_key: '22222222-2222-4222-8222-222222222222:create',
      },
    });

    const res = await createSos(req);
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('15');
  });

  it('creates emergency session with 7s server window and deduplicates retries', async () => {
    const eventId = '22222222-2222-4222-8222-222222222222';
    const receivedAt = '2026-12-12T00:00:00.000Z';
    const dispatchAt = '2026-12-12T00:00:07.000Z';

    mockRpc
      .mockResolvedValueOnce({
        data: [
          {
            deduplicated: false,
            conflict_reason: null,
            session_id: eventId,
            status: 'pending_cancel_window',
            server_received_at: receivedAt,
            dispatch_at: dispatchAt,
            is_test_mode: false,
            is_silent_mode: false,
            location_status: 'unavailable',
            audio_status: 'not_enabled',
          },
        ],
        error: null,
      })
      .mockResolvedValueOnce({
        data: [
          {
            deduplicated: true,
            conflict_reason: null,
            session_id: eventId,
            status: 'pending_cancel_window',
            server_received_at: receivedAt,
            dispatch_at: dispatchAt,
            is_test_mode: false,
            is_silent_mode: false,
            location_status: 'unavailable',
            audio_status: 'not_enabled',
          },
        ],
        error: null,
      });

    const payload = {
      event_id: eventId,
      idempotency_key: `${eventId}:create`,
      trigger_type: 'hold_button',
      is_test_mode: false,
      is_silent_mode: false,
      location: null,
    };

    const first = await createSos(makeRequest('http://localhost:3000/api/sos', { body: payload }));
    expect(first.status).toBe(201);
    const firstJson = await first.json();
    expect(firstJson.deduplicated).toBe(false);
    expect(firstJson.session.status).toBe('pending_cancel_window');
    expect(firstJson.session.location_status).toBe('unavailable');
    expect(firstJson.session.cancel_window_ms).toBe(7000);

    const retry = await createSos(makeRequest('http://localhost:3000/api/sos', { body: payload }));
    expect(retry.status).toBe(200);
    const retryJson = await retry.json();
    expect(retryJson.deduplicated).toBe(true);
    expect(retryJson.session.id).toBe(eventId);
  });

  it('refuses test mode SOS when no isolated test recipient is configured', async () => {
    mockRpc.mockResolvedValueOnce({
      data: [{ conflict_reason: 'NO_TEST_RECIPIENT_CONFIGURED' }],
      error: null,
    });

    const res = await createSos(
      makeRequest('http://localhost:3000/api/sos', {
        body: {
          event_id: '33333333-3333-4333-8333-333333333333',
          idempotency_key: '33333333-3333-4333-8333-333333333333:create',
          trigger_type: 'test_sos',
          is_test_mode: true,
        },
      })
    );

    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json.error).toBe('NO_TEST_RECIPIENT_CONFIGURED');
  });

  it('cancels within 7s window and rejects cancel after dispatch with ALREADY_DISPATCHED', async () => {
    const id = '44444444-4444-4444-8444-444444444444';
    mockRpc
      .mockResolvedValueOnce({
        data: [{ cancelled: true, error_code: null, status: 'cancelled_false_alarm' }],
        error: null,
      })
      .mockResolvedValueOnce({
        data: [{ cancelled: false, error_code: 'ALREADY_DISPATCHED', status: 'notifications_queued' }],
        error: null,
      });

    const okRes = await cancelSos(makeRequest(`http://localhost:3000/api/sos/${id}/cancel`), {
      params: Promise.resolve({ id }),
    });
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json();
    expect(okJson.status).toBe('cancelled_false_alarm');

    const lateRes = await cancelSos(makeRequest(`http://localhost:3000/api/sos/${id}/cancel`), {
      params: Promise.resolve({ id }),
    });
    expect(lateRes.status).toBe(409);
    const lateJson = await lateRes.json();
    expect(lateJson.error).toBe('ALREADY_DISPATCHED');
  });

  it('send-now accelerates dispatch_at and status endpoint confirms sent only when outbox exists', async () => {
    const id = '55555555-5555-4555-8555-555555555555';
    mockRpc
      .mockResolvedValueOnce({
        data: [
          {
            accepted: true,
            error_code: null,
            status: 'pending_cancel_window',
            dispatch_at: '2026-12-12T00:00:00.000Z',
          },
        ],
        error: null,
      })
      .mockResolvedValueOnce({
        data: [{ session_id: id, recipient_id: 'rec-1', is_test_mode: false }],
        error: null,
      });

    // Mock GET /api/sos/[id] and send-now status lookup returning confirmed queued state + 3 outbox rows
    mockFrom.mockImplementation((table: string) => {
      if (table === 'emergency_sessions') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id,
                  sender_device_id: validDevice.deviceId,
                  status: 'notifications_queued',
                  server_received_at: '2026-12-12T00:00:00.000Z',
                  dispatch_at: '2026-12-12T00:00:00.000Z',
                  cancelled_at: null,
                  dispatched_at: '2026-12-12T00:00:00.000Z',
                  acknowledged_at: null,
                  safe_reported_at: null,
                  is_test_mode: false,
                  is_silent_mode: false,
                  location_status: 'unavailable',
                  audio_status: 'not_enabled',
                },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'notification_outbox') {
        return {
          select: () => ({
            eq: async () => ({ count: 3, error: null }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const sendNowRes = await sendNowSos(
      makeRequest(`http://localhost:3000/api/sos/${id}/send-now`),
      { params: Promise.resolve({ id }) }
    );
    expect(sendNowRes.status).toBe(200);
    const sendNowJson = await sendNowRes.json();
    expect(sendNowJson.alertConfirmedSent).toBe(true);
    expect(mockProcessDueOutboxJobs).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: id })
    );

    const statusRes = await getSosStatus(
      makeRequest(`http://localhost:3000/api/sos/${id}`, { method: 'GET' }),
      { params: Promise.resolve({ id }) }
    );
    expect(statusRes.status).toBe(200);
    const statusJson = await statusRes.json();
    expect(statusJson.alertConfirmedSent).toBe(true);
    expect(statusJson.outboxQueuedCount).toBe(3);
  });

  it('supports instant_dispatch=true on POST /api/sos for zero-delay parallel delivery', async () => {
    const eventId = '66666666-6666-4666-8666-666666666666';
    mockRpc
      .mockResolvedValueOnce({
        data: [
          {
            deduplicated: false,
            conflict_reason: null,
            session_id: eventId,
            status: 'pending_cancel_window',
            server_received_at: '2026-12-14T17:30:00.000Z',
            dispatch_at: '2026-12-14T17:30:07.000Z',
            is_test_mode: false,
            is_silent_mode: false,
            location_status: 'unavailable',
            audio_status: 'not_enabled',
          },
        ],
        error: null,
      })
      .mockResolvedValueOnce({
        data: [{ accepted: true, error_code: null, status: 'pending_cancel_window', dispatch_at: '2026-12-14T17:30:00.000Z' }],
        error: null,
      })
      .mockResolvedValueOnce({
        data: [{ session_id: eventId, recipient_id: 'rec-1', is_test_mode: false }],
        error: null,
      });

    mockFrom.mockImplementation((table: string) => {
      if (table === 'emergency_sessions') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { status: 'active', dispatch_at: '2026-12-14T17:30:00.000Z' },
                error: null,
              }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const res = await createSos(
      makeRequest('http://localhost:3000/api/sos', {
        body: {
          event_id: eventId,
          idempotency_key: `${eventId}:create`,
          trigger_type: 'hold_button',
          instant_dispatch: true,
        },
      })
    );

    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.alertConfirmedSent).toBe(true);
    expect(json.session.status).toBe('active');
    expect(mockProcessDueOutboxJobs).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: eventId })
    );
  });
});
