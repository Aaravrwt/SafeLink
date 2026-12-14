'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { saveDeviceConfig } from '@/lib/client/indexeddb';

export function PairDeviceClient() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialCode = searchParams.get('code') ?? '';

  const [password, setPassword] = useState(initialCode);
  const [status, setStatus] = useState<'idle' | 'submitting' | 'success' | 'error'>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setStatus('submitting');
    setErrorMessage(null);

    try {
      const res = await fetch('/api/pairing/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: password.trim(),
          device_name: "Saesha's iPhone",
        }),
      });

      const contentType = res.headers.get('content-type') ?? '';
      const data = contentType.includes('application/json') ? await res.json() : null;
      if (!res.ok || !data?.ok) {
        setStatus('error');
        setErrorMessage(
          data?.message ??
            (res.status >= 500
              ? 'Server error (check .env.local Supabase configuration and schema).'
              : 'Invalid password or code.')
        );
        return;
      }

      await saveDeviceConfig({
        deviceId: data.device.id,
        deviceName: data.device.deviceName,
        silentSosLabel: data.device.silentSosLabel,
        fallbackRecipientPhone: data.fallbackRecipientPhone ?? null,
        hasTestRecipient: Boolean(data.hasTestRecipient),
        updatedAt: new Date().toISOString(),
      });

      setStatus('success');
      router.push('/');
      router.refresh();
    } catch {
      setStatus('error');
      setErrorMessage('Network error while connecting. Check connection and try again.');
    }
  }

  return (
    <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900/90 p-6 shadow-2xl">
      <div className="mb-6">
        <p className="text-xs font-semibold uppercase tracking-widest text-red-400">
          SafeLink · Saesha&apos;s iPhone
        </p>
        <h1 className="mt-1 text-2xl font-bold text-white">Enter password once</h1>
        <p className="mt-2 text-sm text-zinc-400">
          Enter your SafeLink password or pairing code. This device will stay remembered
          permanently afterward and locks out all other devices.
        </p>
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label htmlFor="pairing-password" className="block text-sm font-medium text-zinc-200">
            Password / Pairing code
          </label>
          <input
            id="pairing-password"
            type="password"
            required
            autoComplete="current-password"
            placeholder="Enter password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="mt-1.5 w-full rounded-xl border border-zinc-700 bg-zinc-950 px-4 py-3 font-mono text-lg tracking-wider text-white placeholder:text-zinc-600 focus:border-red-500 focus:outline-none"
          />
        </div>

        {errorMessage && (
          <div
            role="alert"
            className="rounded-xl border border-red-800/70 bg-red-950/60 px-4 py-3 text-sm text-red-200"
          >
            {errorMessage}
          </div>
        )}

        <button
          type="submit"
          disabled={status === 'submitting'}
          className="w-full rounded-xl bg-red-600 px-4 py-3.5 text-base font-semibold text-white transition hover:bg-red-500 disabled:opacity-60"
        >
          {status === 'submitting' ? 'Signing in...' : 'Unlock & Remember This Device'}
        </button>
      </form>

      <div className="mt-6 flex items-center justify-between border-t border-zinc-800 pt-4 text-xs text-zinc-500">
        <Link href="/" className="hover:text-zinc-300">
          ← Back to SafeLink
        </Link>
        <Link href="/recipient/login" className="hover:text-zinc-300">
          Recipient login →
        </Link>
      </div>
    </div>
  );
}
