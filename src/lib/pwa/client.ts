'use client';

import {
  PWA_CLEAR_CACHES_MESSAGE,
  PWA_STATIC_CACHE_NAME,
  isApprovedStaticCacheUrl,
  isStockWiseCacheName,
} from './cache-policy';

const SW_SCRIPT_URL = '/sw.js';
const SW_CLEANUP_TIMEOUT_MS = 1000;

export interface PwaLogoutCleanupResult {
  ok: boolean;
  swCleared: boolean;
  browserCachesCleared: boolean;
  swUnavailable: boolean;
  timedOut: boolean;
}

export interface PwaLogoutCleanupOptions {
  timeoutMs?: number;
}

export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !window.isSecureContext || !('serviceWorker' in navigator)) {
    return null;
  }

  try {
    const registration = await navigator.serviceWorker.register(SW_SCRIPT_URL, {
      scope: '/',
      updateViaCache: 'none',
    });
    return registration;
  } catch {
    return null;
  }
}

async function postClearMessageToWorker(
  worker: ServiceWorker,
  timeoutMs: number,
): Promise<{ ok: boolean; timedOut: boolean }> {
  if (typeof MessageChannel === 'undefined') {
    try {
      worker.postMessage({ type: PWA_CLEAR_CACHES_MESSAGE });
    } catch {
      // Fall through with unverified SW acknowledgement.
    }
    return { ok: false, timedOut: false };
  }

  return new Promise<{ ok: boolean; timedOut: boolean }>((resolve) => {
    const channel = new MessageChannel();
    let settled = false;

    const finish = (result: { ok: boolean; timedOut: boolean }) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        channel.port1.close();
      } catch {
        // Ignore port close errors.
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, timedOut: true });
    }, timeoutMs);

    channel.port1.onmessage = (event: MessageEvent) => {
      const ackOk =
        typeof event.data === 'object' &&
        event.data !== null &&
        (event.data as { ok?: unknown }).ok === true;
      finish({ ok: ackOk, timedOut: false });
    };

    channel.port1.onmessageerror = () => {
      finish({ ok: false, timedOut: false });
    };

    try {
      worker.postMessage({ type: PWA_CLEAR_CACHES_MESSAGE }, [channel.port2]);
    } catch {
      finish({ ok: false, timedOut: false });
    }
  });
}

/**
 * Purges obsolete StockWise-owned caches (`stockwise-*`) and any non-allowlisted or
 * query-parameterized entries inside `stockwise-static-v1` on logout, while preserving
 * unrelated origin caches belonging to other applications.
 *
 * Returns an explicit structured result so callers can distinguish verified cleanup from
 * partial/failed/timed-out cleanup without blocking or reversing authentication logout.
 */
export async function clearPwaCachesOnLogout(
  options?: PwaLogoutCleanupOptions,
): Promise<PwaLogoutCleanupResult> {
  if (typeof window === 'undefined') {
    return {
      ok: true,
      swCleared: false,
      browserCachesCleared: true,
      swUnavailable: true,
      timedOut: false,
    };
  }

  const timeoutMs = options?.timeoutMs ?? SW_CLEANUP_TIMEOUT_MS;
  let swCleared = false;
  let swUnavailable = true;
  let timedOut = false;

  try {
    if ('serviceWorker' in navigator && navigator.serviceWorker) {
      let targetWorker: ServiceWorker | null = navigator.serviceWorker.controller ?? null;
      if (!targetWorker && typeof navigator.serviceWorker.getRegistration === 'function') {
        const reg = await navigator.serviceWorker.getRegistration('/');
        targetWorker = reg?.active ?? null;
      }

      if (targetWorker) {
        swUnavailable = false;
        const swRes = await postClearMessageToWorker(targetWorker, timeoutMs);
        swCleared = swRes.ok;
        timedOut = swRes.timedOut;
      }
    }
  } catch {
    swUnavailable = false;
    swCleared = false;
  }

  let browserCachesCleared = false;
  try {
    if ('caches' in window && typeof window.caches?.keys === 'function') {
      const cacheNames = await window.caches.keys();
      await Promise.all(
        cacheNames.map(async (cacheName) => {
          // Only manage caches explicitly owned by StockWise; preserve unrelated origin caches.
          if (!isStockWiseCacheName(cacheName)) {
            return;
          }

          if (cacheName !== PWA_STATIC_CACHE_NAME) {
            await window.caches.delete(cacheName);
            return;
          }

          const cache = await window.caches.open(cacheName);
          const requests = await cache.keys();
          await Promise.all(
            requests.map(async (req) => {
              if (!isApprovedStaticCacheUrl(req.url, window.location.origin)) {
                await cache.delete(req);
              }
            }),
          );
        }),
      );
      browserCachesCleared = true;
    } else {
      // Cache Storage API is unavailable in this browser/context; no browser cache to purge.
      browserCachesCleared = true;
    }
  } catch {
    browserCachesCleared = false;
  }

  const ok = browserCachesCleared && (swUnavailable ? true : swCleared);
  return {
    ok,
    swCleared,
    browserCachesCleared,
    swUnavailable,
    timedOut,
  };
}
