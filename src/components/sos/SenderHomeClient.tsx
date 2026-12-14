'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  loadDeviceConfig,
  loadLatestLocation,
  saveDeviceConfig,
  saveLatestLocation,
  saveLocalSosEvent,
  type CachedDeviceConfig,
  type CachedLocationReading,
} from '@/lib/client/indexeddb';

type ScreenPhase =
  | 'loading'
  | 'unpaired'
  | 'ready'
  | 'countdown'
  | 'confirming'
  | 'sent_confirmed'
  | 'not_yet_sent'
  | 'cancelled'
  | 'safe_confirmed';

interface DeliveryChannelResult {
  channel: string;
  deliveryStatus: string;
  provider: string;
  errorCode: string | null;
  errorMessage?: string | null;
}

interface ActiveSosState {
  eventId: string;
  idempotencyKey: string;
  triggerType: 'hold_button' | 'manual_button' | 'silent_sos' | 'test_sos';
  isTestMode: boolean;
  isSilentMode: boolean;
  location: CachedLocationReading | null;
  clientCreatedAt: string;
  serverConfirmedPersistence: boolean;
  serverClockOffsetMs: number;
  dispatchAtMs: number;
  secondsRemaining: number;
  serverStatus: string | null;
  errorDetail: string | null;
  deliveries: DeliveryChannelResult[];
}

const HOLD_DURATION_MS = 1000;
const CANCEL_WINDOW_SECONDS = 7;

