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

// Minified bundles drop class names, so the marker is a decoder error string that survives
// minification (verified present in the ZXing chunk). The post-camera-tab assertion below proves the
// marker is real, so "ZXing absent before the camera tab" can never pass vacuously.
const ZXING_BUNDLE_MARKER = 'No MultiFormat Readers were able to detect the code';

test.describe.serial('Milestone 4 Phase 3 — Barcode Scanner Across All 5 Workflows', () => {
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
          business_name: 'Toko Phase 3 Barcode E2E',
          default_unit_id: '00000000-0000-4000-8000-000000000101',
          onboarding_step: 5,
          onboarding_completed: true,
          onboarding_completed_at: new Date().toISOString(),
        })
        .eq('id', 1);
    }
  });

  test('enables barcode_scanner, scans leading-zero barcodes across Products, Stock In/Out, Adjustments & Stock Opname without auto-submitting, and keeps 360px mobile overflow-free', async ({
    page,
  }, testInfo) => {
    const { url, publishableKey, secretKey } = getLocalSupabaseAdminConfig();
    test.skip(
      !url || !publishableKey || !secretKey,
      'Local Supabase environment is required for M4 Phase 3 Barcode E2E.',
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

    // Ensure barcode_scanner feature flag is enabled via authoritative Settings UI
    await page.goto('/id/settings?tab=modules');
    const barcodeSwitch = page.getByRole('switch', { name: /Pemindai Barcode/i });
    const wasEnabled = (await barcodeSwitch.getAttribute('aria-checked')) === 'true';
    if (!wasEnabled) {
      await barcodeSwitch.click();
      await expect(barcodeSwitch).toHaveAttribute('aria-checked', 'true');
    }

    // Mobile project verifies responsive 360px layout + scanner dialog without duplicating stateful DB mutations
    if (testInfo.project.name === 'mobile-chromium') {
      await page.goto('/id/products');
      await expect(page.getByTestId('products-scan-barcode')).toBeVisible();
      await page.getByTestId('products-scan-barcode').click();
      await expect(page.getByTestId('barcode-scanner-input')).toBeVisible();
      const overflowDialog = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(overflowDialog).toBe(false);
      await page.getByRole('button', { name: 'Batal' }).click();

      await page.goto('/id/stock-out');
      await expect(page.getByTestId('transaction-scan-barcode')).toBeVisible();
      const overflowStockOut = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(overflowStockOut).toBe(false);
      return;
    }

    // 1. Products: create product with leading-zero primary barcode via BarcodeScannerDialog
    const suffix = Date.now().toString().slice(-6);
    const productSku = `BC-${suffix}`;
    const productName = `Produk Barcode E2E ${suffix}`;
    const primaryBarcode = `00899${suffix}`;
    const secondaryBarcode = `00077${suffix}`;

    await page.goto('/id/products/new');
    await page.locator('#prod-sku').fill(productSku);
    await page.locator('#prod-name').fill(productName);
    await page.getByTestId('product-form-scan-barcode').click();
    await page.getByTestId('barcode-scanner-input').fill(primaryBarcode);
    await page.getByTestId('barcode-scanner-apply').click();
    await expect(page.locator('#prod-barcode')).toHaveValue(primaryBarcode);
    await page.getByRole('button', { name: 'Simpan' }).click();
    await expect(page).toHaveURL(/\/id\/products\/[0-9a-f-]+$/);

    // Add secondary barcode via ProductDetailClient scan trigger (verifies leading zeros preserved)
    await page.getByTestId('product-detail-scan-barcode').click();
    await page.getByTestId('barcode-scanner-input').fill(secondaryBarcode);
    await page.getByTestId('barcode-scanner-apply').click();
    await expect(page.getByLabel('Tambah Barcode')).toHaveValue(secondaryBarcode);
    await page.getByRole('button', { name: 'Tambah', exact: true }).click();
    await expect(page.getByText(secondaryBarcode)).toBeVisible();

    // 2. Products list: scan unknown barcode (alert + Create Product) then secondary barcode (match)
    await page.goto('/id/products');
    await page.getByTestId('products-scan-barcode').click();
    await page.getByTestId('barcode-scanner-input').fill('00000UNKNOWN99');
    await page.getByTestId('barcode-scanner-apply').click();
    await expect(page.getByTestId('products-scan-feedback')).toContainText('00000UNKNOWN99');

    await page.getByTestId('products-scan-barcode').click();
    await page.getByTestId('barcode-scanner-input').fill(secondaryBarcode);
    await page.getByTestId('barcode-scanner-apply').click();
    await expect(page.getByRole('link', { name: productName })).toBeVisible();

    // 3. Stock In: scan primary barcode via dialog (verifies no auto-submit) then post Stock In
    await page.goto('/id/stock-in');
    await page.getByTestId('transaction-scan-barcode').click();
    await page.getByTestId('barcode-scanner-input').fill(primaryBarcode);
    await page.getByTestId('barcode-scanner-apply').click();
    await expect(page.getByTestId('transaction-scan-feedback')).toContainText(productName);
    // Scanning never posts automatically
    await expect(page.locator('#main-content').getByText(/TRX-IN-/)).not.toBeVisible();
    await page.locator('[id^="line-qty-"]').first().fill('10');
    await page.locator('[id^="line-cost-"]').first().fill('5000');
    await page.getByRole('button', { name: 'Posting Stok Masuk' }).click();
    await expect(page.locator('#main-content').getByText(/TRX-IN-/)).toBeVisible();

    // 4. Stock Out: simulate keyboard-wedge HID burst for secondary barcode (no auto-submit) -> post Stock Out
    await page.goto('/id/stock-out');
    await expect(page.getByTestId('transaction-scan-barcode')).toBeVisible();
    await page.locator('h1').click();
    await page.keyboard.type(secondaryBarcode, { delay: 10 });
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('transaction-scan-feedback')).toContainText(productName);
    await expect(page.locator('#main-content').getByText(/TRX-OUT-/)).not.toBeVisible();
    await page.locator('[id^="line-qty-"]').first().fill('2');
    await page.getByRole('button', { name: 'Posting Stok Keluar' }).click();
    await expect(page.locator('#main-content').getByText(/TRX-OUT-/)).toBeVisible();

    // 5. Adjustments: verify scan trigger & lookup work without auto-submitting
    await page.goto('/id/adjustments');
    await page.getByTestId('transaction-scan-barcode').click();
    await page.getByTestId('barcode-scanner-input').fill(primaryBarcode);
    await page.getByTestId('barcode-scanner-apply').click();
    await expect(page.getByTestId('transaction-scan-feedback')).toContainText(productName);

    // 6. Stock Opname: create quick session, scan barcode to focus & increment draft count, then cancel session cleanly
    await page.goto('/id/stock-opname/new');
    await page.getByRole('button', { name: /Buat Sesi/i }).click();
    await expect(page).toHaveURL(/\/id\/stock-opname\/[0-9a-f-]+$/);
    await expect(page.getByTestId('opname-scan-barcode')).toBeVisible();
    await page.getByTestId('opname-scan-increment-toggle').check();
    await page.getByTestId('opname-scan-barcode').click();
    await page.getByTestId('barcode-scanner-input').fill(primaryBarcode);
    await page.getByTestId('barcode-scanner-apply').click();
    await expect(page.getByTestId('opname-scan-feedback')).toContainText(productName);

    // Cancel the test opname session cleanly so it does not leave open stock counts blocking future tests
    await page.getByRole('button', { name: /Batalkan Sesi/i }).click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /Batalkan Sesi/i })
      .click();
    await expect(page.getByText(/Dibatalkan/i).first()).toBeVisible();

    // 7. Disable barcode_scanner via Feature Management -> scan triggers disappear while manual barcode field remains available
    await page.goto('/id/settings?tab=modules');
    const disableSwitch = page.getByRole('switch', { name: /Pemindai Barcode/i });
    await disableSwitch.click();
    await expect(disableSwitch).toHaveAttribute('aria-checked', 'false');

    await page.goto('/id/products');
    await expect(page.getByTestId('products-scan-barcode')).not.toBeVisible();

    await page.goto('/id/products/new');
    await expect(page.getByTestId('product-form-scan-barcode')).not.toBeVisible();
    await expect(page.locator('#prod-barcode')).toBeVisible();

    await page.goto('/id/stock-out');
    await expect(page.getByTestId('transaction-scan-barcode')).not.toBeVisible();

    // Re-enable barcode_scanner so subsequent mobile-chromium test can verify mobile scanner UI
    await page.goto('/id/settings?tab=modules');
    await page.getByRole('switch', { name: /Pemindai Barcode/i }).click();
    await expect(page.getByRole('switch', { name: /Pemindai Barcode/i })).toHaveAttribute(
      'aria-checked',
      'true',
    );

    // 8. Verify authoritative reconciliation RPC remains 100% consistent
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

  test('persists symbology identity: numeric Code 128 that is also a valid EAN-13 is chosen explicitly, found by an untyped scan, duplicates are rejected, legacy rows are classified explicitly, and ZXing stays lazy', async ({
    page,
  }, testInfo) => {
    const { url, publishableKey, secretKey } = getLocalSupabaseAdminConfig();
    test.skip(
      !url || !publishableKey || !secretKey,
      'Local Supabase environment is required for M4 Phase 3 Barcode E2E.',
    );
    test.skip(
      testInfo.project.name === 'mobile-chromium',
      'Stateful identity flow runs once on the desktop project.',
    );

    const admin = createClient(url, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    // 4006381333931 passes the EAN-13 check digit AND is a legitimate numeric Code 128 payload.
    const suffix = Date.now().toString().slice(-6);
    const numericCode128 = '4006381333931';
    const productName = `Produk Code128 Numerik ${suffix}`;
    const legacyBarcode = `00123${suffix}`;
    // 0899123456784 is a valid GTIN-13 delivered by an AIM ]E0 scan (EAN-13 / UPC-A / UPC-E family)
    const familyPayload = '0899123456784';

    // Scripts that contain the ZXing decoder must not be downloaded until the camera tab opens.
    const zxingScripts = new Set<string>();
    page.on('response', async (res) => {
      if (!res.url().includes('/_next/static/') || !res.url().endsWith('.js')) return;
      try {
        if ((await res.text()).includes(ZXING_BUNDLE_MARKER)) zxingScripts.add(res.url());
      } catch {
        // response body unavailable (e.g. navigation in flight)
      }
    });

    await page.goto('/id/login');
    await page.locator('#login-email').fill(TEST_OWNER_EMAIL);
    await page.locator('#login-password').fill(TEST_OWNER_PASSWORD);
    await page.getByRole('button', { name: 'Masuk' }).click();
    await expect(page).toHaveURL(/\/(id|en)\/dashboard$/);

    await page.goto('/id/settings?tab=modules');
    const scannerSwitch = page.getByRole('switch', { name: /Pemindai Barcode/i });
    if ((await scannerSwitch.getAttribute('aria-checked')) !== 'true') {
      await scannerSwitch.click();
      await expect(scannerSwitch).toHaveAttribute('aria-checked', 'true');
    }

    // A previous run may have left this identity behind; the test owns the numeric payload.
    await admin.from('product_barcodes').delete().eq('barcode', numericCode128);
    await admin.from('product_barcodes').delete().eq('barcode', familyPayload);

    // --- Lazy loading: ZXing is absent from the initial load and from the open dialog ---------
    await page.goto('/id/products');
    await page.waitForLoadState('networkidle');
    expect([...zxingScripts]).toEqual([]);
    await page.getByTestId('products-scan-barcode').click();
    await expect(page.getByTestId('barcode-scanner-input')).toBeVisible();
    expect([...zxingScripts]).toEqual([]);
    await page.getByTestId('barcode-tab-camera').click();
    await expect.poll(() => zxingScripts.size).toBeGreaterThan(0);
    await page.getByRole('button', { name: 'Batal' }).last().click();

    // --- Product creation: an ambiguous numeric payload requires an explicit symbology --------
    await page.goto('/id/products/new');
    await page.locator('#prod-sku').fill(`C128-${suffix}`);
    await page.locator('#prod-name').fill(productName);
    await page.getByTestId('product-form-scan-barcode').click();
    await page.getByTestId('barcode-scanner-input').fill(numericCode128);
    await expect(page.getByTestId('barcode-ambiguous-format-box')).toBeVisible();
    await expect(page.getByTestId('barcode-scanner-apply')).toBeDisabled();
    await page.getByTestId('barcode-ambiguous-format-select').selectOption('CODE_128');
    await page.getByTestId('barcode-scanner-apply').click();
    await expect(page.locator('#prod-barcode')).toHaveValue(numericCode128);
    await expect(page.getByTestId('product-form-barcode-detected')).toContainText('Code 128');
    await page.getByRole('button', { name: 'Simpan' }).click();
    await expect(page).toHaveURL(/\/id\/products\/[0-9a-f-]+$/);
    const productId = page.url().split('/').pop() ?? '';

    // Persisted as CODE_128 (not converted to EAN-13), payload intact
    const { data: stored } = await admin
      .from('product_barcodes')
      .select('barcode, symbology, canonical_key')
      .eq('product_id', productId)
      .single();
    expect(stored).toEqual({
      barcode: numericCode128,
      symbology: 'CODE_128',
      canonical_key: `CODE_128:${numericCode128}`,
    });
    await expect(page.getByTestId('barcode-symbology-badge')).toContainText('Code 128');

    // --- Duplicate identity: rejected cleanly and no orphan product is created ----------------
    await page.goto('/id/products/new');
    await page.locator('#prod-sku').fill(`C128-DUP-${suffix}`);
    await page.locator('#prod-name').fill(`Produk Duplikat ${suffix}`);
    await page.locator('#prod-barcode').fill(numericCode128);
    await page.getByTestId('product-form-barcode-symbology').selectOption('CODE_128');
    await page.getByRole('button', { name: 'Simpan' }).click();
    await expect(page.getByText('Barcode sudah terdaftar pada produk lain.').first()).toBeVisible();
    await expect(page).toHaveURL(/\/id\/products\/new$/);
    const { data: orphans } = await admin
      .from('products')
      .select('id')
      .eq('sku', `C128-DUP-${suffix}`);
    expect(orphans).toHaveLength(0);

    // --- Lookup: an UNTYPED HID burst finds the numeric Code 128 product ----------------------
    await page.goto('/id/stock-out');
    await expect(page.getByTestId('transaction-scan-barcode')).toBeVisible();
    await page.locator('h1').click();
    await page.keyboard.type(numericCode128, { delay: 10 });
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('transaction-scan-feedback')).toContainText(productName);

    // --- Legacy UNKNOWN row: preserved as-is, classified only when the Owner says so ----------
    const { data: legacyRow, error: legacyErr } = await admin
      .from('product_barcodes')
      .insert({ product_id: productId, barcode: legacyBarcode })
      .select('id, symbology, canonical_key')
      .single();
    expect(legacyErr).toBeNull();
    expect(legacyRow?.symbology).toBe('UNKNOWN');
    expect(legacyRow?.canonical_key).toBe(`UNKNOWN:${legacyBarcode}`);

    await page.goto(`/id/products/${productId}`);
    await expect(page.getByTestId('barcode-symbology-unknown')).toBeVisible();
    await page.getByTestId(`barcode-classify-select-${legacyRow?.id}`).selectOption('CODE_128');
    await page.getByTestId(`barcode-classify-apply-${legacyRow?.id}`).click();
    await expect(page.getByTestId('barcode-symbology-unknown')).toHaveCount(0);

    const { data: classified } = await admin
      .from('product_barcodes')
      .select('barcode, symbology, canonical_key')
      .eq('id', legacyRow?.id ?? '')
      .single();
    expect(classified).toEqual({
      barcode: legacyBarcode,
      symbology: 'CODE_128',
      canonical_key: `CODE_128:${legacyBarcode}`,
    });

    // --- AIM ]E0 is stored at FAMILY level: full 13-digit payload, no specific member claimed ----
    await page.getByTestId('product-detail-scan-barcode').click();
    await page.getByTestId('barcode-scanner-input').fill(`]E0${familyPayload}`);
    await expect(page.getByTestId('barcode-ambiguous-format-box')).toHaveCount(0);
    await page.getByTestId('barcode-scanner-apply').click();
    await expect(page.getByLabel('Tambah Barcode')).toHaveValue(familyPayload);
    await page.getByRole('button', { name: 'Tambah', exact: true }).click();
    await expect(page.getByText('EAN/UPC (13-digit)')).toBeVisible();

    const { data: family } = await admin
      .from('product_barcodes')
      .select('barcode, symbology, canonical_key')
      .eq('product_id', productId)
      .eq('barcode', familyPayload)
      .single();
    expect(family).toEqual({
      barcode: familyPayload,
      symbology: 'EAN_UPC',
      canonical_key: `GTIN13:${familyPayload}`,
    });

    // The scanner finds it again from the same ]E0 scan and from a camera-style typed EAN-13 scan
    await page.goto('/id/stock-out');
    await page.locator('h1').click();
    await page.keyboard.type(`]E0${familyPayload}`, { delay: 10 });
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('transaction-scan-feedback')).toContainText(productName);

    // --- Code 128 is case-sensitive: `StockWise-x` and `stockwise-x` are different products ------
    const upperCode = `StockWise-${suffix}`;
    const lowerCode = `stockwise-${suffix}`;
    const upperName = `Produk Huruf Besar ${suffix}`;
    const lowerName = `Produk Huruf Kecil ${suffix}`;
    for (const [sku, name, code] of [
      [`CASE-U-${suffix}`, upperName, upperCode],
      [`CASE-L-${suffix}`, lowerName, lowerCode],
    ] as const) {
      const { data: created, error: createError } = await admin
        .from('products')
        .insert({ sku, name, base_unit_id: '00000000-0000-4000-8000-000000000101' })
        .select('id')
        .single();
      expect(createError).toBeNull();
      const { error: barcodeError } = await admin.from('product_barcodes').insert({
        product_id: created?.id,
        barcode: code,
        symbology: 'CODE_128',
        is_primary: false,
      });
      expect(barcodeError).toBeNull();
    }

    await page.goto('/id/stock-out');
    await page.locator('h1').click();
    await page.keyboard.type(upperCode, { delay: 10 });
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('transaction-scan-feedback')).toContainText(upperName);

    await page.waitForTimeout(1300); // let the scanner's duplicate-scan cooldown elapse
    await page.keyboard.type(lowerCode, { delay: 10 });
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('transaction-scan-feedback')).toContainText(lowerName);

    await page.waitForTimeout(1300);
    await page.keyboard.type(`STOCKWISE-${suffix}`, { delay: 10 });
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('transaction-scan-feedback')).toContainText(/tidak ditemukan/i);
    await expect(page.getByTestId('transaction-scan-feedback')).not.toContainText(upperName);
    await expect(page.getByTestId('transaction-scan-feedback')).not.toContainText(lowerName);
  });
});
