import 'server-only';
import crypto from 'node:crypto';
import {
  buildEmergencyEmailPayload,
  buildEmergencySmsBody,
  VOICE_ANNOUNCEMENT_TEXT,
  type NotificationSessionContext,
} from '@/lib/notifications/messages';
import { sendResendEmail } from '@/lib/notifications/resend';
import type { LocationStatus } from '@/lib/sos/location';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import { getTelephonyProvider, type ProviderSendResult } from '@/lib/telephony';

const SMS_EMAIL_RETRY_DELAYS_SEC = [15, 60, 300] as const;
const VOICE_RETRY_DELAY_SEC = 150; // 2.5 minutes (within 2-3 min requirement)

interface OutboxRow {
  id: string;
  session_id: string;
  recipient_id: string;
  channel: 'voice' | 'sms' | 'email';
  outbox_kind: 'initial' | 'unanswered_call_followup' | 'safe_followup';
  outbox_state: string;
  delivery_status: string;
  attempt_count: number;
  max_attempts: number;
}

interface SessionRow {
  id: string;
  status: string;
  is_test_mode: boolean;
  server_received_at: string;
  location_status: LocationStatus;
  latitude: number | null;
  longitude: number | null;
  accuracy_meters: number | null;
  location_captured_at: string | null;
}

interface RecipientRow {
  id: string;
  phone_e164: string;
  email: string;
  is_test_recipient: boolean;
}

export interface DispatchExecutionSummary {
  outboxId: string;
  sessionId: string;
  channel: 'voice' | 'sms' | 'email';
  deliveryStatus: string;
  provider: string;
  errorCode: string | null;
  errorMessage: string | null;
}

function getAppUrl(fallbackOrigin?: string): string {
  return (
    process.env.NEXT_PUBLIC_APP_URL?.trim() ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : undefined) ||
    fallbackOrigin ||
    'http://localhost:3000'
  );
}

