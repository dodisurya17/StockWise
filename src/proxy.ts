import createMiddleware from 'next-intl/middleware';
import type { NextRequest } from 'next/server';
import { routing } from '@/lib/i18n/routing';
import { refreshSupabaseSession } from '@/lib/supabase/proxy';

const handleIntlRouting = createMiddleware(routing);

export async function proxy(request: NextRequest) {
  const intlResponse = handleIntlRouting(request);
  return refreshSupabaseSession(request, intlResponse, handleIntlRouting);
}

export const config = {
  matcher: ['/((?!api|auth/callback|_next/static|_next/image|favicon.ico|.*\\..*).*)'],
};
