import 'server-only';
import type { NextRequest } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase/server';
import {
  createSupabaseRouteHandlerClient,
  createSupabaseServerComponentClient,
} from '@/lib/supabase/ssr';

export interface AuthenticatedRecipient {
  userId: string;
  email: string | null;
  displayName: string;
}

async function resolveRecipientProfile(
  userId: string,
  email: string | null
): Promise<AuthenticatedRecipient | null> {
  const admin = getSupabaseAdmin();
  const { data: profile, error } = await admin
    .from('profiles')
    .select('id, role, display_name')
    .eq('id', userId)
    .maybeSingle();

  if (error || !profile || profile.role !== 'recipient') {
    return null;
  }

  return {
    userId: profile.id as string,
    email,
    displayName: profile.display_name as string,
  };
}

export async function getAuthenticatedRecipient(): Promise<AuthenticatedRecipient | null> {
  try {
    const supabase = await createSupabaseServerComponentClient();
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user) {
      return null;
    }
    return resolveRecipientProfile(data.user.id, data.user.email ?? null);
  } catch {
    return null;
  }
}

export async function getAuthenticatedRecipientFromRequest(
  req: NextRequest
): Promise<AuthenticatedRecipient | null> {
  try {
    const { supabase } = createSupabaseRouteHandlerClient(req);
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user) {
      return null;
    }
    return resolveRecipientProfile(data.user.id, data.user.email ?? null);
  } catch {
    return null;
  }
}
