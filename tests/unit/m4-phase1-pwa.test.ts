import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import manifest from '@/app/manifest';
import {
  PWA_CACHE_PREFIX,
  PWA_CLEAR_CACHES_MESSAGE,
  PWA_OFFLINE_FALLBACK_URL,
  PWA_PRECACHE_URLS,
  PWA_STATIC_CACHE_NAME,
  isApprovedStaticCacheUrl,
  isApprovedStaticPath,
  isCacheableStaticRequest,
  isCacheableStaticResponse,
  isStockWiseCacheName,
} from '@/lib/pwa/cache-policy';
import { clearPwaCachesOnLogout, registerServiceWorker } from '@/lib/pwa/client';

const ORIGIN = 'https://stockwise.example.com';

interface FakeCacheStore {
  entries: Map<string, Response>;
  keys: () => Promise<Array<{ url: string }>>;
  delete: (req: { url: string } | string) => Promise<boolean>;
  put: (req: { url: string } | string, res: Response) => Promise<void>;
  match: (req: { url: string } | string) => Promise<Response | undefined>;
  addAll: (urls: string[]) => Promise<void>;
}

function createFakeCacheStorage(
  initial: Record<string, string[]>,
  options?: { failDelete?: boolean },
) {
  const stores = new Map<string, FakeCacheStore>();

  function ensureStore(name: string): FakeCacheStore {
    let store = stores.get(name);
    if (!store) {
      const entries = new Map<string, Response>();
      store = {
        entries,
        keys: async () => Array.from(entries.keys()).map((url) => ({ url })),
        delete: async (req) => {
          if (options?.failDelete) {
            throw new Error('Cache delete failure');
          }
          const key = typeof req === 'string' ? req : req.url;
          return entries.delete(key);
        },
        put: async (req, res) => {
          const key = typeof req === 'string' ? req : req.url;
          entries.set(key, res);
        },
        match: async (req) => {
          const key = typeof req === 'string' ? req : req.url;
          return entries.get(key);
        },
        addAll: async (urls) => {
          for (const u of urls) {
            const fullUrl = new URL(u, ORIGIN).toString();
            entries.set(fullUrl, new Response('ok', { status: 200 }));
          }
        },
      };
      stores.set(name, store);
    }
    return store;
  }

  for (const [cacheName, urls] of Object.entries(initial)) {
    const store = ensureStore(cacheName);
    for (const u of urls) {
      store.entries.set(u, new Response('cached', { status: 200 }));
    }
  }

  const cachesApi = {
    keys: async () => Array.from(stores.keys()),
    delete: async (name: string) => {
      if (options?.failDelete) {
        throw new Error('CacheStorage delete failed');
      }
      return stores.delete(name);
    },
    open: async (name: string) => ensureStore(name),
  };

  return { stores, cachesApi };
}

function loadServiceWorkerHarness(
  initialCaches: Record<string, string[]>,
  options?: { failDelete?: boolean },
) {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const { stores, cachesApi } = createFakeCacheStorage(initialCaches, options);

  const swContext = {
    URL,
    Response,
    Headers,
    Promise,
    caches: cachesApi,
    fetch: vi.fn(),
    self: {
      location: { origin: ORIGIN },
      skipWaiting: vi.fn().mockResolvedValue(undefined),
      clients: { claim: vi.fn().mockResolvedValue(undefined) },
      addEventListener: (type: string, cb: (event: unknown) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(cb);
        listeners.set(type, list);
      },
    },
  };

  const swCode = readFileSync(resolve(process.cwd(), 'public/sw.js'), 'utf8');
  vm.runInNewContext(swCode, swContext);

  async function dispatchLifecycle(type: string, extra?: Record<string, unknown>) {
    const waiters: Promise<unknown>[] = [];
    const event = {
      ...extra,
      waitUntil: (p: Promise<unknown>) => {
        waiters.push(p);
      },
    };
    for (const cb of listeners.get(type) ?? []) {
      cb(event);
    }
    await Promise.all(waiters);
  }

  return { swContext, stores, cachesApi, dispatchLifecycle };
}

