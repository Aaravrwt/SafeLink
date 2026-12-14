import { Suspense } from 'react';
import { redirect } from 'next/navigation';
import {
  RecipientDashboardClient,
  type AuditSummary,
  type OutboxSummary,
  type PairedDeviceSummary,
  type RecipientSummary,
  type SessionSummary,
} from '@/components/recipient/RecipientDashboardClient';
import { getAuthenticatedRecipient } from '@/lib/auth/recipient';
import { getSupabaseAdmin } from '@/lib/supabase/server';

async function RecipientDashboardLoader() {
  const recipient = await getAuthenticatedRecipient();
  if (!recipient) {
    redirect('/recipient/login');
  }

  const admin = getSupabaseAdmin();

  const [devicesRes, recipientsRes, sessionsRes, auditRes] = await Promise.all([
    admin
      .from('sender_devices')
      .select('id, device_name, is_active, paired_at, last_seen_at, revoked_at')
      .order('paired_at', { ascending: false })
      .limit(20),
    admin
      .from('trusted_recipients')
      .select('id, name, phone_e164, email, is_test_recipient')
      .eq('is_active', true),
    admin
      .from('emergency_sessions')
      .select(
        'id, status, trigger_type, is_test_mode, is_silent_mode, location_status, audio_status, server_received_at, dispatch_at, cancelled_at, acknowledged_at, safe_reported_at'
      )
      .order('server_received_at', { ascending: false })
      .limit(20),
    admin
      .from('audit_logs')
      .select('id, event_type, actor_type, outcome, created_at')
      .order('created_at', { ascending: false })
      .limit(30),
  ]);

  const recipients = (recipientsRes.data ?? []) as RecipientSummary[];
  const productionRecipient = recipients.find((r) => !r.is_test_recipient) ?? null;
  const testRecipient = recipients.find((r) => r.is_test_recipient) ?? null;

  const rawSessions = (sessionsRes.data ?? []) as SessionSummary[];
  const sessionIds = rawSessions.map((s) => s.id);
  let outboxRows: OutboxSummary[] = [];
  if (sessionIds.length > 0) {
    const outboxRes = await admin
      .from('notification_outbox')
      .select('id, session_id, channel, outbox_kind, outbox_state, delivery_status, attempt_count, last_error')
      .in('session_id', sessionIds);
    outboxRows = (outboxRes.data ?? []) as OutboxSummary[];
  }

  const sessions = rawSessions.map((s) => ({
    ...s,
    outbox: outboxRows.filter((o) => o.session_id === s.id),
  }));

  return (
    <RecipientDashboardClient
      recipientDisplayName={recipient.displayName}
      recipientEmail={recipient.email}
      devices={(devicesRes.data ?? []) as PairedDeviceSummary[]}
      productionRecipient={productionRecipient}
      testRecipient={testRecipient}
      sessions={sessions}
      auditLogs={(auditRes.data ?? []) as AuditSummary[]}
    />
  );
}

export default function RecipientPage() {
  return (
    <main className="min-h-dvh bg-zinc-950">
      <Suspense
        fallback={
          <div className="mx-auto max-w-5xl px-4 py-12 text-sm text-zinc-400">
            Loading recipient dashboard...
          </div>
        }
      >
        <RecipientDashboardLoader />
      </Suspense>
    </main>
  );
}