export function SenderHomeClient() {
  const [phase, setPhase] = useState<ScreenPhase>('loading');
  const [deviceConfig, setDeviceConfig] = useState<CachedDeviceConfig | null>(null);
  const [isOffline, setIsOffline] = useState(false);

  const [isTestMode, setIsTestMode] = useState(false);
  const [isSilentMode, setIsSilentMode] = useState(false);
  const [instantDispatch, setInstantDispatch] = useState(true);
  const [editingLabel, setEditingLabel] = useState(false);
  const [labelDraft, setLabelDraft] = useState('');

  const [holdProgress, setHoldProgress] = useState(0);
  const [isHolding, setIsHolding] = useState(false);
  const [activeSos, setActiveSos] = useState<ActiveSosState | null>(null);
  const [latestLocation, setLatestLocation] = useState<CachedLocationReading | null>(null);

  const holdTimerRef = useRef<number | null>(null);
  const holdStartRef = useRef<number>(0);
  const activeSosRef = useRef<ActiveSosState | null>(null);

  useEffect(() => {
    activeSosRef.current = activeSos;
  }, [activeSos]);

  const fetchDeviceStatusSnapshot = useCallback(async () => {
    const cached = await loadDeviceConfig();
    try {
      const res = await fetch('/api/device/status', { cache: 'no-store' });
      if (!res.ok) {
        return { offline: false, cached, pairedData: null as CachedDeviceConfig | null };
      }
      const data = await res.json();
      if (!data.paired) {
        return { offline: false, cached: null, pairedData: null as CachedDeviceConfig | null };
      }
      const nextConfig: CachedDeviceConfig = {
        deviceId: data.device.id,
        deviceName: data.device.deviceName,
        silentSosLabel: data.device.silentSosLabel,
        fallbackRecipientPhone: data.fallbackRecipientPhone ?? cached?.fallbackRecipientPhone ?? null,
        hasTestRecipient: Boolean(data.hasTestRecipient),
        updatedAt: new Date().toISOString(),
      };
      await saveDeviceConfig(nextConfig);
      return { offline: false, cached, pairedData: nextConfig };
    } catch {
      return { offline: true, cached, pairedData: null as CachedDeviceConfig | null };
    }
  }, []);

  useEffect(() => {
    let active = true;
    void fetchDeviceStatusSnapshot().then((result) => {
      if (!active) return;
      setIsOffline(result.offline);
      const resolved = result.pairedData ?? result.cached;
      if (resolved) {
        setDeviceConfig(resolved);
        setLabelDraft(resolved.silentSosLabel);
        setPhase('ready');
      } else {
        setDeviceConfig(null);
        setPhase('unpaired');
      }
    });

    void loadLatestLocation().then((loc) => {
      if (active && loc) setLatestLocation(loc);
    });

    const onOnline = () => {
      setIsOffline(false);
      void fetchDeviceStatusSnapshot().then((result) => {
        if (!active) return;
        const resolved = result.pairedData ?? result.cached;
        if (resolved) {
          setDeviceConfig(resolved);
          setLabelDraft(resolved.silentSosLabel);
          setPhase('ready');
        }
      });
    };
    const onOffline = () => setIsOffline(true);

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      active = false;
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [fetchDeviceStatusSnapshot]);

  // Opportunistic non-blocking GPS cache refresh (never required for SOS or cancel)
  const refreshCachedGpsNonBlocking = useCallback(() => {
    if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
      return;
    }
    try {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const reading: CachedLocationReading = {
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy_meters: Number.isFinite(pos.coords.accuracy) ? pos.coords.accuracy : null,
            captured_at: new Date(pos.timestamp || Date.now()).toISOString(),
          };
          setLatestLocation(reading);
          void saveLatestLocation(reading);
        },
        () => {
          // Missing permission or timeout must never block SOS
        },
        { enableHighAccuracy: true, timeout: 4000, maximumAge: 60000 }
      );
    } catch {
      // Ignore geolocation errors
    }
  }, []);

  useEffect(() => {
    if (phase === 'ready') {
      refreshCachedGpsNonBlocking();
    }
  }, [phase, refreshCachedGpsNonBlocking]);

  const pollServerConfirmation = useCallback(async (sos: ActiveSosState) => {
    setPhase('confirming');
    let lastError: string | null = null;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      try {
        const res = await fetch(`/api/sos/${sos.eventId}`, { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();
          if (data.dispatchError) {
            lastError = `Server dispatch error: ${data.dispatchError}`;
          }
          if (data.alertConfirmedSent) {
            await saveLocalSosEvent({
              event_id: sos.eventId,
              idempotency_key: sos.idempotencyKey,
              local_state: 'alert_sent_confirmed',
              server_status: data.session?.status ?? 'notifications_queued',
              trigger_type: sos.triggerType,
              is_test_mode: sos.isTestMode,
              is_silent_mode: sos.isSilentMode,
              location: sos.location,
              client_created_at: sos.clientCreatedAt,
              server_received_at: data.session?.server_received_at ?? null,
              dispatch_at: data.session?.dispatch_at ?? null,
              updated_at: new Date().toISOString(),
            });
            setActiveSos((prev) =>
              prev ? { ...prev, serverStatus: data.session?.status ?? 'notifications_queued' } : prev
            );
            setPhase('sent_confirmed');
            return;
          }
          if (data.session?.status === 'cancelled_false_alarm') {
            setPhase('cancelled');
            return;
          }
        }
      } catch {
        // Retry briefly before falling back to NOT YET SENT
      }
      await new Promise((r) => setTimeout(r, 800));
    }

    await saveLocalSosEvent({
      event_id: sos.eventId,
      idempotency_key: sos.idempotencyKey,
      local_state: 'not_yet_sent',
      server_status: sos.serverStatus,
      trigger_type: sos.triggerType,
      is_test_mode: sos.isTestMode,
      is_silent_mode: sos.isSilentMode,
      location: sos.location,
      client_created_at: sos.clientCreatedAt,
      server_received_at: null,
      dispatch_at: new Date(sos.dispatchAtMs).toISOString(),
      updated_at: new Date().toISOString(),
    });
    if (lastError) {
      setActiveSos((prev) => (prev ? { ...prev, errorDetail: lastError } : prev));
    }
    setPhase('not_yet_sent');
  }, []);

  // Countdown tick while in 7-second cancel window
  useEffect(() => {
    if (phase !== 'countdown') {
      return;
    }

    const interval = window.setInterval(() => {
      const current = activeSosRef.current;
      if (!current) return;

      const estimatedServerNowMs = Date.now() + current.serverClockOffsetMs;
      const remainingMs = current.dispatchAtMs - estimatedServerNowMs;
      const nextSeconds = Math.max(0, Math.ceil(remainingMs / 1000));

      if (remainingMs <= 0) {
        window.clearInterval(interval);
        if (!current.serverConfirmedPersistence) {
          setPhase('not_yet_sent');
        } else {
          void pollServerConfirmation(current);
        }
        return;
      }

      if (nextSeconds !== current.secondsRemaining) {
        setActiveSos((prev) => (prev ? { ...prev, secondsRemaining: nextSeconds } : prev));
      }
    }, 150);

    return () => window.clearInterval(interval);
  }, [phase, pollServerConfirmation]);

  const submitSosToServer = useCallback(
    async (sos: ActiveSosState): Promise<boolean> => {
      try {
        const res = await fetch('/api/sos', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            event_id: sos.eventId,
            idempotency_key: sos.idempotencyKey,
            trigger_type: sos.triggerType,
            is_test_mode: sos.isTestMode,
            is_silent_mode: sos.isSilentMode,
            instant_dispatch: instantDispatch,
            client_created_at: sos.clientCreatedAt,
            location: sos.location
              ? {
                  latitude: sos.location.latitude,
                  longitude: sos.location.longitude,
                  accuracy_meters: sos.location.accuracy_meters,
                  captured_at: sos.location.captured_at,
                  sequence_number: 0,
                }
              : null,
          }),
        });

        const data = await res.json();
        if (!res.ok || !data.ok) {
          setActiveSos((prev) =>
            prev
              ? {
                  ...prev,
                  serverConfirmedPersistence: false,
                  errorDetail: data.message ?? data.error ?? 'Server rejected request.',
                }
              : prev
          );
          return false;
        }

        const serverReceivedMs = Date.parse(data.session.server_received_at);
        const serverDispatchMs = Date.parse(data.session.dispatch_at);
        const clockOffsetMs = Number.isFinite(serverReceivedMs)
          ? serverReceivedMs - Date.now()
          : 0;
        const confirmedImmediate = Boolean(data.alertConfirmedSent);
        await saveLocalSosEvent({
          event_id: sos.eventId,
          idempotency_key: sos.idempotencyKey,
          local_state: confirmedImmediate ? 'alert_sent_confirmed' : 'pending_cancel_window',
          server_status: data.session.status,
          trigger_type: sos.triggerType,
          is_test_mode: sos.isTestMode,
          is_silent_mode: sos.isSilentMode,
          location: sos.location,
          client_created_at: sos.clientCreatedAt,
          server_received_at: data.session.server_received_at,
          dispatch_at: data.session.dispatch_at,
          updated_at: new Date().toISOString(),
        });

        setActiveSos((prev) =>
          prev
            ? {
                ...prev,
                serverConfirmedPersistence: true,
                serverStatus: data.session.status,
                serverClockOffsetMs: clockOffsetMs,
                dispatchAtMs: Number.isFinite(serverDispatchMs)
                  ? serverDispatchMs
                  : prev.dispatchAtMs,
                errorDetail: data.dispatchError ?? null,
                deliveries: Array.isArray(data.deliveries) ? data.deliveries : prev.deliveries,
              }
            : prev
        );
        if (confirmedImmediate) {
          setPhase('sent_confirmed');
        }
        return true;
      } catch {
        setActiveSos((prev) =>
          prev
            ? {
                ...prev,
                serverConfirmedPersistence: false,
                errorDetail: 'Network unavailable while contacting SafeLink server.',
              }
            : prev
        );
        return false;
      }
    },
    [instantDispatch]
  );

  const triggerSos = useCallback(async () => {
    const eventId = crypto.randomUUID();
    const idempotencyKey = `${eventId}:create`;
    const nowIso = new Date().toISOString();
    const triggerType: ActiveSosState['triggerType'] = isTestMode
      ? 'test_sos'
      : isSilentMode
        ? 'silent_sos'
        : 'hold_button';

    // Grab latest cached GPS reading immediately; do NOT wait for GPS
    const cachedLoc = latestLocation ?? (await loadLatestLocation());
    refreshCachedGpsNonBlocking();

    const initialSos: ActiveSosState = {
      eventId,
      idempotencyKey,
      triggerType,
      isTestMode,
      isSilentMode,
      location: cachedLoc,
      clientCreatedAt: nowIso,
      serverConfirmedPersistence: false,
      serverClockOffsetMs: 0,
      dispatchAtMs: Date.now() + CANCEL_WINDOW_SECONDS * 1000,
      secondsRemaining: CANCEL_WINDOW_SECONDS,
      serverStatus: 'created_local',
      errorDetail: null,
      deliveries: [],
    };

    setActiveSos(initialSos);
    setPhase(instantDispatch ? 'confirming' : 'countdown');

    // Silent SOS mode: no sound or vibration
    if (!isSilentMode && typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      try {
        navigator.vibrate([80, 40, 80]);
      } catch {
        // Ignore vibration errors
      }
    }

    await saveLocalSosEvent({
      event_id: eventId,
      idempotency_key: idempotencyKey,
      local_state: 'created_local',
      server_status: null,
      trigger_type: triggerType,
      is_test_mode: isTestMode,
      is_silent_mode: isSilentMode,
      location: cachedLoc,
      client_created_at: nowIso,
      server_received_at: null,
      dispatch_at: null,
      updated_at: nowIso,
    });

    const ok = await submitSosToServer(initialSos);
    if (instantDispatch && !ok) {
      setPhase('not_yet_sent');
    }
  }, [instantDispatch, isSilentMode, isTestMode, latestLocation, refreshCachedGpsNonBlocking, submitSosToServer]);

  function startHold() {
    if (isHolding) return;
    setIsHolding(true);
    holdStartRef.current = performance.now();

    const tick = () => {
      const elapsed = performance.now() - holdStartRef.current;
      const pct = Math.min(100, (elapsed / HOLD_DURATION_MS) * 100);
      setHoldProgress(pct);
      if (elapsed >= HOLD_DURATION_MS) {
        holdTimerRef.current = null;
        setIsHolding(false);
        setHoldProgress(0);
        void triggerSos();
        return;
      }
      holdTimerRef.current = window.requestAnimationFrame(tick);
    };

    holdTimerRef.current = window.requestAnimationFrame(tick);
  }

  function cancelHold() {
    if (holdTimerRef.current !== null) {
      window.cancelAnimationFrame(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    setIsHolding(false);
    setHoldProgress(0);
  }

  async function handleCancelSos() {
    if (!activeSos) return;
    try {
      const res = await fetch(`/api/sos/${activeSos.eventId}/cancel`, {
        method: 'POST',
      });
      const data = await res.json();

      if (res.ok && data.cancelled) {
        await saveLocalSosEvent({
          event_id: activeSos.eventId,
          idempotency_key: activeSos.idempotencyKey,
          local_state: 'cancelled_false_alarm',
          server_status: 'cancelled_false_alarm',
          trigger_type: activeSos.triggerType,
          is_test_mode: activeSos.isTestMode,
          is_silent_mode: activeSos.isSilentMode,
          location: activeSos.location,
          client_created_at: activeSos.clientCreatedAt,
          server_received_at: null,
          dispatch_at: null,
          updated_at: new Date().toISOString(),
        });
        setPhase('cancelled');
        return;
      }

      if (res.status === 409 && data.error === 'ALREADY_DISPATCHED') {
        await pollServerConfirmation(activeSos);
        return;
      }

      // If the server never even received the initial POST, local cancel succeeded safely
      if (!activeSos.serverConfirmedPersistence) {
        setPhase('cancelled');
        return;
      }

      setActiveSos((prev) =>
        prev ? { ...prev, errorDetail: data.message ?? 'Could not cancel alert.' } : prev
      );
    } catch {
      if (!activeSos.serverConfirmedPersistence) {
        setPhase('cancelled');
      } else {
        setActiveSos((prev) =>
          prev
            ? {
                ...prev,
                errorDetail: 'Offline during cancel attempt. Check connection or tap I\'m safe.',
              }
            : prev
        );
      }
    }
  }

  async function handleSendNow() {
    if (!activeSos) return;
    if (!activeSos.serverConfirmedPersistence) {
      const persisted = await submitSosToServer(activeSos);
      if (!persisted) {
        setPhase('not_yet_sent');
        return;
      }
    }

    try {
      const res = await fetch(`/api/sos/${activeSos.eventId}/send-now`, { method: 'POST' });
      if (res.ok) {
        const data = await res.json();
        if (data.alertConfirmedSent) {
          setActiveSos((prev) =>
            prev
              ? {
                  ...prev,
                  serverStatus: data.status ?? 'active',
                  deliveries: Array.isArray(data.deliveries) ? data.deliveries : prev.deliveries,
                }
              : prev
          );
          setPhase('sent_confirmed');
          return;
        }
      }
    } catch {
      setPhase('not_yet_sent');
      return;
    }

    await pollServerConfirmation(activeSos);
  }

  async function handleRetrySync() {
    if (!activeSos) return;
    const persisted = await submitSosToServer(activeSos);
    if (persisted) {
      await fetch(`/api/sos/${activeSos.eventId}/send-now`, { method: 'POST' }).catch(() => null);
      await pollServerConfirmation(activeSos);
    }
  }

  async function handleImSafe() {
    if (!activeSos) return;
    try {
      const res = await fetch(`/api/sos/${activeSos.eventId}/safe`, { method: 'POST' });
      if (res.ok) {
        setPhase('safe_confirmed');
      }
    } catch {
      setActiveSos((prev) =>
        prev ? { ...prev, errorDetail: 'Offline — could not send I\'m safe update.' } : prev
      );
    }
  }

  async function handleSaveSilentLabel(e: React.FormEvent) {
    e.preventDefault();
    if (!labelDraft.trim()) return;
    const res = await fetch('/api/device/preferences', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ silent_sos_label: labelDraft.trim() }),
    });
    if (res.ok) {
      const data = await res.json();
      setDeviceConfig((prev) => {
        if (!prev) return prev;
        const updated = { ...prev, silentSosLabel: data.silentSosLabel };
        void saveDeviceConfig(updated);
        return updated;
      });
      setEditingLabel(false);
    }
  }

  function buildPreparedSmsHref(): string | null {
    const phone = deviceConfig?.fallbackRecipientPhone;
    if (!phone || !activeSos) return null;
    const locPart = activeSos.location
      ? `Location: ${activeSos.location.latitude.toFixed(5)},${activeSos.location.longitude.toFixed(5)} (acc ${Math.round(activeSos.location.accuracy_meters ?? 0)}m)`
      : 'Location: unavailable';
    const body = `SafeLink SOS (${activeSos.eventId.slice(0, 8)}). ${locPart}. Please check SafeLink or call me.`;
    return `sms:${phone}?&body=${encodeURIComponent(body)}`;
  }

  // --------------------------------------------------------------------------
  // RENDER STATES
  // --------------------------------------------------------------------------

  if (phase === 'loading') {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-zinc-950 px-6">
        <p className="text-sm text-zinc-400">Checking SafeLink device status...</p>
      </main>
    );
  }

  if (phase === 'unpaired') {
    return (
      <main className="flex min-h-dvh flex-col justify-between bg-zinc-950 px-6 py-10">
        <div className="mx-auto mt-10 w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-6">
          <p className="text-xs font-semibold uppercase tracking-widest text-red-400">SafeLink</p>
          <h1 className="mt-2 text-2xl font-bold text-white">Device not paired</h1>
          <p className="mt-2 text-sm text-zinc-400">
            This private safety link requires one-time pairing from Aarav&apos;s recipient
            dashboard before SOS alerts can be sent.
          </p>
          <div className="mt-6 flex flex-col gap-3">
            <Link
              href="/pair"
              className="w-full rounded-xl bg-red-600 px-4 py-3.5 text-center text-base font-semibold text-white hover:bg-red-500"
            >
              Pair This Device
            </Link>
            <Link
              href="/recipient/login"
              className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-4 py-3 text-center text-sm font-medium text-zinc-300 hover:bg-zinc-800"
            >
              Recipient Sign In (Aarav)
            </Link>
          </div>
        </div>

      </main>
    );
  }

  // Full-screen 7-second countdown (large high-contrast one-thumb CANCEL at bottom)
  if (phase === 'countdown' && activeSos) {
    return (
      <main
        className={`flex min-h-dvh flex-col justify-between px-5 py-8 ${
          activeSos.isSilentMode ? 'bg-zinc-950' : 'bg-red-950'
        }`}
      >
        <div className="pt-4 text-center">
          {activeSos.isTestMode && (
            <div className="mx-auto mb-4 max-w-sm rounded-xl border border-amber-500 bg-amber-950 px-3 py-2 text-xs font-bold uppercase tracking-wider text-amber-200">
              Test Mode — Real recipient will NOT be paged
            </div>
          )}
          <p className="text-sm font-semibold uppercase tracking-widest text-zinc-300">
            {activeSos.isSilentMode ? 'Silent Sync Countdown' : 'Emergency Alert'}
          </p>
          <p className="mt-4 text-7xl font-black tabular-nums text-white" aria-live="polite">
            {activeSos.secondsRemaining}
          </p>
          <p className="mt-3 text-lg font-medium text-zinc-200">
            Sending emergency alert in {activeSos.secondsRemaining}{' '}
            {activeSos.secondsRemaining === 1 ? 'second' : 'seconds'}
          </p>
          <p className="mt-2 text-xs text-zinc-400">
            {activeSos.serverConfirmedPersistence
              ? 'Server timer active — dispatches even if connection drops.'
              : 'Contacting server...'}
          </p>
          {activeSos.errorDetail && (
            <p className="mt-2 text-xs text-amber-300">{activeSos.errorDetail}</p>
          )}
        </div>

        {/* One-thumb reachable bottom controls */}
        <div className="mx-auto flex w-full max-w-md flex-col gap-3 pb-4">
          <button
            type="button"
            onClick={handleCancelSos}
            className="min-h-24 w-full rounded-2xl bg-white px-6 py-5 text-2xl font-black uppercase tracking-wide text-zinc-950 shadow-xl active:scale-[0.98]"
          >
            CANCEL
          </button>
          <button
            type="button"
            onClick={handleSendNow}
            className="w-full rounded-xl border border-white/30 bg-black/30 px-4 py-3.5 text-sm font-semibold uppercase tracking-wider text-white active:scale-[0.99]"
          >
            SEND NOW
          </button>
        </div>
      </main>
    );
  }

  if (phase === 'confirming') {
    return (
      <main className="flex min-h-dvh flex-col items-center justify-center bg-zinc-950 px-6 text-center">
        <p className="text-lg font-semibold text-white">Confirming server dispatch...</p>
        <p className="mt-2 text-sm text-zinc-400">
          Waiting for server confirmation before reporting sent.
        </p>
      </main>
    );
  }

  if (phase === 'cancelled') {
    return (
      <main className="flex min-h-dvh flex-col justify-between bg-zinc-950 px-6 py-10">
        <div className="mx-auto mt-16 w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-6 text-center">
          <h1 className="text-2xl font-bold text-white">Alert cancelled</h1>
          <p className="mt-2 text-sm text-zinc-400">
            Cancelled within the 7-second window. No SMS, no email, and no call were sent.
          </p>
          <button
            type="button"
            onClick={() => {
              setActiveSos(null);
              setPhase('ready');
            }}
            className="mt-6 w-full rounded-xl bg-zinc-100 px-4 py-3.5 text-base font-semibold text-zinc-950"
          >
            Done
          </button>
        </div>
      </main>
    );
  }

  if (phase === 'sent_confirmed' && activeSos) {
    // Silent SOS mode: neutral configured label only, no red banner
    if (activeSos.isSilentMode) {
      return (
        <main className="flex min-h-dvh flex-col justify-between bg-zinc-950 px-6 py-10">
          <div className="mx-auto mt-16 w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-6 text-center">
            <p className="text-lg font-medium text-zinc-200">
              {deviceConfig?.silentSosLabel ?? 'Sync completed'}
            </p>
            <div className="mt-6 flex flex-col gap-3">
              <button
                type="button"
                onClick={handleImSafe}
                className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-4 py-3 text-sm font-medium text-zinc-300"
              >
                I&apos;m safe
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveSos(null);
                  setPhase('ready');
                }}
                className="w-full rounded-xl bg-zinc-800 px-4 py-3 text-sm text-zinc-300"
              >
                Close
              </button>
            </div>
          </div>
        </main>
      );
    }

    return (
      <main className="flex min-h-dvh flex-col justify-between bg-zinc-950 px-6 py-10">
        <div className="mx-auto mt-12 w-full max-w-md rounded-2xl border border-emerald-800/70 bg-emerald-950/30 p-6 text-center">
          {activeSos.isTestMode && (
            <p className="mb-3 rounded-lg bg-amber-950 px-3 py-1.5 text-xs font-bold uppercase text-amber-200">
              Test Mode Alert
            </p>
          )}
          <h1 className="text-2xl font-bold text-white">Alert sent</h1>
          <p className="mt-2 text-sm text-zinc-300">
            Server confirmed event persistence and queued notification channels.
          </p>
          <p className="mt-2 font-mono text-xs text-zinc-400">Event: {activeSos.eventId}</p>

          {activeSos.deliveries.length > 0 && (
            <div className="mt-4 space-y-2 rounded-xl border border-zinc-800 bg-zinc-950/70 p-3 text-left text-xs">
              {activeSos.deliveries.map((d) => (
                <div key={d.channel}>
                  <div className="flex items-center justify-between">
                    <span className="font-semibold uppercase text-zinc-300">
                      {d.channel} ({d.provider})
                    </span>
                    <span
                      className={`font-mono ${
                        d.deliveryStatus === 'failed' ? 'text-amber-300' : 'text-emerald-300'
                      }`}
                    >
                      {d.deliveryStatus}
                      {d.errorCode ? ` (${d.errorCode})` : ''}
                    </span>
                  </div>
                  {d.errorMessage && (
                    <p className="mt-0.5 text-[11px] text-amber-200/90">{d.errorMessage}</p>
                  )}
                </div>
              ))}
            </div>
          )}

          <div className="mt-6 flex flex-col gap-3">
            <button
              type="button"
              onClick={handleImSafe}
              className="w-full rounded-xl bg-emerald-600 px-4 py-3.5 text-base font-semibold text-white hover:bg-emerald-500"
            >
              I&apos;m safe (send follow-up)
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveSos(null);
                setPhase('ready');
              }}
              className="w-full rounded-xl border border-zinc-800 px-4 py-2.5 text-xs text-zinc-400"
            >
              Return to home screen
            </button>
          </div>
        </div>
      </main>
    );
  }

  if (phase === 'not_yet_sent' && activeSos) {
    const smsHref = buildPreparedSmsHref();
    const callHref = deviceConfig?.fallbackRecipientPhone
      ? `tel:${deviceConfig.fallbackRecipientPhone}`
      : null;

    return (
      <main className="flex min-h-dvh flex-col justify-between bg-zinc-950 px-5 py-8">
        <div className="mx-auto mt-6 w-full max-w-md rounded-2xl border border-amber-700 bg-amber-950/30 p-6">
          <p className="text-xs font-bold uppercase tracking-widest text-amber-300">
            Offline / Unconfirmed Fallback
          </p>
          <h1 className="mt-1 text-2xl font-black text-white">NOT YET SENT</h1>
          <p className="mt-2 text-sm text-zinc-300">
            The server has not confirmed queuing this alert yet. Use the direct fallbacks below or
            retry syncing:
          </p>
          {activeSos.errorDetail && (
            <p className="mt-2 text-xs text-amber-200">{activeSos.errorDetail}</p>
          )}

          <div className="mt-5 flex flex-col gap-3">
            {smsHref ? (
              <a
                href={smsHref}
                className="w-full rounded-xl bg-amber-500 px-4 py-4 text-center text-base font-bold text-zinc-950"
              >
                Send Prepared SMS to Recipient
              </a>
            ) : (
              <p className="rounded-xl border border-zinc-800 bg-zinc-900 p-3 text-xs text-zinc-400">
                Recipient fallback number not cached locally. Connect once online to cache it.
              </p>
            )}

            {callHref && (
              <a
                href={callHref}
                className="w-full rounded-xl bg-white px-4 py-4 text-center text-base font-bold text-zinc-950"
              >
                Call Recipient
              </a>
            )}

            <button
              type="button"
              onClick={handleRetrySync}
              className="w-full rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-3 text-sm font-semibold text-white"
            >
              Retry Server Sync
            </button>

            <button
              type="button"
              onClick={() => {
                setActiveSos(null);
                setPhase('ready');
              }}
              className="w-full rounded-xl px-4 py-2 text-xs text-zinc-400"
            >
              Dismiss
            </button>
          </div>
        </div>
      </main>
    );
  }

  if (phase === 'safe_confirmed') {
    return (
      <main className="flex min-h-dvh flex-col items-center justify-center bg-zinc-950 px-6">
        <div className="w-full max-w-md rounded-2xl border border-emerald-800 bg-zinc-900 p-6 text-center">
          <h1 className="text-2xl font-bold text-white">I&apos;m safe recorded</h1>
          <p className="mt-2 text-sm text-zinc-400">
            Your follow-up status has been recorded for the recipient.
          </p>
          <button
            type="button"
            onClick={() => {
              setActiveSos(null);
              setPhase('ready');
            }}
            className="mt-6 w-full rounded-xl bg-zinc-100 px-4 py-3 font-semibold text-zinc-950"
          >
            Done
          </button>
        </div>
      </main>
    );
  }

  // READY SCREEN
  return (
    <main className="flex min-h-dvh flex-col justify-between bg-zinc-950 px-5 py-6">
      <div className="mx-auto w-full max-w-md space-y-3">
        <header className="flex items-center justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-widest text-red-400">SafeLink</p>
            <p className="text-sm font-medium text-zinc-200">
              {deviceConfig?.deviceName ?? 'Paired device'}
            </p>
          </div>
          <span
            className={`rounded-full px-2.5 py-1 text-xs font-medium ${
              isOffline
                ? 'border border-amber-700 bg-amber-950 text-amber-300'
                : 'border border-emerald-800 bg-emerald-950 text-emerald-300'
            }`}
          >
            {isOffline ? 'Offline (fallback ready)' : 'Server connected'}
          </span>
        </header>

        {isTestMode && (
          <div
            role="status"
            className="rounded-xl border border-amber-500 bg-amber-950/70 px-4 py-2.5 text-center text-xs font-bold uppercase tracking-wider text-amber-200"
          >
            Test Mode Active — Sends ONLY to Test Recipient, never Aarav
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={!deviceConfig?.hasTestRecipient}
            onClick={() => setIsTestMode((v) => !v)}
            className={`flex-1 rounded-xl border px-3 py-2 text-xs font-semibold transition ${
              isTestMode
                ? 'border-amber-500 bg-amber-950 text-amber-200'
                : 'border-zinc-800 bg-zinc-900 text-zinc-300 disabled:opacity-40'
            }`}
          >
            {deviceConfig?.hasTestRecipient
              ? isTestMode
                ? 'Test Mode: ON'
                : 'Test Mode: OFF'
              : 'Test Mode (configure in Recipient)'}
          </button>

          <button
            type="button"
            onClick={() => setIsSilentMode((v) => !v)}
            className={`flex-1 rounded-xl border px-3 py-2 text-xs font-semibold transition ${
              isSilentMode
                ? 'border-zinc-400 bg-zinc-800 text-white'
                : 'border-zinc-800 bg-zinc-900 text-zinc-300'
            }`}
          >
            {isSilentMode ? 'Silent SOS: ON' : 'Silent SOS: OFF'}
          </button>

          <button
            type="button"
            onClick={() => setInstantDispatch((v) => !v)}
            className={`flex-1 rounded-xl border px-3 py-2 text-xs font-semibold transition ${
              instantDispatch
                ? 'border-red-500 bg-red-950/70 text-red-200'
                : 'border-zinc-800 bg-zinc-900 text-zinc-300'
            }`}
          >
            {instantDispatch ? 'Instant Send: ON' : '7s Cancel: ON'}
          </button>
        </div>

        {isSilentMode && (
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 px-3 py-2 text-xs text-zinc-400">
            {editingLabel ? (
              <form onSubmit={handleSaveSilentLabel} className="flex gap-2">
                <input
                  type="text"
                  value={labelDraft}
                  onChange={(e) => setLabelDraft(e.target.value)}
                  maxLength={60}
                  className="flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-1 text-white"
                />
                <button
                  type="submit"
                  className="rounded-lg bg-zinc-100 px-2.5 py-1 font-semibold text-zinc-950"
                >
                  Save
                </button>
              </form>
            ) : (
              <div className="flex items-center justify-between">
                <span>
                  Neutral confirmation: <strong className="text-zinc-200">{deviceConfig?.silentSosLabel}</strong>
                </span>
                <button
                  type="button"
                  onClick={() => setEditingLabel(true)}
                  className="text-zinc-300 underline"
                >
                  Edit
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 1-Second Press-and-Hold SOS Trigger */}
      <div className="mx-auto my-8 flex w-full max-w-md flex-col items-center">
        <button
          type="button"
          onPointerDown={startHold}
          onPointerUp={cancelHold}
          onPointerLeave={cancelHold}
          onPointerCancel={cancelHold}
          onContextMenu={(e) => e.preventDefault()}
          className="relative flex h-60 w-60 select-none touch-none flex-col items-center justify-center rounded-full border-4 border-red-500/80 bg-gradient-to-b from-red-600 to-red-700 text-white shadow-[0_0_60px_rgba(239,68,68,0.35)] transition active:scale-95"
        >
          <span className="text-5xl font-black tracking-tight">SOS</span>
          <span className="mt-2 text-xs font-semibold uppercase tracking-widest text-red-100">
            {isHolding ? `Hold... ${Math.round(holdProgress)}%` : 'Press & Hold 1s'}
          </span>
        </button>
        <p className="mt-4 text-center text-xs text-zinc-500">
          {instantDispatch
            ? 'Hold for 1 second to immediately send SMS, Email, and Voice Call.'
            : 'Hold for 1 second to start a 7-second cancellable countdown.'}{' '}
          Works even without GPS or microphone permissions.
        </p>
      </div>

      <footer className="mx-auto flex w-full max-w-md items-center justify-between border-t border-zinc-900 pt-4 text-xs text-zinc-500">
        {deviceConfig?.fallbackRecipientPhone ? (
          <a
            href={`tel:${deviceConfig.fallbackRecipientPhone}`}
            className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 font-semibold text-zinc-300 hover:text-white"
          >
            Call Recipient
          </a>
        ) : (
          <span />
        )}
        <Link href="/recipient/login" className="hover:text-zinc-300">
          Recipient Dashboard →
        </Link>
      </footer>
    </main>
  );
}
