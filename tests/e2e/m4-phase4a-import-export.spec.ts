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

test.describe.serial('Milestone 4 Phase 4A - Import & Export foundation', () => {
  test.setTimeout(120_000);

  test.beforeAll(async () => {
    const { url, secretKey } = getLocalSupabaseAdminConfig();
    if (!url || !secretKey) return;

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
          business_name: 'Toko Phase 4A Import E2E',
          default_unit_id: '00000000-0000-4000-8000-000000000101',
          onboarding_step: 5,
          onboarding_completed: true,
          onboarding_completed_at: new Date().toISOString(),
        })
        .eq('id', 1);
    }
  });

  test('redirects an unauthenticated visitor to login', async ({ page }) => {
    const { url, publishableKey, secretKey } = getLocalSupabaseAdminConfig();
    test.skip(!url || !publishableKey || !secretKey, 'Local Supabase environment is required.');

    await page.goto('/id/import-export');
    await expect(page).toHaveURL(/\/id\/login/);
    await expect(page.getByTestId('import-export-workspace')).toHaveCount(0);
  });

  test('gates /import-export by the import_export feature, then pre-checks files locally', async ({
    page,
  }, testInfo) => {
    const { url, publishableKey, secretKey } = getLocalSupabaseAdminConfig();
    test.skip(!url || !publishableKey || !secretKey, 'Local Supabase environment is required.');

    if (testInfo.project.name === 'mobile-chromium') {
      await page.setViewportSize({ width: 360, height: 800 });
    }

    await page.goto('/id/login');
    await page.locator('#login-email').fill(TEST_OWNER_EMAIL);
    await page.locator('#login-password').fill(TEST_OWNER_PASSWORD);
    await page.getByRole('button', { name: 'Masuk' }).click();
    await expect(page).toHaveURL(/\/(id|en)\/dashboard$/);

    const featureSwitch = () => page.getByRole('switch', { name: /Impor & Ekspor Data/i });
    const setFeature = async (enabled: boolean) => {
      await page.goto('/id/settings?tab=modules');
      const current = (await featureSwitch().getAttribute('aria-checked')) === 'true';
      if (current !== enabled) {
        await featureSwitch().click();
        await expect(featureSwitch()).toHaveAttribute('aria-checked', String(enabled));
      }
    };

    await page.goto('/id/settings?tab=modules');
    const initiallyEnabled = (await featureSwitch().getAttribute('aria-checked')) === 'true';

    try {
      // 1. Disabled: direct URL shows the server-rendered card, navigation hides the entry.
      await setFeature(false);
      await page.goto('/id/dashboard');
      await expect(page.getByRole('link', { name: 'Impor & Ekspor' })).toHaveCount(0);
      await page.goto('/id/import-export');
      await expect(page.getByTestId('import-export-feature-disabled')).toBeVisible();
      await expect(page.getByTestId('import-export-workspace')).toHaveCount(0);
      await expect(page.getByTestId('import-file-input')).toHaveCount(0);

      // 2. Enabled: nav entry appears and the workspace renders.
      await setFeature(true);
      await page.goto('/id/dashboard');
      if (testInfo.project.name === 'mobile-chromium') {
        // On phones the navigation lives in a drawer.
        await page.getByRole('button', { name: 'Buka menu navigasi' }).click();
      }
      await expect(page.getByRole('link', { name: 'Impor & Ekspor' }).first()).toBeVisible();
      await page.goto('/id/import-export');
      await expect(page.getByTestId('import-export-workspace')).toBeVisible();
      await expect(page.getByTestId('import-export-feature-disabled')).toHaveCount(0);
      await expect(page.getByTestId('import-type-products')).toBeChecked();
      await expect(page.getByTestId('import-limits')).toContainText('10 MB');

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(overflow).toBe(false);

      // 3. Local, non-authoritative pre-check.
      const input = page.getByTestId('import-file-input');
      const check = page.getByTestId('import-check-button');
      await expect(check).toBeDisabled();

      await input.setInputFiles({
        name: 'produk.csv',
        mimeType: 'application/vnd.ms-excel', // how some Windows browsers label a CSV
        buffer: Buffer.from('sku,nama\nA1,Kopi\n', 'utf8'),
      });
      await check.click();
      await expect(page.getByTestId('import-precheck-ok')).toBeVisible();

      await input.setInputFiles({
        name: 'lama.xls',
        mimeType: 'application/vnd.ms-excel',
        buffer: Buffer.from('anything', 'utf8'),
      });
      await check.click();
      await expect(page.getByTestId('import-precheck-rejected')).toContainText('.xls');

      await input.setInputFiles({
        name: 'palsu.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        buffer: Buffer.from('sku,nama\nA1,Kopi\n', 'utf8'),
      });
      await check.click();
      await expect(page.getByTestId('import-precheck-rejected')).toBeVisible();

      await input.setInputFiles({
        name: 'latin1.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from([0x73, 0x6b, 0x75, 0x0a, 0xe9, 0x0a]),
      });
      await check.click();
      await expect(page.getByTestId('import-precheck-rejected')).toContainText('UTF-8');

      const overflowAfter = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(overflowAfter).toBe(false);

      // 4. English locale renders the same page.
      await page.goto('/en/import-export');
      await expect(page.getByTestId('import-export-workspace')).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Import & Export' }).first()).toBeVisible();
    } finally {
      // Leave the shared local database exactly as found.
      await setFeature(initiallyEnabled);
    }
  });
});