async function processSingleOutboxJob(
  job: OutboxRow,
  session: SessionRow,
  recipient: RecipientRow,
  channelStatuses: { voice: string; sms: string; email: string },
  appUrl: string
): Promise<DispatchExecutionSummary> {
  const admin = getSupabaseAdmin();
  const attemptNumber = job.attempt_count + 1;
  const telephony = getTelephonyProvider();

  // Safety check: test mode isolation before sending any message
  if (recipient.is_test_recipient !== session.is_test_mode) {
    throw new Error('Test-mode recipient isolation mismatch aborted dispatch.');
  }

  const ctx: NotificationSessionContext = {
    id: session.id,
    status: session.status,
    isTestMode: session.is_test_mode,
    serverReceivedAt: session.server_received_at,
    locationStatus: session.location_status,
    latitude: session.latitude,
    longitude: session.longitude,
    accuracyMeters: session.accuracy_meters,
    locationCapturedAt: session.location_captured_at,
    channelStatuses,
  };

  let result: ProviderSendResult;

  if (job.channel === 'sms') {
    const body = buildEmergencySmsBody(ctx, appUrl, job.outbox_kind);
    const statusCallbackUrl = `${appUrl.replace(/\/+$/, '')}/api/webhooks/telephony?provider=${telephony.name}&session_id=${encodeURIComponent(session.id)}`;
    result = await telephony.sendSms({
      toE164: recipient.phone_e164,
      body,
      sessionId: session.id,
      outboxId: job.id,
      statusCallbackUrl,
    });
  } else if (job.channel === 'voice') {
    const base = appUrl.replace(/\/+$/, '');
    const statusCallbackUrl = `${base}/api/webhooks/telephony?provider=${telephony.name}&session_id=${encodeURIComponent(session.id)}`;
    const dtmfAckUrl = `${base}/api/webhooks/telephony?provider=${telephony.name}&session_id=${encodeURIComponent(session.id)}&dtmf=1`;
    result = await telephony.placeVoiceCall({
      toE164: recipient.phone_e164,
      announcementText: VOICE_ANNOUNCEMENT_TEXT,
      sessionId: session.id,
      outboxId: job.id,
      dtmfAckUrl,
      statusCallbackUrl,
    });
  } else {
    const emailPayload = buildEmergencyEmailPayload(ctx, appUrl, job.outbox_kind);
    result = await sendResendEmail({
      toEmail: recipient.email,
      subject: emailPayload.subject,
      text: emailPayload.text,
      html: emailPayload.html,
      sessionId: session.id,
      outboxId: job.id,
    });
  }

  await admin.from('notification_attempts').insert({
    outbox_id: job.id,
    session_id: session.id,
    channel: job.channel,
    attempt_number: attemptNumber,
    provider: result.provider,
    provider_message_id: result.providerMessageId,
    delivery_status: result.deliveryStatus,
    provider_raw_status: result.providerRawStatus,
    http_status: result.httpStatus,
    error_code: result.errorCode,
    error_message: result.errorMessage,
  });

  // Determine next outbox_state & retry timing
  let nextState = 'completed';
  let nextAttemptAt = new Date().toISOString();

  if (job.channel === 'voice') {
    // Voice retries every 2.5 minutes until acknowledged (up to 10 attempts),
    // unless provider is completely unconfigured (non-transient).
    if (result.errorCode === 'PROVIDER_NOT_CONFIGURED') {
      nextState = 'exhausted';
    } else if (attemptNumber < job.max_attempts) {
      nextState = 'pending';
      nextAttemptAt = new Date(Date.now() + VOICE_RETRY_DELAY_SEC * 1000).toISOString();
    } else {
      nextState = 'exhausted';
    }
  } else if (result.deliveryStatus === 'failed') {
    if (result.isTransientFailure && attemptNumber < job.max_attempts) {
      const delaySec =
        SMS_EMAIL_RETRY_DELAYS_SEC[Math.min(attemptNumber - 1, SMS_EMAIL_RETRY_DELAYS_SEC.length - 1)];
      nextState = 'pending';
      nextAttemptAt = new Date(Date.now() + delaySec * 1000).toISOString();
    } else {
      nextState = 'exhausted';
    }
  }

  await admin
    .from('notification_outbox')
    .update({
      outbox_state: nextState,
      delivery_status: result.deliveryStatus,
      attempt_count: attemptNumber,
      next_attempt_at: nextAttemptAt,
      last_provider: result.provider,
      last_provider_message_id: result.providerMessageId,
      last_error: result.errorMessage,
      locked_at: null,
      locked_by: null,
    })
    .eq('id', job.id);

  await admin.from('audit_logs').insert({
    event_type: `notification.${job.channel}_${result.deliveryStatus}`,
    actor_type: 'server_worker',
    actor_id: result.provider,
    session_id: session.id,
    outcome: result.deliveryStatus === 'failed' ? 'error' : 'success',
    details: {
      outboxId: job.id,
      attemptNumber,
      providerMessageId: result.providerMessageId,
      errorCode: result.errorCode,
      errorMessage: result.errorMessage,
    },
  });

  return {
    outboxId: job.id,
    sessionId: session.id,
    channel: job.channel,
    deliveryStatus: result.deliveryStatus,
    provider: result.provider,
    errorCode: result.errorCode,
    errorMessage: result.errorMessage,
  };
}

/**
 * Dispatches all due outbox jobs for a specific session (or all due sessions) in parallel
 * across voice, SMS, and email so no failure in one blocks another.
 */
