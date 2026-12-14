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

test.describe
  .serial('Milestone 4 Phase 0 — Feature Management, Expiry Guard & Responsive Shell', () => {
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

    // Ensure onboarding is completed so /settings and /reports are directly reachable
    const { data: settings } = await admin
      .from('business_settings')
      .select('onboarding_completed')
      .eq('id', 1)
      .single();

    if (settings && !settings.onboarding_completed) {
      await admin
        .from('business_settings')
        .update({
          business_name: 'Toko Phase 0 E2E',
          default_unit_id: '00000000-0000-4000-8000-000000000101',
          onboarding_step: 5,
          onboarding_completed: true,
          onboarding_completed_at: new Date().toISOString(),
        })
        .eq('id', 1);
    }
  });

  test('verifies Feature Management toggles via PostgreSQL RPC, direct expiry report guard, and 360px layout', async ({
    page,
    browserName,
  }, testInfo) => {
    const { url, publishableKey, secretKey } = getLocalSupabaseAdminConfig();
    test.skip(
      !url || !publishableKey || !secretKey,
      'Local Supabase environment is required for M4 Phase 0 E2E.',
    );

    if (testInfo.project.name === 'mobile-chromium') {
      await page.setViewportSize({ width: 360, height: 800 });
    }

    // Sign in as Owner
    await page.goto('/id/login');
    await page.locator('#login-email').fill(TEST_OWNER_EMAIL);
    await page.locator('#login-password').fill(TEST_OWNER_PASSWORD);
    await page.getByRole('button', { name: 'Masuk' }).click();
    await expect(page).toHaveURL(/\/(id|en)\/dashboard$/);

    // Open Settings -> Feature Management tab
    await page.goto('/id/settings?tab=modules');
    await expect(page.getByText('Core Inventory')).toBeVisible();
    await expect(page.getByText('Selalu Aktif')).toBeVisible();
    await expect(page.getByText('Progressive Web App (PWA)')).toBeVisible();
    await expect(page.getByText('Segera Hadir — Tahap 1')).toBeVisible();

    // Verify no horizontal overflow at current viewport (desktop & explicit 360px mobile)
    const overflowSettings = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(overflowSettings).toBe(false);

    // Run stateful DB toggle assertions once on desktop-chromium
    if (testInfo.project.name === 'desktop-chromium' && browserName === 'chromium') {
      const barcodeSwitch = page.getByRole('switch', { name: /Pemindai Barcode/i });
      const initialBarcodeState = await barcodeSwitch.getAttribute('aria-checked');
      const expectedNextState = initialBarcodeState === 'true' ? 'false' : 'true';

      await barcodeSwitch.click();
      await expect(barcodeSwitch).toHaveAttribute('aria-checked', expectedNextState);

      // Reload to verify DB persistence via rpc_set_feature_enabled
      await page.reload();
      await expect(page.getByRole('switch', { name: /Pemindai Barcode/i })).toHaveAttribute(
        'aria-checked',
        expectedNextState,
      );

      // Restore barcode_scanner back to initial state
      await page.getByRole('switch', { name: /Pemindai Barcode/i }).click();
      await expect(page.getByRole('switch', { name: /Pemindai Barcode/i })).toHaveAttribute(
        'aria-checked',
        initialBarcodeState ?? 'false',
      );

      // Check expiry_tracking toggle / dependency block / direct /reports?report=expiry guard
      const expirySwitch = page.getByRole('switch', { name: /Pelacakan Kedaluwarsa/i });
      const expiryChecked = await expirySwitch.getAttribute('aria-checked');
      if (expiryChecked === 'false') {
        await page.goto('/id/reports?report=expiry');
        await expect(page.getByTestId('expiry-report-feature-disabled')).toBeVisible();
        await expect(page.getByText('Laporan Kedaluwarsa Tidak Aktif')).toBeVisible();
      } else {
        // Attempt disabling expiry_tracking: either succeeds (no active expiry stock) or blocks with dependency alert
        await expirySwitch.click();
        const blockedAlert = page.getByTestId('feature-toggle-error');
        const becameDisabled = await expirySwitch
          .getAttribute('aria-checked')
          .then((v) => v === 'false');
        if (becameDisabled) {
          await page.goto('/id/reports?report=expiry');
          await expect(page.getByTestId('expiry-report-feature-disabled')).toBeVisible();
          await page.goto('/id/settings?tab=modules');
          await page.getByRole('switch', { name: /Pelacakan Kedaluwarsa/i }).click();
          await expect(
            page.getByRole('switch', { name: /Pelacakan Kedaluwarsa/i }),
          ).toHaveAttribute('aria-checked', 'true');
        } else {
          await expect(blockedAlert).toBeVisible();
          await expect(expirySwitch).toHaveAttribute('aria-checked', 'true');
        }
      }
    }
  });
});
