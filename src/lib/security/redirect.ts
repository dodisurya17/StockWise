import { DEFAULT_LOCALE, SUPPORTED_LOCALES, type AppLocale } from '@/lib/constants/app';

const ALLOWED_INTERNAL_PREFIXES = [
  '/dashboard',
  '/setup',
  '/login',
  '/forgot-password',
  '/reset-password',
  '/products',
  '/categories',
  '/suppliers',
  '/stock-in',
  '/stock-out',
  '/adjustments',
  '/stock-opname',
  '/stock-history',
  '/reports',
  '/settings',
] as const;

/**
 * Strictly validates an internal post-auth redirect target to prevent open redirects.
 * Rejects protocol-relative URLs (`//evil.com`), full URLs, backslashes, control chars,
 * and paths outside the approved StockWise app routes.
 */
export function sanitizeInternalRedirectPath(
  rawNext: string | null | undefined,
  fallbackLocale: AppLocale = DEFAULT_LOCALE,
  fallbackRoute = '/reset-password',
): string {
  const safeFallback = `/${fallbackLocale}${fallbackRoute}`;

  if (!rawNext || typeof rawNext !== 'string') {
    return safeFallback;
  }

  const candidate = rawNext.trim();
  if (
    !candidate.startsWith('/') ||
    candidate.startsWith('//') ||
    candidate.includes('\\') ||
    candidate.includes('://') ||
    /[\u0000-\u001F\u007F]/.test(candidate)
  ) {
    return safeFallback;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate, 'https://stockwise.local');
  } catch {
    return safeFallback;
  }

  if (parsed.origin !== 'https://stockwise.local') {
    return safeFallback;
  }

  const pathname = parsed.pathname;
  const segments = pathname.split('/').filter(Boolean);
  const firstSegment = segments[0];

  let locale: AppLocale = fallbackLocale;
  let routePath = pathname;

  if (firstSegment && (SUPPORTED_LOCALES as readonly string[]).includes(firstSegment)) {
    locale = firstSegment as AppLocale;
    routePath = `/${segments.slice(1).join('/')}`;
  }

  const isAllowed = ALLOWED_INTERNAL_PREFIXES.some(
    (prefix) => routePath === prefix || routePath.startsWith(`${prefix}/`),
  );

  if (!isAllowed) {
    return safeFallback;
  }

  return `/${locale}${routePath}${parsed.search}`;
}
