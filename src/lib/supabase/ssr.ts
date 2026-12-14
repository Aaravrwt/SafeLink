import 'server-only';
import { createServerClient, type CookieOptions } from '@supabase/ssr';
import { cookies } from 'next/headers';
import type { NextRequest, NextResponse } from 'next/server';

function getSupabasePublicEnv() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_ANON_KEY');
  }
  return { url, anonKey };
}

/**
 * Read-only Supabase SSR client for Server Components.
 * Uses HttpOnly cookies; cookie mutations are handled by Route Handlers.
 */
export async function createSupabaseServerComponentClient() {
  const { url, anonKey } = getSupabasePublicEnv();
  const cookieStore = await cookies();

  return createServerClient(url, anonKey, {
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll() {
        // Server Components cannot mutate cookies directly.
      },
    },
  });
}

/**
 * Supabase SSR client for Route Handlers that collects cookie mutations
 * and applies them with HttpOnly, SameSite=Lax, and Secure (in production).
 */
export function createSupabaseRouteHandlerClient(req: NextRequest) {
  const { url, anonKey } = getSupabasePublicEnv();
  const pendingCookies: Array<{
    name: string;
    value: string;
    options?: CookieOptions;
  }> = [];

  const supabase = createServerClient(url, anonKey, {
    cookies: {
      getAll() {
        return req.cookies.getAll();
      },
      setAll(cookiesToSet) {
        for (const item of cookiesToSet) {
          pendingCookies.push(item);
        }
      },
    },
  });

  function applyCookies<T extends NextResponse>(res: T): T {
    for (const { name, value, options } of pendingCookies) {
      res.cookies.set(name, value, {
        ...options,
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        path: '/',
      });
    }
    return res;
  }

  return { supabase, applyCookies };
}
