import { Suspense } from 'react';
import { PairDeviceClient } from '@/components/pairing/PairDeviceClient';

export default function PairPage() {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center bg-zinc-950 px-4 py-8">
      <Suspense
        fallback={
          <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-6 text-sm text-zinc-400">
            Loading pairing form...
          </div>
        }
      >
        <PairDeviceClient />
      </Suspense>
    </main>
  );
}
