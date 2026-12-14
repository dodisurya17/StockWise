export const PWA_CACHE_PREFIX = 'stockwise-';
export const PWA_STATIC_CACHE_NAME = `${PWA_CACHE_PREFIX}static-v1`;
export const PWA_OFFLINE_FALLBACK_URL = '/offline.html';
export const PWA_CLEAR_CACHES_MESSAGE = 'CLEAR_RUNTIME_CACHES';

export const PWA_PRECACHE_URLS = [
  PWA_OFFLINE_FALLBACK_URL,
  '/icons/icon-192x192.png',
  '/icons/icon-512x512.png',
  '/icons/icon-512x512-maskable.png',
] as const;

const APPROVED_STATIC_PREFIXES = ['/_next/static/', '/icons/'] as const;

const BLOCKED_REQUEST_HEADERS = [
  'rsc',
  'next-action',
  'next-router-prefetch',
  'next-router-state-tree',
  'authorization',
  'apikey',
] as const;

const BLOCKED_PATH_MARKERS = ['/api/', '/auth/', '/storage/v1/', '/rest/v1/', '/auth/v1/'] as const;

// Reject encoded dot (`%2e`), encoded slash (`%2f`), encoded backslash (`%5c`),
// encoded null byte (`%00`), and double-encoded percent (`%25`) without repeated decoding.
const ENCODED_TRAVERSAL_OR_SEPARATOR_PATTERN = /%(?:2e|2f|5c|00|25)/i;

export interface CachePolicyRequestInput {
  url: string;
  origin: string;
  method?: string;
  mode?: string;
  headers?: Headers | Record<string, string | undefined>;
}

export interface CachePolicyResponseInput {
  ok: boolean;
  status: number;
  type?: string;
  cacheControl?: string | null;
}

export function isStockWiseCacheName(cacheName: string): boolean {
  return typeof cacheName === 'string' && cacheName.startsWith(PWA_CACHE_PREFIX);
}

function getHeaderValue(
  headers: Headers | Record<string, string | undefined> | undefined,
  name: string,
): string | null {
  if (!headers) {
    return null;
  }
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.get(name);
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && typeof value === 'string') {
      return value;
    }
  }
  return null;
}

function extractRawPathPart(rawUrl: string): string {
  const withoutHash = rawUrl.split('#')[0] ?? '';
  const withoutQuery = withoutHash.split('?')[0] ?? '';
  const schemeIdx = withoutQuery.indexOf('://');
  if (schemeIdx !== -1) {
    const pathStart = withoutQuery.indexOf('/', schemeIdx + 3);
    return pathStart === -1 ? '/' : withoutQuery.slice(pathStart);
  }
  return withoutQuery;
}

export function isApprovedStaticPath(pathname: string): boolean {
  if (
    !pathname ||
    !pathname.startsWith('/') ||
    pathname.includes('..') ||
    pathname.includes('\\') ||
    pathname.includes('//') ||
    pathname.includes('\0') ||
    ENCODED_TRAVERSAL_OR_SEPARATOR_PATTERN.test(pathname)
  ) {
    return false;
  }

  const segments = pathname.split('/');
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    return false;
  }

  const lower = pathname.toLowerCase();
  if (BLOCKED_PATH_MARKERS.some((marker) => lower.includes(marker))) {
    return false;
  }

  if (pathname === PWA_OFFLINE_FALLBACK_URL) {
    return true;
  }

  return APPROVED_STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/**
 * Validates a full URL (same-origin, zero query strings, canonical approved static path)
 * for both cache writes and cache cleanup verification.
 */
export function isApprovedStaticCacheUrl(rawUrl: string, origin: string): boolean {
  if (!rawUrl || rawUrl.includes('?')) {
    return false;
  }

  const rawPath = extractRawPathPart(rawUrl);
  if (!isApprovedStaticPath(rawPath)) {
    return false;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl, origin);
  } catch {
    return false;
  }

  if (parsedUrl.origin !== origin || parsedUrl.search !== '') {
    return false;
  }

  return isApprovedStaticPath(parsedUrl.pathname);
}

/**
 * Pure static-only cache policy shared by unit tests and mirrored in `public/sw.js`
 * (Master Spec K7 — NEVER cache authenticated HTML, RSC payloads, Server Actions,
 * `/api/*`, `/auth/*`, Supabase endpoints, signed URLs, query-string URLs, or business/user data).
 */
export function isCacheableStaticRequest(input: CachePolicyRequestInput): boolean {
  const method = (input.method ?? 'GET').toUpperCase();
  if (method !== 'GET') {
    return false;
  }

  if (input.mode === 'navigate') {
    return false;
  }

  for (const headerName of BLOCKED_REQUEST_HEADERS) {
    if (getHeaderValue(input.headers, headerName) !== null) {
      return false;
    }
  }

  return isApprovedStaticCacheUrl(input.url, input.origin);
}

export function isCacheableStaticResponse(input: CachePolicyResponseInput): boolean {
  if (!input.ok || input.status !== 200) {
    return false;
  }
  if (input.type && input.type !== 'basic') {
    return false;
  }
  const cacheControl = (input.cacheControl ?? '').toLowerCase();
  if (cacheControl.includes('no-store') || cacheControl.includes('private')) {
    return false;
  }
  return true;
}