export async function processDueOutboxJobs(options?: {
  sessionId?: string;
  immediate?: boolean;
  appOrigin?: string;
  limit?: number;
}): Promise<DispatchExecutionSummary[]> {
  const admin = getSupabaseAdmin();
  const appUrl = getAppUrl(options?.appOrigin);
  const nowIso = new Date().toISOString();
  const lockId = `worker-${crypto.randomUUID().slice(0, 8)}`;

  let query = admin
    .from('notification_outbox')
    .select(
      'id, session_id, recipient_id, channel, outbox_kind, outbox_state, delivery_status, attempt_count, max_attempts'
    )
    .eq('outbox_state', 'pending')
    .order('next_attempt_at', { ascending: true })
    .limit(options?.limit ?? 15);

  if (options?.sessionId) {
    query = query.eq('session_id', options.sessionId);
  }

  // Skip Vercel-vs-Postgres clock comparison on immediate initial dispatch so sub-second clock skew
  // never skips freshly queued rows; cron retries still honor next_attempt_at.
  if (!options?.immediate) {
    query = query.lte('next_attempt_at', nowIso);
  }

  const { data: candidates, error: fetchError } = await query;
  if (fetchError || !candidates || candidates.length === 0) {
    return [];
  }

  // Atomically claim each job so concurrent workers never double-send the same attempt
  const claimedJobs: OutboxRow[] = [];
  for (const row of candidates as OutboxRow[]) {
    const { data: claimed } = await admin
      .from('notification_outbox')
      .update({
        outbox_state: 'processing',
        locked_at: nowIso,
        locked_by: lockId,
      })
      .eq('id', row.id)
      .eq('outbox_state', 'pending')
      .select(
        'id, session_id, recipient_id, channel, outbox_kind, outbox_state, delivery_status, attempt_count, max_attempts'
      )
      .maybeSingle();

    if (claimed) {
      claimedJobs.push(claimed as OutboxRow);
    }
  }

  if (claimedJobs.length === 0) {
    return [];
  }

  const sessionIds = [...new Set(claimedJobs.map((j) => j.session_id))];
  const recipientIds = [...new Set(claimedJobs.map((j) => j.recipient_id))];

  const [sessionsRes, recipientsRes] = await Promise.all([
    admin
      .from('emergency_sessions')
      .select(
        'id, status, is_test_mode, server_received_at, location_status, latitude, longitude, accuracy_meters, location_captured_at'
      )
      .in('id', sessionIds),
    admin
      .from('trusted_recipients')
      .select('id, phone_e164, email, is_test_recipient')
      .in('id', recipientIds),
  ]);

  const sessionMap = new Map<string, SessionRow>(
    ((sessionsRes.data ?? []) as SessionRow[]).map((s) => [s.id, s])
  );
  const recipientMap = new Map<string, RecipientRow>(
    ((recipientsRes.data ?? []) as RecipientRow[]).map((r) => [r.id, r])
  );

  // Transition any notifications_queued sessions to dispatching before running channels
  for (const s of sessionMap.values()) {
    if (s.status === 'notifications_queued') {
      await admin
        .from('emergency_sessions')
        .update({ status: 'dispatching' })
        .eq('id', s.id)
        .eq('status', 'notifications_queued');
      await admin.from('session_state_transitions').insert({
        session_id: s.id,
        from_state: 'notifications_queued',
        to_state: 'dispatching',
        actor_type: 'server_worker',
        actor_id: lockId,
        reason: 'Parallel channel dispatch started',
      });
      s.status = 'dispatching';
    }
  }

  const settled = await Promise.allSettled(
    claimedJobs.map(async (job) => {
      const session = sessionMap.get(job.session_id);
      const recipient = recipientMap.get(job.recipient_id);
      if (!session || !recipient) {
        await admin
          .from('notification_outbox')
          .update({ outbox_state: 'exhausted', locked_at: null, locked_by: null })
          .eq('id', job.id);
        return null;
      }

      // Skip if already acknowledged or cancelled (except safe_followup)
      if (
        job.outbox_kind !== 'safe_followup' &&
        ['acknowledged', 'resolved', 'closed', 'cancelled_false_alarm'].includes(session.status)
      ) {
        await admin
          .from('notification_outbox')
          .update({ outbox_state: 'stopped_acknowledged', locked_at: null, locked_by: null })
          .eq('id', job.id);
        return null;
      }

      const sessionJobs = claimedJobs.filter((j) => j.session_id === session.id);
      const channelStatuses = {
        voice: sessionJobs.find((j) => j.channel === 'voice')?.delivery_status ?? 'queued',
        sms: sessionJobs.find((j) => j.channel === 'sms')?.delivery_status ?? 'queued',
        email: sessionJobs.find((j) => j.channel === 'email')?.delivery_status ?? 'queued',
      };

      return processSingleOutboxJob(job, session, recipient, channelStatuses, appUrl);
    })
  );

  // Transition dispatching -> active after initial parallel dispatch attempt
  for (const s of sessionMap.values()) {
    if (s.status === 'dispatching') {
      const { data: updated } = await admin
        .from('emergency_sessions')
        .update({ status: 'active' })
        .eq('id', s.id)
        .eq('status', 'dispatching')
        .select('id')
        .maybeSingle();

      if (updated) {
        await admin.from('session_state_transitions').insert({
          session_id: s.id,
          from_state: 'dispatching',
          to_state: 'active',
          actor_type: 'server_worker',
          actor_id: lockId,
          reason: 'Initial notification channels processed',
        });
      }
    }
  }

  const summaries: DispatchExecutionSummary[] = [];
  for (const item of settled) {
    if (item.status === 'fulfilled' && item.value) {
      summaries.push(item.value);
    }
  }
  // Fallback to outbox query if deliveries weren't returned directly
  return summaries;
}
