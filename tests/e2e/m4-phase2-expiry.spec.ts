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

function getJakartaDateOffsetIso(daysOffset: number): string {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const y = Number(parts.find((p) => p.type === 'year')?.value ?? '2026');
  const m = Number(parts.find((p) => p.type === 'month')?.value ?? '12');
  const d = Number(parts.find((p) => p.type === 'day')?.value ?? '14');
  const target = new Date(Date.UTC(y, m - 1, d + daysOffset));
  return target.toISOString().slice(0, 10);
}

test.describe.serial('Milestone 4 Phase 2 — Expiry Alerts, FEFO Guard & Guided Disposal', () => {
  test.setTimeout(120_000);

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
          business_name: 'Toko Phase 2 Expiry E2E',
          default_unit_id: '00000000-0000-4000-8000-000000000101',
          onboarding_step: 5,
          onboarding_completed: true,
          onboarding_completed_at: new Date().toISOString(),
        })
        .eq('id', 1);
    }
  });

  test('enforces /expiry feature guard, displays batch buckets & Dashboard widget, blocks normal sale of expired batch, and posts guided expired disposal', async ({
    page,
  }, testInfo) => {
    const { url, publishableKey, secretKey } = getLocalSupabaseAdminConfig();
    test.skip(
      !url || !publishableKey || !secretKey,
      'Local Supabase environment is required for M4 Phase 2 Expiry E2E.',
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

    // Mobile project verifies responsive 360px layout, exclusive tabs, disposal dialog validation,
    // and expired batch selector restrictions without duplicating stateful DB mutations
    if (testInfo.project.name === 'mobile-chromium') {
      await page.goto('/id/expiry');
      const overflowExpiry = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(overflowExpiry).toBe(false);

      // If an expired batch exists in the DB, open the mobile disposal dialog on 360px and verify
      // client-side validation & clean close without mutating the database
      const disposeBtn = page.locator('[data-testid^="dispose-batch-mobile-"]').first();
      if ((await disposeBtn.count()) > 0) {
        await disposeBtn.click();
        await expect(page.getByTestId('confirm-expired-disposal')).toBeVisible();
        const qtyInput = page.locator('#expiry-disposal-qty');
        await qtyInput.fill('999999');
        await page.getByTestId('confirm-expired-disposal').click();
        await expect(page.getByTestId('expiry-disposal-error')).toBeVisible();
        await page.getByRole('button', { name: 'Batal' }).click();
      }

      // Verify /id/stock-out?reason=expired on 360px rejects Automatic FEFO and enforces explicit batch selection
      await page.goto('/id/stock-out?reason=expired');
      const overflowStockOut = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(overflowStockOut).toBe(false);
      await expect(page.locator('#tx-reason')).toHaveValue('expired');
      await expect(page.getByText(/Alokasi FEFO otomatis/i)).not.toBeVisible();
      return;
    }

    // 1. Verify feature disabled state on /id/expiry first (when no active expiry stock blocks disabling)
    await page.goto('/id/settings?tab=modules');
    const expirySwitch = page.getByRole('switch', { name: /Pelacakan Kedaluwarsa/i });
    const wasEnabled = (await expirySwitch.getAttribute('aria-checked')) === 'true';

    if (!wasEnabled) {
      await page.goto('/id/expiry');
      await expect(page.getByTestId('expiry-page-feature-disabled')).toBeVisible();

      // Enable expiry_tracking via authoritative RPC switch
      await page.goto('/id/settings?tab=modules');
      await page.getByRole('switch', { name: /Pelacakan Kedaluwarsa/i }).click();
      await expect(page.getByRole('switch', { name: /Pelacakan Kedaluwarsa/i })).toHaveAttribute(
        'aria-checked',
        'true',
      );
    }

    // 2. Verify Expiry Alerts navigation link is visible when enabled
    await page.goto('/id/dashboard');
    await expect(page.getByTestId('dashboard-expiry-widget')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Peringatan Kedaluwarsa' }).first()).toBeVisible();

    // 3. Create an expiry-tracked product & Stock In 2 batches (1 expired, 1 due in 5 days)
    const skuSuffix = Date.now().toString().slice(-6);
    const productSku = `EXP-${skuSuffix}`;
    const productName = `Susu Segar E2E ${skuSuffix}`;
    const expiredBatchNo = `B-EXP-${skuSuffix}`;
    const soonBatchNo = `B-SOON-${skuSuffix}`;
    const expiredDateIso = getJakartaDateOffsetIso(-2);
    const soonDateIso = getJakartaDateOffsetIso(5);

    await page.goto('/id/products/new');
    await page.locator('#prod-sku').fill(productSku);
    await page.locator('#prod-name').fill(productName);
    await page.locator('#prod-tracks-expiry').check();
    await page.getByRole('button', { name: 'Simpan' }).click();
    await expect(page).toHaveURL(/\/id\/products\/[0-9a-f-]+$/);

    // Stock In Batch 1 (Expired: 2 days ago, qty 5, cost 10000)
    await page.goto('/id/stock-in');
    await page.locator('[id^="line-product-"]').first().click();
    await page.getByPlaceholder(/Ketik nama produk/i).fill(productSku);
    await page.getByRole('option', { name: new RegExp(productName) }).click();
    await page.locator('[id^="line-qty-"]').first().fill('5');
    await page.locator('[id^="line-cost-"]').first().fill('10000');
    await page.locator('[id^="line-batch-no-"]').first().fill(expiredBatchNo);
    await page.locator('[id^="line-exp-"]').first().fill(expiredDateIso);
    await page.getByRole('button', { name: 'Posting Stok Masuk' }).click();
    const postedAlert = page.locator('#main-content').getByText(/TRX-IN-/);
    await expect(postedAlert).toBeVisible();
    const firstTxText = await postedAlert.textContent();

    // Stock In Batch 2 (Due in 5 days, qty 10, cost 12000)
    await page.locator('[id^="line-product-"]').first().click();
    await page.getByPlaceholder(/Ketik nama produk/i).fill(productSku);
    await page.getByRole('option', { name: new RegExp(productName) }).click();
    await page.locator('[id^="line-qty-"]').first().fill('10');
    await page.locator('[id^="line-cost-"]').first().fill('12000');
    await page.locator('[id^="line-batch-no-"]').first().fill(soonBatchNo);
    await page.locator('[id^="line-exp-"]').first().fill(soonDateIso);
    await page.getByRole('button', { name: 'Posting Stok Masuk' }).click();
    await expect(postedAlert).toBeVisible();
    await expect(postedAlert).not.toHaveText(firstTxText ?? '');

    // 4. Verify Dashboard expiry widget displays both urgent batches
    await page.goto('/id/dashboard');
    const widget = page.getByTestId('dashboard-expiry-widget');
    await expect(widget).toContainText(expiredBatchNo);
    await expect(widget).toContainText(soonBatchNo);

    // 5. Verify /id/expiry displays both batches with exact batch quantities & filters
    await page.goto('/id/expiry');
    await expect(page.getByTestId(`expiry-row-${expiredBatchNo}`)).toContainText('5');
    await expect(page.getByTestId(`expiry-row-${soonBatchNo}`)).toContainText('10');

    await page.getByTestId('expiry-tab-expired').click();
    await expect(page.getByTestId(`expiry-row-${expiredBatchNo}`)).toBeVisible();
    await expect(page.getByTestId(`expiry-row-${soonBatchNo}`)).not.toBeVisible();

    await page.getByTestId('expiry-tab-due_7d').click();
    await expect(page.getByTestId(`expiry-row-${soonBatchNo}`)).toBeVisible();
    await expect(page.getByTestId(`expiry-row-${expiredBatchNo}`)).not.toBeVisible();

    // Exclusive bucket guarantee: 5-day batch appears ONLY in due_7d (2-7 days), NOT in due_14d or due_30d
    await page.getByTestId('expiry-tab-due_14d').click();
    await expect(page.getByTestId(`expiry-row-${soonBatchNo}`)).not.toBeVisible();
    await page.getByTestId('expiry-tab-due_30d').click();
    await expect(page.getByTestId(`expiry-row-${soonBatchNo}`)).not.toBeVisible();

    await page.getByTestId('expiry-tab-all').click();

    // 5b. Verify URL prefill of a non-expired batch with reason=expired is rejected server-side
    const soonBatchLink = await page
      .getByTestId(`expiry-row-${soonBatchNo}`)
      .locator('a[href*="?batch="]')
      .first()
      .getAttribute('href');
    const soonBatchUrl = new URL(soonBatchLink ?? '', 'http://localhost');
    const soonProductId = soonBatchUrl.pathname.split('/').pop() ?? '';
    const soonBatchId = soonBatchUrl.searchParams.get('batch') ?? '';
    expect(soonProductId).toBeTruthy();
    expect(soonBatchId).toBeTruthy();

    await page.goto(
      `/id/stock-out?productId=${soonProductId}&batchId=${soonBatchId}&reason=expired&qty=2`,
    );
    await expect(page.getByTestId('stock-out-prefill-rejected')).toBeVisible();
    const expiredSelect = page.getByTestId('expired-disposal-batch-select');
    await expect(expiredSelect).toBeVisible();
    const expiredSelectOptions = await expiredSelect.locator('option').allTextContents();
    expect(expiredSelectOptions.some((o) => o.includes(expiredBatchNo))).toBe(true);
    expect(expiredSelectOptions.some((o) => o.includes(soonBatchNo))).toBe(false);
    expect(expiredSelectOptions.some((o) => /FEFO/i.test(o))).toBe(false);

    // 6. Verify ordinary Stock Out (`sale`) rejects consuming expired stock (only 10 non-expired eligible)
    await page.goto('/id/stock-out');
    await page.locator('[id^="line-product-"]').first().click();
    await page.getByPlaceholder(/Ketik nama produk/i).fill(productSku);
    await page.getByRole('option', { name: new RegExp(productName) }).click();
    await page.locator('[id^="line-qty-"]').first().fill('12');
    await page.getByRole('button', { name: 'Posting Stok Keluar' }).click();
    await expect(page.getByText(/tidak mencukupi|kedaluwarsa/i).first()).toBeVisible();

    // 7. Verify 360px mobile disposal dialog validation before executing Guided Expired Disposal
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto('/id/expiry');
    await expect(page.getByTestId(`dispose-batch-mobile-${expiredBatchNo}`)).toBeVisible();
    await page.getByTestId(`dispose-batch-mobile-${expiredBatchNo}`).click();
    await page.locator('#expiry-disposal-qty').fill('99');
    await page.getByTestId('confirm-expired-disposal').click();
    await expect(page.getByTestId('expiry-disposal-error')).toBeVisible();
    const mobileDialogOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(mobileDialogOverflow).toBe(false);
    await page.getByRole('button', { name: 'Batal' }).click();
    await page.setViewportSize({ width: 1280, height: 800 });

    // Execute Guided Expired Disposal directly from /id/expiry for expiredBatchNo (qty 5)
    await page.getByTestId(`dispose-batch-${expiredBatchNo}`).click();
    await page.locator('#expiry-disposal-notes').fill('Pembuangan E2E Phase 2');
    await page.getByTestId('confirm-expired-disposal').click();

    await expect(page.getByTestId('expiry-disposal-success')).toContainText(/TRX-OUT-/);
    await expect(page.getByTestId(`expiry-row-${expiredBatchNo}`)).not.toBeVisible();
    await expect(page.getByTestId(`expiry-row-${soonBatchNo}`)).toBeVisible();

    // 8. Verify authoritative ledger reconciliation as the authenticated Owner via PostgreSQL RPC
    const ownerClient = createClient(url, publishableKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { error: signInErr } = await ownerClient.auth.signInWithPassword({
      email: TEST_OWNER_EMAIL,
      password: TEST_OWNER_PASSWORD,
    });
    expect(signInErr).toBeNull();
    const { data: recon, error: reconErr } = await ownerClient.rpc(
      'rpc_reconcile_inventory_balance',
    );
    expect(reconErr).toBeNull();
    expect((recon as { is_consistent?: boolean })?.is_consistent).toBe(true);
  });
});
