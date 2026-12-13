import { NextResponse, type NextRequest } from 'next/server';
import { DEFAULT_LOCALE, SUPPORTED_LOCALES, type AppLocale } from '@/lib/constants/app';
import { getAuthenticatedOwner } from '@/lib/security/owner';
import { isRecoveryAccessToken } from '@/lib/security/recovery';
import { sanitizeInternalRedirectPath } from '@/lib/security/redirect';
import { createSupabaseServerClient } from '@/lib/supabase/server';

function resolveLocaleFromNext(rawNext: string | null): AppLocale {
  if (!rawNext) {
    return DEFAULT_LOCALE;
  }
  const firstSegment = rawNext.trim().split('/').filter(Boolean)[0];
  if (firstSegment && (SUPPORTED_LOCALES as readonly string[]).includes(firstSegment)) {
    return firstSegment as AppLocale;
  }
  return DEFAULT_LOCALE;
}

function isResetPasswordDestination(path: string): boolean {
  const pathname = path.split('?')[0] ?? path;
  return pathname.endsWith('/reset-password');
}

/**
 * Handles Supabase Auth PKCE callback exchanges (e.g., password recovery links).
 * Validates `next` strictly against internal routes to prevent open redirects,
 * verifies Owner authorization, and confirms recovery AMR for password resets.
 */
export async function GET(request: NextRequest) {
  const url = request.nextUrl;
  const code = url.searchParams.get('code');
  const rawNext = url.searchParams.get('next');
  const locale = resolveLocaleFromNext(rawNext);
  const safeNext = sanitizeInternalRedirectPath(rawNext, locale, '/reset-password');

  if (!code) {
    return NextResponse.redirect(
      new URL(`/${locale}/login?error=auth_callback_missing`, url.origin),
    );
  }

  try {
    const supabase = await createSupabaseServerClient();
    const { data, error } = await supabase.auth.exchangeCodeForSession(code);

    if (error || !data.session) {
      return NextResponse.redirect(
        new URL(`/${locale}/login?error=auth_callback_invalid`, url.origin),
      );
    }

    const owner = await getAuthenticatedOwner(supabase);
    if (!owner) {
      await supabase.auth.signOut();
      return NextResponse.redirect(
        new URL(`/${locale}/login?error=auth_callback_invalid`, url.origin),
      );
    }

    if (isResetPasswordDestination(safeNext) && !isRecoveryAccessToken(data.session.access_token)) {
      return NextResponse.redirect(
        new URL(`/${locale}/login?error=auth_callback_invalid`, url.origin),
      );
    }

    return NextResponse.redirect(new URL(safeNext, url.origin));
  } catch {
    return NextResponse.redirect(
      new URL(`/${locale}/login?error=auth_callback_invalid`, url.origin),
    );
  }
}
