import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { expect, test } from '@playwright/test';
import { parseEnvFileContent } from '../../scripts/lib/bootstrap-admin.mjs';

const TEST_OWNER_EMAIL = process.env.E2E_OWNER_EMAIL ?? 'e2e-owner@stockwise.local';
const TEST_OWNER_PASSWORD = process.env.E2E_OWNER_PASSWORD ?? 'StockWiseE2E123';
const TEST_OWNER_NAME = 'E2E Owner';

function getLocalSupabaseAdminConfig() {
  const envPath = resolve(process.cwd(), '.env.local');
  const fileEnv = existsSync(envPath) ? parseEnvFileContent(readFileSync(envPath, 'utf8')) : {};
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? fileEnv.NEXT_PUBLIC_SUPABASE_URL ?? '';
  const publishableKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
    fileEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
    '';
  const secretKey = process.env.SUPABASE_SECRET_KEY ?? fileEnv.SUPABASE_SECRET_KEY ?? '';
  return { url, publishableKey, secretKey };
}

test.describe.serial('Milestone 4 Phase 1 — PWA Manifest, Static-Only SW & Logout Cleanup', () => {
  test.setTimeout(90_000);

  test.beforeAll(async () => {
    const { url, secretKey } = getLocalSupabaseAdminConfig();
    if (!url || !secretKey) {
      return;
    }

    const admin = createClient(url, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const { data: existingProfiles } = await admin.from('profiles').select('user_id').limit(1);
    if (!existingProfiles || existingProfiles.length === 0) {
      const { data: created, error: authErr } = await admin.auth.admin.createUser({
        email: TEST_OWNER_EMAIL,
        password: TEST_OWNER_PASSWORD,
        email_confirm: true,
        user_metadata: { full_name: TEST_OWNER_NAME },
      });
      if (authErr || !created.user) {
        throw new Error(`Failed to bootstrap E2E Owner: ${authErr?.message ?? 'unknown'}`);
      }
      await admin.from('profiles').insert({
        user_id: created.user.id,
        full_name: TEST_OWNER_NAME,
        role: 'owner',
        preferred_language: 'id',
      });
    }

    const { data: settings } = await admin
      .from('business_settings')
      .select('onboarding_completed')
      .eq('id', 1)
      .single();

    if (settings && !settings.onboarding_completed) {
      await admin
        .from('business_settings')
        .update({
          business_name: 'Toko Phase 1 PWA E2E',
          default_unit_id: '00000000-0000-4000-8000-000000000101',
          onboarding_step: 5,
          onboarding_completed: true,
          onboarding_completed_at: new Date().toISOString(),
        })
        .eq('id', 1);
    }
  });

  test('serves valid manifest, icons, strict /sw.js headers, and accessible bilingual /offline.html', async ({
    page,
    request,
  }) => {
    const manifestRes = await request.get('/manifest.webmanifest');
    expect(manifestRes.status()).toBe(200);
    const manifestJson = await manifestRes.json();
    expect(manifestJson.name).toBe('StockWise');
    expect(manifestJson.display).toBe('standalone');
    expect(manifestJson.start_url).toBe('/');
    expect(manifestJson.scope).toBe('/');
    expect(manifestJson.icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ src: '/icons/icon-192x192.png', sizes: '192x192' }),
        expect.objectContaining({ src: '/icons/icon-512x512.png', sizes: '512x512' }),
        expect.objectContaining({
          src: '/icons/icon-512x512-maskable.png',
          sizes: '512x512',
          purpose: 'maskable',
        }),
      ]),
    );

    for (const iconPath of [
      '/icons/icon-192x192.png',
      '/icons/icon-512x512.png',
      '/icons/icon-512x512-maskable.png',
    ]) {
      const iconRes = await request.get(iconPath);
      expect(iconRes.status()).toBe(200);
      expect(iconRes.headers()['content-type']).toContain('image/png');
    }

    const swRes = await request.get('/sw.js');
    expect(swRes.status()).toBe(200);
    expect(swRes.headers()['cache-control']).toBe('no-cache, no-store, must-revalidate');
    expect(swRes.headers()['content-type']).toContain('application/javascript');
    expect(swRes.headers()['content-security-policy']).toContain("default-src 'self'");

    await page.setViewportSize({ width: 360, height: 800 });
    const offlineRes = await page.goto('/offline.html');
    expect(offlineRes?.status()).toBe(200);
    await expect(page.locator('html')).toHaveAttribute('lang', 'id');
    await expect(page.locator('section[lang="en"]')).toBeVisible();
    await expect(page.getByText('Koneksi Internet Diperlukan')).toBeVisible();
    await expect(page.getByText('Tidak ada transaksi luring yang diantrekan')).toBeVisible();

    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(hasOverflow).toBe(false);
  });

  test('enforces static-only caching, query-string rejection, cache ownership isolation, offline fallback, locale start_url, and logout cleanup', async ({
    page,
    context,
  }, testInfo) => {
    const { url, publishableKey, secretKey } = getLocalSupabaseAdminConfig();
    test.skip(
      !url || !publishableKey || !secretKey,
      'Local Supabase environment is required for authenticated PWA E2E.',
    );

    if (testInfo.project.name === 'mobile-chromium') {
      await page.setViewportSize({ width: 360, height: 800 });
    }

    // 1. Sign in as Owner
    await page.goto('/id/login');
    await page.locator('#login-email').fill(TEST_OWNER_EMAIL);
    await page.locator('#login-password').fill(TEST_OWNER_PASSWORD);
    await page.getByRole('button', { name: 'Masuk' }).click();
    await expect(page).toHaveURL(/\/(id|en)\/dashboard$/);

    // 2. Verify installed PWA start_url `/` resolves to the Owner's preferred locale dashboard
    await page.goto('/');
    await expect(page).toHaveURL(/\/(id|en)\/dashboard$/);

    // 3. Wait for Service Worker registration & activation
    const swActive = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return false;
      const reg = await navigator.serviceWorker.ready;
      return Boolean(reg.active && reg.active.scriptURL.endsWith('/sw.js'));
    });
    expect(swActive).toBe(true);

    // 4. Navigate authenticated routes & request parameterized static asset (must NOT be cached)
    await page.goto('/id/products');
    await expect(page).toHaveURL(/\/id\/products$/);
    await page.goto('/id/settings?tab=modules');
    await expect(page).toHaveURL(/\/id\/settings\?tab=modules$/);
    await expect(page.getByText('Progressive Web App (PWA)')).toBeVisible();

    await page.evaluate(async () => {
      await fetch('/icons/icon-192x192.png?cb=audit123&jwt=secret');
    });

    // 5. Audit Cache Storage: ONLY approved static no-query paths in stockwise-static-v1
    const cacheSnapshot = await page.evaluate(async () => {
      const keys = await caches.keys();
      const entries: Record<string, string[]> = {};
      for (const key of keys) {
        const cache = await caches.open(key);
        const reqs = await cache.keys();
        entries[key] = reqs.map((r) => r.url);
      }
      return { keys, entries, origin: window.location.origin };
    });

    expect(cacheSnapshot.keys).toContain('stockwise-static-v1');
    const cachedUrls = cacheSnapshot.entries['stockwise-static-v1'] ?? [];
    expect(cachedUrls.length).toBeGreaterThan(0);

    for (const rawUrl of cachedUrls) {
      const parsed = new URL(rawUrl);
      expect(parsed.origin).toBe(cacheSnapshot.origin);
      expect(parsed.search, `Query string entry leaked into Cache Storage: ${rawUrl}`).toBe('');
      const isApproved =
        parsed.pathname === '/offline.html' ||
        parsed.pathname.startsWith('/_next/static/') ||
        parsed.pathname.startsWith('/icons/');
      expect(isApproved, `Forbidden URL found in Cache Storage: ${rawUrl}`).toBe(true);
    }

    // 6. Verify offline fallback page on navigation when offline (zero cached authenticated HTML)
    await context.setOffline(true);
    try {
      await page.goto('/id/dashboard');
      await expect(page.getByText('Koneksi Internet Diperlukan')).toBeVisible();
      await expect(page.getByText('Tidak ada transaksi luring yang diantrekan')).toBeVisible();
    } finally {
      await context.setOffline(false);
    }

    // 7. Reconnect, verify cache ownership isolation & query-string cleanup on logout
    await page.goto('/id/dashboard');
    await expect(page).toHaveURL(/\/id\/dashboard$/);

    await page.evaluate(async () => {
      const obsoleteStockWiseCache = await caches.open('stockwise-obsolete-v0');
      await obsoleteStockWiseCache.put('/api/health', new Response('{"status":"ok"}'));

      const unrelatedAppCache = await caches.open('unrelated-other-app-v1');
      await unrelatedAppCache.put('/other-app/config.json', new Response('{"keep":true}'));

      const staticCache = await caches.open('stockwise-static-v1');
      await staticCache.put('/id/dashboard', new Response('<html>stale</html>'));
      await staticCache.put('/icons/icon-192x192.png?cb=legacy', new Response('png'));
    });

    try {
      await page.getByRole('button', { name: 'Menu Akun' }).click();
      await page.getByRole('menuitem', { name: 'Keluar' }).click();
      await expect(page).toHaveURL(/\/id\/login$/);

      const postLogoutCaches = await page.evaluate(async () => {
        const keys = await caches.keys();
        const staticCache = await caches.open('stockwise-static-v1');
        const staticUrls = (await staticCache.keys()).map((r) => {
          const u = new URL(r.url);
          return `${u.pathname}${u.search}`;
        });
        return { keys, staticUrls };
      });

      // Obsolete StockWise cache deleted, unrelated origin cache preserved
      expect(postLogoutCaches.keys).not.toContain('stockwise-obsolete-v0');
      expect(postLogoutCaches.keys).toContain('unrelated-other-app-v1');
      expect(postLogoutCaches.keys).toContain('stockwise-static-v1');

      // Invalid & query-parameterized entries purged; valid allowlisted offline fallback preserved
      expect(postLogoutCaches.staticUrls).not.toContain('/id/dashboard');
      expect(postLogoutCaches.staticUrls).not.toContain('/icons/icon-192x192.png?cb=legacy');
      expect(postLogoutCaches.staticUrls).toContain('/offline.html');
    } finally {
      await page.evaluate(async () => {
        await caches.delete('unrelated-other-app-v1');
      });
    }
  });
});
