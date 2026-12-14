import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { processDueOutboxJobs } from '@/lib/notifications/dispatcher';
import { getSupabaseAdmin } from '@/lib/supabase/server';

function verifyBearerSecret(authHeader: string | null, expectedSecret: string): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const token = authHeader.slice('Bearer '.length);
  const a = Buffer.from(token);
  const b = Buffer.from(expectedSecret);
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

async function runDispatchWorker(req: NextRequest) {
  const expectedSecret = process.env.WORKER_CRON_SECRET;
  if (!expectedSecret) {
    return NextResponse.json(
      { ok: false, error: 'WORKER_SECRET_NOT_CONFIGURED' },
      { status: 503 }
    );
  }

  if (!verifyBearerSecret(req.headers.get('authorization'), expectedSecret)) {
    return NextResponse.json({ ok: false, error: 'UNAUTHORIZED' }, { status: 401 });
  }

  const admin = getSupabaseAdmin();
  const workerId = `worker-${crypto.randomUUID().slice(0, 8)}`;
  const { data, error } = await admin.rpc('dispatch_due_emergency_sessions', {
    p_worker_id: workerId,
    p_limit: 20,
  });

  if (error) {
    return NextResponse.json(
      { ok: false, error: 'DISPATCH_RPC_FAILED', message: error.message },
      { status: 500 }
    );
  }

  const deliveries = await processDueOutboxJobs({
    appOrigin: req.nextUrl.origin,
    limit: 30,
  });

  return NextResponse.json({
    ok: true,
    workerId,
    queuedSessions: data ?? [],
    deliveries,
  });
}

export async function POST(req: NextRequest) {
  return runDispatchWorker(req);
}

export async function GET(req: NextRequest) {
  return runDispatchWorker(req);
}
