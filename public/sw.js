/* StockWise Static-Only Service Worker (Master Spec K7)
 *
 * Security invariants:
 * - Cache ONLY explicitly approved same-origin static GET assets with zero query strings:
 *   `/_next/static/*`, `/icons/*`, and `/offline.html`.
 * - NEVER cache authenticated HTML, RSC payloads (`RSC`), Next.js Server Actions
 *   (`Next-Action`), `/api/*`, `/auth/*`, Supabase endpoints, signed Storage URLs,
 *   query-string / cache-busting URLs, or any user/business data.
 * - ONLY manage and delete caches owned by StockWise (`stockwise-*` prefix);
 *   NEVER delete unrelated origin caches.
 * - NEVER queue offline inventory mutations or fabricate offline stock state.
 */

const CACHE_PREFIX = 'stockwise-';
const STATIC_CACHE_NAME = `${CACHE_PREFIX}static-v1`;
const OFFLINE_FALLBACK_URL = '/offline.html';
const PRECACHE_URLS = [
  OFFLINE_FALLBACK_URL,
  '/icons/icon-192x192.png',
  '/icons/icon-512x512.png',
  '/icons/icon-512x512-maskable.png',
];

const APPROVED_STATIC_PREFIXES = ['/_next/static/', '/icons/'];
const BLOCKED_REQUEST_HEADERS = [
  'rsc',
  'next-action',
  'next-router-prefetch',
  'next-router-state-tree',
  'authorization',
  'apikey',
];
const BLOCKED_PATH_MARKERS = ['/api/', '/auth/', '/storage/v1/', '/rest/v1/', '/auth/v1/'];
const ENCODED_TRAVERSAL_OR_SEPARATOR_PATTERN = /%(?:2e|2f|5c|00|25)/i;

function isStockWiseCacheName(cacheName) {
  return typeof cacheName === 'string' && cacheName.startsWith(CACHE_PREFIX);
}

function extractRawPathPart(rawUrl) {
  const withoutHash = rawUrl.split('#')[0] || '';
  const withoutQuery = withoutHash.split('?')[0] || '';
  const schemeIdx = withoutQuery.indexOf('://');
  if (schemeIdx !== -1) {
    const pathStart = withoutQuery.indexOf('/', schemeIdx + 3);
    return pathStart === -1 ? '/' : withoutQuery.slice(pathStart);
  }
  return withoutQuery;
}

function isApprovedStaticPath(pathname) {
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

  if (pathname === OFFLINE_FALLBACK_URL) {
    return true;
  }

  return APPROVED_STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function isApprovedStaticCacheUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.includes('?')) {
    return false;
  }

  const rawPath = extractRawPathPart(rawUrl);
  if (!isApprovedStaticPath(rawPath)) {
    return false;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl, self.location.origin);
  } catch {
    return false;
  }

  if (parsedUrl.origin !== self.location.origin || parsedUrl.search !== '') {
    return false;
  }

  return isApprovedStaticPath(parsedUrl.pathname);
}

function isCacheableStaticRequest(request) {
  if (!request || request.method !== 'GET' || request.mode === 'navigate') {
    return false;
  }

  for (const headerName of BLOCKED_REQUEST_HEADERS) {
    if (request.headers.get(headerName) !== null) {
      return false;
    }
  }

  return isApprovedStaticCacheUrl(request.url);
}

function isCacheableStaticResponse(response) {
  if (!response || !response.ok || response.status !== 200 || response.type !== 'basic') {
    return false;
  }
  const cacheControl = (response.headers.get('cache-control') || '').toLowerCase();
  if (cacheControl.includes('no-store') || cacheControl.includes('private')) {
    return false;
  }
  return true;
}

async function clearStockWiseCaches() {
  const keys = await caches.keys();
  await Promise.all(
    keys.map(async (key) => {
      // Strictly preserve caches belonging to unrelated applications on the same origin.
      if (!isStockWiseCacheName(key)) {
        return;
      }

      if (key !== STATIC_CACHE_NAME) {
        await caches.delete(key);
        return;
      }

      const cache = await caches.open(key);
      const requests = await cache.keys();
      await Promise.all(
        requests.map(async (req) => {
          if (!isApprovedStaticCacheUrl(req.url)) {
            await cache.delete(req);
          }
        }),
      );
    }),
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(STATIC_CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(clearStockWiseCaches().then(() => self.clients.claim()));
});

self.addEventListener('message', (event) => {
  if (!event.data || event.data.type !== 'CLEAR_RUNTIME_CACHES') {
    return;
  }

  const replyPort = event.ports && event.ports[0] ? event.ports[0] : null;
  const cleanupPromise = clearStockWiseCaches()
    .then(() => {
      if (replyPort) {
        replyPort.postMessage({ ok: true });
      }
    })
    .catch(() => {
      if (replyPort) {
        replyPort.postMessage({ ok: false });
      }
    });
  event.waitUntil(cleanupPromise);
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Document navigations: STRICT network-only with static offline fallback.
  // Never cache authenticated HTML pages.
  if (request.mode === 'navigate') {
    if (request.method !== 'GET') {
      return;
    }

    event.respondWith(
      fetch(request).catch(async () => {
        const cache = await caches.open(STATIC_CACHE_NAME);
        const fallback = await cache.match(OFFLINE_FALLBACK_URL);
        if (fallback) {
          return fallback;
        }
        return new Response('Offline — internet connection required.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }),
    );
    return;
  }

  // Strictly bypass all non-approved requests (API, Auth, RSC, Server Actions, Supabase, signed/query URLs).
  if (!isCacheableStaticRequest(request)) {
    return;
  }

  // Approved static assets only (`/_next/static/*`, `/icons/*`, `/offline.html`).
  event.respondWith(
    caches.open(STATIC_CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(request);
      if (cached) {
        return cached;
      }

      const networkResponse = await fetch(request);
      if (isCacheableStaticResponse(networkResponse)) {
        await cache.put(request, networkResponse.clone());
      }
      return networkResponse;
    }),
  );
});