describe('M4 Phase 1 — PWA Manifest, Icons, Static-Only Policy, Cache Isolation & Cleanup', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('Web App Manifest, PNG Icons & Offline Accessibility', () => {
    it('returns valid standalone manifest with locale-safe root start_url and 192/512/maskable icons', () => {
      const data = manifest();
      expect(data.name).toBe('StockWise');
      expect(data.short_name).toBe('StockWise');
      expect(data.start_url).toBe('/');
      expect(data.scope).toBe('/');
      expect(data.display).toBe('standalone');
      expect(data.background_color).toBe('#F8FAFC');
      expect(data.theme_color).toBe('#2563EB');

      expect(data.icons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            src: '/icons/icon-192x192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          }),
          expect.objectContaining({
            src: '/icons/icon-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          }),
          expect.objectContaining({
            src: '/icons/icon-512x512-maskable.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          }),
        ]),
      );
    });

    it('ships valid PNG icon files matching declared dimensions', () => {
      const expected = [
        { file: 'public/icons/icon-192x192.png', width: 192, height: 192 },
        { file: 'public/icons/icon-512x512.png', width: 512, height: 512 },
        { file: 'public/icons/icon-512x512-maskable.png', width: 512, height: 512 },
      ];

      for (const item of expected) {
        const fullPath = resolve(process.cwd(), item.file);
        expect(existsSync(fullPath)).toBe(true);
        const bytes = readFileSync(fullPath);
        expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
        expect(bytes.readUInt32BE(16)).toBe(item.width);
        expect(bytes.readUInt32BE(20)).toBe(item.height);
      }
    });

    it('offline.html preserves default Indonesian document lang and marks English section with lang="en"', () => {
      const html = readFileSync(resolve(process.cwd(), 'public/offline.html'), 'utf8');
      expect(html).toContain('<html lang="id" dir="ltr">');
      expect(html).toContain('<section lang="en"');
      expect(html).toContain('Internet Connection Required');
    });
  });

  describe('Strict Static-Only Cache Policy, Query-String Rejection & Path Traversal Defense', () => {
    it('allows only explicitly approved same-origin static GET assets with zero query strings', () => {
      expect(
        isCacheableStaticRequest({
          url: `${ORIGIN}/_next/static/chunks/app-123.js`,
          origin: ORIGIN,
          method: 'GET',
        }),
      ).toBe(true);

      expect(
        isCacheableStaticRequest({
          url: `${ORIGIN}/icons/icon-192x192.png`,
          origin: ORIGIN,
          method: 'GET',
        }),
      ).toBe(true);

      expect(
        isCacheableStaticRequest({
          url: `${ORIGIN}${PWA_OFFLINE_FALLBACK_URL}`,
          origin: ORIGIN,
          method: 'GET',
        }),
      ).toBe(true);

      expect(PWA_PRECACHE_URLS).toContain(PWA_OFFLINE_FALLBACK_URL);
      expect(isStockWiseCacheName(PWA_STATIC_CACHE_NAME)).toBe(true);
      expect(isStockWiseCacheName(`${PWA_CACHE_PREFIX}static-v0`)).toBe(true);
      expect(isStockWiseCacheName('other-app-v1')).toBe(false);
    });

    it('rejects all query strings including tokens, auth params, signatures, API keys, and cache-busting parameters', () => {
      const queryCases = [
        `${ORIGIN}/_next/static/chunks/main.js?jwt=eyJhbGciOiJIUzI1NiJ9`,
        `${ORIGIN}/icons/icon-192x192.png?auth=secret-session`,
        `${ORIGIN}/icons/icon-192x192.png?sig=abcdef`,
        `${ORIGIN}/icons/icon-192x192.png?signature=abcdef`,
        `${ORIGIN}/icons/icon-192x192.png?apikey=sb_publishable_123`,
        `${ORIGIN}/icons/icon-192x192.png?token=signed-token`,
        `${ORIGIN}/_next/static/chunks/main.js?cb=1734150000`,
        `${ORIGIN}/_next/static/chunks/main.js?v=2`,
        `${ORIGIN}/offline.html?cachebust=1`,
        `${ORIGIN}/offline.html?`,
      ];

      for (const url of queryCases) {
        expect(isApprovedStaticCacheUrl(url, ORIGIN), `Should reject ${url}`).toBe(false);
        expect(
          isCacheableStaticRequest({ url, origin: ORIGIN, method: 'GET' }),
          `Should reject ${url}`,
        ).toBe(false);
      }
    });

    it('rejects literal and encoded path traversal and ambiguous encoded separators', () => {
      const traversalCases = [
        `${ORIGIN}/_next/static/../api/health`,
        `${ORIGIN}/_next/static/../../auth/callback`,
        `${ORIGIN}/_next/static/%2e%2e/api/health`,
        `${ORIGIN}/_next/static/%2E%2E/api/health`,
        `${ORIGIN}/_next/static/%2e/chunks/main.js`,
        `${ORIGIN}/icons/%5c..%5capi%5chealth`,
        `${ORIGIN}/icons/%2f..%2fapi/health`,
        `${ORIGIN}/_next/static/%252e%252e/api/health`,
        `${ORIGIN}/icons/icon%00.png`,
        `${ORIGIN}/_next/static//chunks/main.js`,
      ];

      for (const url of traversalCases) {
        expect(isApprovedStaticCacheUrl(url, ORIGIN), `Should reject ${url}`).toBe(false);
        expect(
          isCacheableStaticRequest({ url, origin: ORIGIN, method: 'GET' }),
          `Should reject ${url}`,
        ).toBe(false);
      }

      expect(isApprovedStaticPath('/_next/static/%2e%2e/api/health')).toBe(false);
      expect(isApprovedStaticPath('/icons/%5csecret.png')).toBe(false);
      expect(isApprovedStaticPath('/icons/%2fsecret.png')).toBe(false);
    });

    it('rejects authenticated HTML, navigations, RSC payloads, Server Actions, API, Auth, Supabase, and non-200/private responses', () => {
      expect(
        isCacheableStaticRequest({
          url: `${ORIGIN}/id/dashboard`,
          origin: ORIGIN,
          method: 'GET',
          mode: 'navigate',
        }),
      ).toBe(false);
      expect(
        isCacheableStaticRequest({
          url: `${ORIGIN}/_next/static/chunks/main.js`,
          origin: ORIGIN,
          method: 'GET',
          headers: { RSC: '1' },
        }),
      ).toBe(false);
      expect(
        isCacheableStaticRequest({
          url: `${ORIGIN}/_next/static/chunks/main.js`,
          origin: ORIGIN,
          method: 'GET',
          headers: { 'Next-Action': 'abc123' },
        }),
      ).toBe(false);
      expect(
        isCacheableStaticRequest({
          url: `${ORIGIN}/_next/static/chunks/main.js`,
          origin: ORIGIN,
          method: 'POST',
        }),
      ).toBe(false);
      expect(
        isCacheableStaticRequest({
          url: 'https://abc.supabase.co/rest/v1/products',
          origin: ORIGIN,
          method: 'GET',
        }),
      ).toBe(false);

      expect(
        isCacheableStaticResponse({
          ok: true,
          status: 200,
          type: 'basic',
          cacheControl: 'public, max-age=31536000, immutable',
        }),
      ).toBe(true);
      expect(
        isCacheableStaticResponse({
          ok: true,
          status: 200,
          type: 'basic',
          cacheControl: 'no-store',
        }),
      ).toBe(false);
      expect(
        isCacheableStaticResponse({
          ok: true,
          status: 200,
          type: 'basic',
          cacheControl: 'private, max-age=60',
        }),
      ).toBe(false);
      expect(isCacheableStaticResponse({ ok: true, status: 200, type: 'opaque' })).toBe(false);
    });
  });

  describe('Service Worker Runtime Isolation & Message Acknowledgements (public/sw.js)', () => {
    it('activate removes obsolete stockwise-* caches and query-string entries while preserving current static cache and unrelated origin caches', async () => {
      const { stores, dispatchLifecycle } = loadServiceWorkerHarness({
        'stockwise-static-v0': [`${ORIGIN}/_next/static/old.js`],
        'stockwise-runtime-legacy': [`${ORIGIN}/api/health`],
        [PWA_STATIC_CACHE_NAME]: [
          `${ORIGIN}/offline.html`,
          `${ORIGIN}/icons/icon-192x192.png`,
          `${ORIGIN}/icons/icon-192x192.png?cb=123`,
          `${ORIGIN}/_next/static/chunks/app.js?jwt=secret`,
          `${ORIGIN}/id/dashboard`,
        ],
        'other-app-v1': [`${ORIGIN}/other-app/data.json`],
        'third-party-cache': [`${ORIGIN}/widget.js`],
      });

      await dispatchLifecycle('activate');

      // Obsolete StockWise caches removed
      expect(stores.has('stockwise-static-v0')).toBe(false);
      expect(stores.has('stockwise-runtime-legacy')).toBe(false);

      // Unrelated origin caches preserved intact
      expect(stores.has('other-app-v1')).toBe(true);
      expect(stores.get('other-app-v1')?.entries.has(`${ORIGIN}/other-app/data.json`)).toBe(true);
      expect(stores.has('third-party-cache')).toBe(true);

      // Current StockWise static cache retains only valid allowlisted no-query entries
      const staticKeys = Array.from(stores.get(PWA_STATIC_CACHE_NAME)?.entries.keys() ?? []);
      expect(staticKeys).toEqual([`${ORIGIN}/offline.html`, `${ORIGIN}/icons/icon-192x192.png`]);
    });

    it('CLEAR_RUNTIME_CACHES message replies { ok: true } on success and { ok: false } when cache deletion rejects', async () => {
      const okPort = { postMessage: vi.fn() };
      const okHarness = loadServiceWorkerHarness({
        'stockwise-temp-v1': [`${ORIGIN}/api/test`],
        'other-app-v1': [`${ORIGIN}/other.js`],
        [PWA_STATIC_CACHE_NAME]: [
          `${ORIGIN}/offline.html`,
          `${ORIGIN}/icons/icon-192x192.png?auth=secret`,
        ],
      });

      await okHarness.dispatchLifecycle('message', {
        data: { type: PWA_CLEAR_CACHES_MESSAGE },
        ports: [okPort],
      });

      expect(okPort.postMessage).toHaveBeenCalledWith({ ok: true });
      expect(okHarness.stores.has('stockwise-temp-v1')).toBe(false);
      expect(okHarness.stores.has('other-app-v1')).toBe(true);
      expect(Array.from(okHarness.stores.get(PWA_STATIC_CACHE_NAME)?.entries.keys() ?? [])).toEqual(
        [`${ORIGIN}/offline.html`],
      );

      const failPort = { postMessage: vi.fn() };
      const failHarness = loadServiceWorkerHarness(
        { 'stockwise-temp-v1': [`${ORIGIN}/api/test`] },
        { failDelete: true },
      );

      await failHarness.dispatchLifecycle('message', {
        data: { type: PWA_CLEAR_CACHES_MESSAGE },
        ports: [failPort],
      });

      expect(failPort.postMessage).toHaveBeenCalledWith({ ok: false });
    });
  });

  describe('Client Registration & Structured Logout Cleanup Contract', () => {
    it('registers /sw.js on secure context and skips insecure context safely', async () => {
      const registerMock = vi.fn().mockResolvedValue({ scope: '/' });
      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
      Object.defineProperty(navigator, 'serviceWorker', {
        value: { register: registerMock },
        configurable: true,
      });

      const reg = await registerServiceWorker();
      expect(reg).toEqual({ scope: '/' });
      expect(registerMock).toHaveBeenCalledWith('/sw.js', {
        scope: '/',
        updateViaCache: 'none',
      });

      Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
      expect(await registerServiceWorker()).toBeNull();
    });

    it('purges only stockwise-* obsolete caches and invalid/query entries while preserving unrelated caches', async () => {
      const postMessageMock = vi.fn((_msg, ports?: MessagePort[]) => {
        ports?.[0]?.postMessage({ ok: true });
      });

      Object.defineProperty(navigator, 'serviceWorker', {
        value: { controller: { postMessage: postMessageMock } },
        configurable: true,
      });

      const { stores, cachesApi } = createFakeCacheStorage({
        'stockwise-obsolete-v0': [`${window.location.origin}/_next/static/old.js`],
        'unrelated-origin-cache': [`${window.location.origin}/other-service/asset.js`],
        [PWA_STATIC_CACHE_NAME]: [
          `${window.location.origin}/_next/static/chunks/app.js`,
          `${window.location.origin}/offline.html`,
          `${window.location.origin}/icons/icon-192x192.png?cb=999`,
          `${window.location.origin}/id/dashboard`,
        ],
      });

      Object.defineProperty(window, 'caches', { value: cachesApi, configurable: true });

      const result = await clearPwaCachesOnLogout();
      expect(result).toEqual({
        ok: true,
        swCleared: true,
        browserCachesCleared: true,
        swUnavailable: false,
        timedOut: false,
      });

      expect(stores.has('stockwise-obsolete-v0')).toBe(false);
      expect(stores.has('unrelated-origin-cache')).toBe(true);
      expect(Array.from(stores.get(PWA_STATIC_CACHE_NAME)?.entries.keys() ?? [])).toEqual([
        `${window.location.origin}/_next/static/chunks/app.js`,
        `${window.location.origin}/offline.html`,
      ]);
    });

    it('handles missing/inactive Service Worker gracefully while cleaning browser StockWise caches', async () => {
      Object.defineProperty(navigator, 'serviceWorker', {
        value: { controller: null, getRegistration: vi.fn().mockResolvedValue(undefined) },
        configurable: true,
      });

      const { stores, cachesApi } = createFakeCacheStorage({
        'stockwise-runtime-stray': [`${window.location.origin}/api/health`],
        'other-app-cache': [`${window.location.origin}/other.js`],
      });
      Object.defineProperty(window, 'caches', { value: cachesApi, configurable: true });

      const result = await clearPwaCachesOnLogout();
      expect(result).toEqual({
        ok: true,
        swCleared: false,
        browserCachesCleared: true,
        swUnavailable: true,
        timedOut: false,
      });
      expect(stores.has('stockwise-runtime-stray')).toBe(false);
      expect(stores.has('other-app-cache')).toBe(true);
    });

    it('reports ok: false with timedOut: true on MessageChannel timeout without falsely reporting success', async () => {
      // SW never replies on port
      Object.defineProperty(navigator, 'serviceWorker', {
        value: { controller: { postMessage: vi.fn() } },
        configurable: true,
      });

      const { cachesApi } = createFakeCacheStorage({
        [PWA_STATIC_CACHE_NAME]: [`${window.location.origin}/offline.html`],
      });
      Object.defineProperty(window, 'caches', { value: cachesApi, configurable: true });

      const result = await clearPwaCachesOnLogout({ timeoutMs: 30 });
      expect(result).toEqual({
        ok: false,
        swCleared: false,
        browserCachesCleared: true,
        swUnavailable: false,
        timedOut: true,
      });
    });

    it('reports ok: false on partial cleanup failure (SW { ok: false } or browser cache delete exception)', async () => {
      // Case 1: SW replies { ok: false }
      Object.defineProperty(navigator, 'serviceWorker', {
        value: {
          controller: {
            postMessage: vi.fn((_msg, ports?: MessagePort[]) => {
              ports?.[0]?.postMessage({ ok: false });
            }),
          },
        },
        configurable: true,
      });

      const okCaches = createFakeCacheStorage({
        [PWA_STATIC_CACHE_NAME]: [`${window.location.origin}/offline.html`],
      });
      Object.defineProperty(window, 'caches', { value: okCaches.cachesApi, configurable: true });

      const swFailResult = await clearPwaCachesOnLogout();
      expect(swFailResult).toEqual({
        ok: false,
        swCleared: false,
        browserCachesCleared: true,
        swUnavailable: false,
        timedOut: false,
      });

      // Case 2: Browser Cache Storage deletion throws
      Object.defineProperty(navigator, 'serviceWorker', {
        value: {
          controller: {
            postMessage: vi.fn((_msg, ports?: MessagePort[]) => {
              ports?.[0]?.postMessage({ ok: true });
            }),
          },
        },
        configurable: true,
      });

      const failCaches = createFakeCacheStorage(
        { 'stockwise-old-v0': [`${window.location.origin}/_next/static/old.js`] },
        { failDelete: true },
      );
      Object.defineProperty(window, 'caches', { value: failCaches.cachesApi, configurable: true });

      const browserFailResult = await clearPwaCachesOnLogout();
      expect(browserFailResult).toEqual({
        ok: false,
        swCleared: true,
        browserCachesCleared: false,
        swUnavailable: false,
        timedOut: false,
      });
    });
  });
});
