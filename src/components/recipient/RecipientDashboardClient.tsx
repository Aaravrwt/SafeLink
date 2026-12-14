'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

export interface PairedDeviceSummary {
  id: string;
  device_name: string;
  is_active: boolean;
  paired_at: string;
  last_seen_at: string;
  revoked_at: string | null;
}

export interface RecipientSummary {
  id: string;
  name: string;
  phone_e164: string;
  email: string;
  is_test_recipient: boolean;
}

export interface OutboxSummary {
  id: string;
  session_id: string;
  channel: 'voice' | 'sms' | 'email';
  outbox_kind: string;
  outbox_state: string;
  delivery_status: string;
  attempt_count: number;
  last_error: string | null;
}

export interface SessionSummary {
  id: string;
  status: string;
  trigger_type: string;
  is_test_mode: boolean;
  is_silent_mode: boolean;
  location_status: string;
  audio_status: string;
  server_received_at: string;
  dispatch_at: string;
  cancelled_at: string | null;
  acknowledged_at: string | null;
  safe_reported_at: string | null;
  outbox?: OutboxSummary[];
}

export interface AuditSummary {
  id: number;
  event_type: string;
  actor_type: string;
  outcome: string;
  created_at: string;
}

interface Props {
  recipientDisplayName: string;
  recipientEmail: string | null;
  devices: PairedDeviceSummary[];
  productionRecipient: RecipientSummary | null;
  testRecipient: RecipientSummary | null;
  sessions: SessionSummary[];
  auditLogs: AuditSummary[];
}

