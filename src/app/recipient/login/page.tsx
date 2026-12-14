import { Suspense } from 'react';
import { redirect } from 'next/navigation';
import { LoginForm } from '@/components/recipient/LoginForm';
import { getAuthenticatedRecipient } from '@/lib/auth/recipient';

async function RecipientLoginGate() {
  const recipient = await getAuthenticatedRecipient();
  if (recipient) {
    redirect('/recipient');
  }
  return <LoginForm />;
}

export default function RecipientLoginPage() {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center bg-zinc-950 px-4 py-8">
      <Suspense
        fallback={
          <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-6 text-sm text-zinc-400">
            Checking session...
          </div>
        }
      >
        <RecipientLoginGate />
      </Suspense>
    </main>
  );
}