export function RecipientDashboardClient({
  recipientDisplayName,
  recipientEmail,
  devices,
  productionRecipient,
  testRecipient,
  sessions,
  auditLogs,
}: Props) {
  const router = useRouter();
  const [pairingLabel, setPairingLabel] = useState("Saesha's iPhone");
  const [pairingResult, setPairingResult] = useState<{
    code: string;
    pairingUrl: string;
    expiresAt: string;
  } | null>(null);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [creatingCode, setCreatingCode] = useState(false);

  const [testName, setTestName] = useState(testRecipient?.name ?? 'SafeLink Test Recipient');
  const [testPhone, setTestPhone] = useState(testRecipient?.phone_e164 ?? '');
  const [testEmail, setTestEmail] = useState(testRecipient?.email ?? '');
  const [testMessage, setTestMessage] = useState<string | null>(null);
  const [savingTest, setSavingTest] = useState(false);

  async function handleGeneratePairingCode(e: React.FormEvent) {
    e.preventDefault();
    setCreatingCode(true);
    setPairingError(null);

    try {
      const res = await fetch('/api/pairing/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_label: pairingLabel.trim() || "Saesha's iPhone" }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setPairingError(data.message ?? 'Could not create pairing code.');
      } else {
        setPairingResult({
          code: data.code,
          pairingUrl: data.pairingUrl,
          expiresAt: data.expiresAt,
        });
      }
    } catch {
      setPairingError('Network error while creating pairing code.');
    } finally {
      setCreatingCode(false);
    }
  }

  async function handleRevokeDevice(deviceId: string) {
    await fetch(`/api/devices/${deviceId}/revoke`, { method: 'POST' });
    router.refresh();
  }

  async function handleSaveTestRecipient(e: React.FormEvent) {
    e.preventDefault();
    setSavingTest(true);
    setTestMessage(null);

    try {
      const res = await fetch('/api/recipient/test-recipient', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: testName.trim(),
          phone_e164: testPhone.trim(),
          email: testEmail.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setTestMessage('Validation failed. Use E.164 phone format (e.g. +9198XXXXXXXX).');
      } else {
        setTestMessage('Isolated Test Mode recipient saved.');
        router.refresh();
      }
    } catch {
      setTestMessage('Network error saving test recipient.');
    } finally {
      setSavingTest(false);
    }
  }

  async function handleLogout() {
    await fetch('/api/auth/recipient/logout', { method: 'POST' });
    router.push('/recipient/login');
    router.refresh();
  }

  async function handleAcknowledge(sessionId: string) {
    await fetch(`/api/sessions/${sessionId}/acknowledge`, { method: 'POST' });
    router.refresh();
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6 px-4 py-8">
      <header className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-zinc-800 bg-zinc-900 p-5">
        <div>
          <p className="text-xs font-semibold uppercase tracking-widest text-emerald-400">
            SafeLink Recipient Dashboard
          </p>
          <h1 className="mt-1 text-2xl font-bold text-white">
            Welcome, {recipientDisplayName}
          </h1>
          <p className="text-xs text-zinc-400">{recipientEmail ?? 'Authenticated recipient'}</p>
        </div>
        <button
          type="button"
          onClick={handleLogout}
          className="rounded-xl border border-zinc-700 bg-zinc-950 px-4 py-2 text-sm font-medium text-zinc-200 hover:bg-zinc-800"
        >
          Sign Out
        </button>
      </header>

      <div className="grid gap-6 md:grid-cols-2">
        {/* Device Pairing Generator */}
        <section className="rounded-2xl border border-zinc-800 bg-zinc-900 p-5">
          <h2 className="text-lg font-semibold text-white">Pair Sender Device</h2>
          <p className="mt-1 text-sm text-zinc-400">
            Generate a single-use, 10-minute code for Saesha&apos;s iPhone Safari / Home Screen PWA.
          </p>

          <form onSubmit={handleGeneratePairingCode} className="mt-4 flex gap-2">
            <input
              type="text"
              value={pairingLabel}
              onChange={(e) => setPairingLabel(e.target.value)}
              placeholder="Saesha's iPhone"
              className="flex-1 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={creatingCode}
              className="rounded-xl bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-60"
            >
              {creatingCode ? 'Generating...' : 'New Code'}
            </button>
          </form>

          {pairingError && (
            <p className="mt-3 text-sm text-red-400">{pairingError}</p>
          )}

          {pairingResult && (
            <div className="mt-4 rounded-xl border border-emerald-800/60 bg-emerald-950/30 p-4">
              <p className="text-xs uppercase tracking-wider text-emerald-300">
                One-time pairing code
              </p>
              <p className="mt-1 font-mono text-2xl font-bold tracking-widest text-white">
                {pairingResult.code}
              </p>
              <p className="mt-2 break-all text-xs text-zinc-400">
                Direct link: <span className="text-zinc-200">{pairingResult.pairingUrl}</span>
              </p>
              <p className="mt-1 text-xs text-zinc-500">
                Expires at {new Date(pairingResult.expiresAt).toLocaleTimeString()}
              </p>
            </div>
          )}

          <div className="mt-5 space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
              Paired Devices ({devices.length})
            </h3>
            {devices.length === 0 ? (
              <p className="text-sm text-zinc-500">No devices paired yet.</p>
            ) : (
              devices.map((dev) => (
                <div
                  key={dev.id}
                  className="flex items-center justify-between rounded-xl border border-zinc-800 bg-zinc-950 px-3 py-2.5 text-sm"
                >
                  <div>
                    <p className="font-medium text-white">{dev.device_name}</p>
                    <p className="text-xs text-zinc-500">
                      {dev.revoked_at
                        ? `Revoked ${new Date(dev.revoked_at).toLocaleString()}`
                        : `Active · Last seen ${new Date(dev.last_seen_at).toLocaleString()}`}
                    </p>
                  </div>
                  {!dev.revoked_at && dev.is_active && (
                    <button
                      type="button"
                      onClick={() => handleRevokeDevice(dev.id)}
                      className="rounded-lg border border-red-800/70 px-2.5 py-1 text-xs font-medium text-red-300 hover:bg-red-950"
                    >
                      Revoke
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        </section>

        {/* Recipient Configuration & Test Mode */}
        <section className="rounded-2xl border border-zinc-800 bg-zinc-900 p-5">
          <h2 className="text-lg font-semibold text-white">Emergency &amp; Test Recipients</h2>

          <div className="mt-3 rounded-xl border border-zinc-800 bg-zinc-950 p-3.5 text-sm">
            <p className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
              Production Recipient (Seeded from Server Env)
            </p>
            {productionRecipient ? (
              <div className="mt-1.5 space-y-0.5 text-zinc-200">
                <p className="font-medium">{productionRecipient.name}</p>
                <p className="font-mono text-xs text-zinc-400">{productionRecipient.phone_e164}</p>
                <p className="text-xs text-zinc-400">{productionRecipient.email}</p>
              </div>
            ) : (
              <p className="mt-1.5 text-xs text-amber-400">
                Not seeded yet. Run <code className="font-mono">npm run seed</code>.
              </p>
            )}
          </div>

          <form onSubmit={handleSaveTestRecipient} className="mt-4 space-y-3">
            <p className="text-xs font-semibold uppercase tracking-wider text-amber-400">
              Isolated Test Mode Recipient
            </p>
            <input
              type="text"
              required
              placeholder="Test Recipient Name"
              value={testName}
              onChange={(e) => setTestName(e.target.value)}
              className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white focus:border-amber-500 focus:outline-none"
            />
            <input
              type="tel"
              required
              placeholder="+9198XXXXXXXX"
              value={testPhone}
              onChange={(e) => setTestPhone(e.target.value)}
              className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-sm text-white focus:border-amber-500 focus:outline-none"
            />
            <input
              type="email"
              required
              placeholder="test@example.com"
              value={testEmail}
              onChange={(e) => setTestEmail(e.target.value)}
              className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white focus:border-amber-500 focus:outline-none"
            />
            {testMessage && <p className="text-xs text-zinc-300">{testMessage}</p>}
            <button
              type="submit"
              disabled={savingTest}
              className="w-full rounded-xl border border-amber-700/60 bg-amber-950/50 px-4 py-2 text-sm font-semibold text-amber-200 hover:bg-amber-900/40 disabled:opacity-60"
            >
              {savingTest ? 'Saving...' : 'Save Test Mode Recipient'}
            </button>
          </form>
        </section>
      </div>

      {/* Recent Emergency Sessions */}
      <section className="rounded-2xl border border-zinc-800 bg-zinc-900 p-5">
        <h2 className="text-lg font-semibold text-white">Recent Emergency Sessions</h2>
        {sessions.length === 0 ? (
          <p className="mt-2 text-sm text-zinc-500">No emergency sessions recorded yet.</p>
        ) : (
          <div className="mt-3 space-y-3">
            {sessions.map((s) => {
              const canAcknowledge = [
                'pending_cancel_window',
                'notifications_queued',
                'dispatching',
                'active',
              ].includes(s.status);

              return (
                <div
                  key={s.id}
                  className="rounded-xl border border-zinc-800 bg-zinc-950 p-4 text-sm"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs text-zinc-400">{s.id}</span>
                        {s.is_test_mode && (
                          <span className="rounded bg-amber-500/20 px-2 py-0.5 text-xs font-semibold text-amber-300">
                            TEST MODE
                          </span>
                        )}
                        {s.is_silent_mode && (
                          <span className="rounded bg-zinc-800 px-2 py-0.5 text-xs text-zinc-300">
                            SILENT
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-xs text-zinc-500">
                        Received: {new Date(s.server_received_at).toLocaleString()} · Location:{' '}
                        {s.location_status} · Audio: {s.audio_status}
                        {s.acknowledged_at
                          ? ` · Acknowledged: ${new Date(s.acknowledged_at).toLocaleString()}`
                          : ''}
                        {s.safe_reported_at
                          ? ` · Safe reported: ${new Date(s.safe_reported_at).toLocaleString()}`
                          : ''}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      {canAcknowledge && (
                        <button
                          type="button"
                          onClick={() => handleAcknowledge(s.id)}
                          className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold uppercase tracking-wide text-white hover:bg-emerald-500"
                        >
                          I HAVE RECEIVED THIS SOS
                        </button>
                      )}
                      <span className="rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 font-mono text-xs text-white">
                        {s.status}
                      </span>
                    </div>
                  </div>

                  {s.outbox && s.outbox.length > 0 && (
                    <div className="mt-3 grid gap-2 sm:grid-cols-3">
                      {s.outbox.map((item) => (
                        <div
                          key={item.id}
                          className="rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 py-2 text-xs"
                        >
                          <div className="flex items-center justify-between">
                            <span className="font-semibold uppercase text-zinc-200">
                              {item.channel}
                              {item.outbox_kind !== 'initial' ? ` (${item.outbox_kind})` : ''}
                            </span>
                            <span className="font-mono text-zinc-300">{item.delivery_status}</span>
                          </div>
                          <p className="mt-1 text-[11px] text-zinc-500">
                            state: {item.outbox_state} · attempts: {item.attempt_count}
                          </p>
                          {item.last_error && (
                            <p className="mt-1 text-[11px] text-amber-300">{item.last_error}</p>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Audit Log */}
      <section className="rounded-2xl border border-zinc-800 bg-zinc-900 p-5">
        <h2 className="text-lg font-semibold text-white">Security Audit Log</h2>
        <div className="mt-3 max-h-72 overflow-y-auto space-y-1.5">
          {auditLogs.map((log) => (
            <div
              key={log.id}
              className="flex items-center justify-between rounded-lg border border-zinc-800/80 bg-zinc-950 px-3 py-2 text-xs"
            >
              <span className="font-mono text-zinc-200">{log.event_type}</span>
              <span className="text-zinc-400">
                {log.actor_type} · {log.outcome} · {new Date(log.created_at).toLocaleString()}
              </span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
