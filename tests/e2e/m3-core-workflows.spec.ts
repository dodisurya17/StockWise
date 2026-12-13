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

test.describe.serial('Milestone 3 Core UI & Business Workflows E2E', () => {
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

      const { error: profErr } = await admin.from('profiles').insert({
        user_id: created.user.id,
        full_name: TEST_OWNER_NAME,
        role: 'owner',
        preferred_language: 'id',
      });

      if (profErr) {
        throw new Error(`Failed to insert E2E Owner profile: ${profErr.message}`);
      }
    }
  });

  test('executes auth, 5-step onboarding, master data, transactions, reversal, stock opname, dashboard, reports, language switch, and mobile viewport checks', async ({
    page,
    browserName,
  }, testInfo) => {
    const { url, publishableKey, secretKey } = getLocalSupabaseAdminConfig();
    test.skip(
      !url || !publishableKey || !secretKey,
      'Local Supabase environment is required for full E2E run.',
    );
    // Run the stateful serial business-data flow on desktop-chromium; mobile-chromium checks responsive shell/overflow
    test.skip(
      testInfo.project.name !== 'desktop-chromium' && browserName === 'chromium',
      'Stateful serial DB workflow runs once on desktop-chromium.',
    );

    // 1. Auth: invalid password rejected, valid Owner signs in
    await page.goto('/id/login');
    await page.locator('#login-email').fill(TEST_OWNER_EMAIL);
    await page.locator('#login-password').fill('WrongPassword99');
    await page.getByRole('button', { name: 'Masuk' }).click();
    await expect(page.getByText('Email atau kata sandi tidak valid.')).toBeVisible();

    await page.locator('#login-password').fill(TEST_OWNER_PASSWORD);
    await page.getByRole('button', { name: 'Masuk' }).click();
    await expect(page).toHaveURL(/\/id\/(setup|dashboard)$/);

    // 2. Onboarding (if fresh DB, complete all 5 steps + verify resume after reload)
    if (page.url().endsWith('/setup')) {
      await page.getByLabel('Nama Usaha').fill('Toko Sembako Nusantara');
      await page.getByRole('button', { name: 'Lanjut' }).click();
      await expect(page.getByText('Langkah 2 dari 5')).toBeVisible();

      // Reload mid-wizard to verify persisted resume
      await page.reload();
      await expect(page.getByText('Langkah 2 dari 5')).toBeVisible();

      await page.getByRole('button', { name: 'Lanjut' }).click();
      await expect(page.getByText('Langkah 3 dari 5')).toBeVisible();

      // Default unit preselects Piece (pcs)
      await expect(page.getByLabel('Satuan Dasar Default')).not.toHaveValue('');
      await page.getByLabel('Satuan Dasar Default').selectOption({ label: 'Piece (pcs)' });
      await page.getByRole('button', { name: 'Lanjut' }).click();
      await expect(page.getByText('Langkah 4 dari 5')).toBeVisible();

      await page.getByRole('button', { name: 'Lanjut' }).click();
      await expect(page.getByText('Langkah 5 dari 5')).toBeVisible();
      await page.getByRole('button', { name: 'Selesaikan Penyiapan' }).click();
      await expect(page).toHaveURL(/\/id\/dashboard$/);
    }

    // 3. Create Category & Supplier
    await page.goto('/id/categories');
    await page.getByRole('button', { name: 'Tambah Kategori' }).first().click();
    await page.getByLabel('Nama Kategori').fill('Minuman E2E');
    await page.getByRole('button', { name: 'Simpan' }).click();
    await expect(page.getByText('Minuman E2E').first()).toBeVisible();

    await page.goto('/id/suppliers');
    await page.getByRole('button', { name: 'Tambah Pemasok' }).first().click();
    await page.getByLabel('Nama Pemasok').fill('PT Distribusi E2E');
    await page.getByRole('button', { name: 'Simpan' }).click();
    await expect(page.getByText('PT Distribusi E2E').first()).toBeVisible();

    // 4. Create Product (default unit preselected) + Barcode + Unit Conversion + Opening Stock
    await page.goto('/id/products/new');
    await expect(page.getByLabel('Satuan Dasar')).not.toHaveValue('');
    await page.getByLabel('Nama Produk').fill('Air Mineral 600ml E2E');
    await page.getByLabel('SKU').fill('E2E-WATER-001');
    await page.getByLabel('Barcode Utama').fill('0899123456789');
    await page.getByLabel('Batas Stok Minimum').fill('5');
    await page.getByRole('button', { name: 'Simpan' }).click();
    await expect(page).toHaveURL(/\/id\/products\/[0-9a-f-]+$/);
    await expect(page.getByText('0899123456789')).toBeVisible();

    // Add unit conversion: 1 Box = 12 pcs
    await page.getByLabel('Dari Satuan').selectOption({ label: 'Box (box)' });
    await page.getByLabel('Faktor Konversi ke Satuan Dasar').fill('12');
    await page.getByRole('button', { name: 'Tambah Konversi' }).click();
    await expect(page.getByText(/1 Box \(box\) = 12 pcs/)).toBeVisible();

    // Record Opening Stock: 10 pcs @ 2500
    await page.getByRole('button', { name: 'Catat Stok Awal' }).click();
    await page.locator('#opening-qty').fill('10');
    await page.locator('#opening-cost').fill('2500');
    await page.getByRole('button', { name: 'Posting Stok Awal' }).click();
    await expect(page.getByText('10 pcs').first()).toBeVisible();

    // 4b. Verify Opening Stock availability returns after reversing an Opening Stock transaction
    await page.goto('/id/products/new');
    await page.getByLabel('Nama Produk').fill('Produk Uji Reversal Opening');
    await page.getByLabel('SKU').fill('E2E-OPN-REV-001');
    await page.getByRole('button', { name: 'Simpan' }).click();
    await expect(page).toHaveURL(/\/id\/products\/[0-9a-f-]+$/);
    const revOpeningProductUrl = page.url();

    await page.getByRole('button', { name: 'Catat Stok Awal' }).click();
    await page.locator('#opening-qty').fill('5');
    await page.locator('#opening-cost').fill('1000');
    await page.getByRole('button', { name: 'Posting Stok Awal' }).click();
    await expect(page.getByText('5 pcs').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Catat Stok Awal' })).toHaveCount(0);

    // Reverse that Opening Stock via Stock History
    await page.goto('/id/stock-history');
    await page
      .getByRole('link', { name: /^TRX-OPN-/ })
      .first()
      .click();
    await expect(page).toHaveURL(/\/id\/stock-history\/[0-9a-f-]+$/);
    await page.getByRole('button', { name: 'Reverse Transaksi (Penuh)' }).click();
    await page.getByLabel('Alasan Reversal').fill('Uji koreksi stok awal');
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Reverse Transaksi (Penuh)' })
      .click();
    await expect(page.getByText(/Reversal dari transaksi/)).toBeVisible();

    // Return to product detail -> "Catat Stok Awal" MUST be available again
    await page.goto(revOpeningProductUrl);
    await expect(page.getByRole('button', { name: 'Catat Stok Awal' })).toBeVisible();

    // 5. Stock In: 1 Box (= 12 pcs) @ 3000/pcs -> balance becomes 22 pcs
    await page.goto('/id/stock-in');
    await page.locator('button[id^="line-product-"]').first().click();
    await page.getByRole('option', { name: /Air Mineral 600ml E2E/ }).click();
    await page.locator('input[id^="line-qty-"]').fill('1');
    await page.locator('select[id^="line-unit-"]').selectOption({ label: 'Box (box) · ×12' });
    await page.locator('input[id^="line-cost-"]').fill('3000');
    await page.getByRole('button', { name: 'Posting Stok Masuk' }).click();
    await expect(page.getByText('Lihat Detail Transaksi')).toBeVisible();

    // 6. Stock Out: reject insufficient (500 pcs), then post valid (4 pcs) -> balance becomes 18 pcs
    await page.goto('/id/stock-out');
    await page.locator('button[id^="line-product-"]').first().click();
    await page.getByRole('option', { name: /Air Mineral 600ml E2E/ }).click();
    await page.locator('input[id^="line-qty-"]').fill('500');
    await page.getByRole('button', { name: 'Posting Stok Keluar' }).click();
    await expect(page.getByText('Stok tidak mencukupi').first()).toBeVisible();

    await page.locator('input[id^="line-qty-"]').fill('4');
    await page.getByRole('button', { name: 'Posting Stok Keluar' }).click();
    await expect(page.getByText('Lihat Detail Transaksi')).toBeVisible();

    // 7. Adjustment (+2 pcs with mandatory notes) -> balance becomes 20 pcs
    await page.goto('/id/adjustments');
    await page.getByLabel('Catatan').fill('Koreksi hasil hitung E2E');
    await page.locator('button[id^="line-product-"]').first().click();
    await page.getByRole('option', { name: /Air Mineral 600ml E2E/ }).click();
    await page.locator('input[id^="line-qty-"]').fill('2');
    await page.getByRole('button', { name: 'Posting Penyesuaian' }).click();
    await expect(page.getByText('Lihat Detail Transaksi')).toBeVisible();

    // 8. Reversal on that Adjustment -> balance restored to 18 pcs
    await page.getByRole('link', { name: 'Lihat Detail Transaksi' }).click();
    await expect(page).toHaveURL(/\/id\/stock-history\/[0-9a-f-]+$/);
    await page.getByRole('button', { name: 'Reverse Transaksi (Penuh)' }).click();
    await page.getByLabel('Alasan Reversal').fill('Uji reversal E2E');
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Reverse Transaksi (Penuh)' })
      .click();
    await expect(page.getByText(/Reversal dari transaksi/)).toBeVisible();

    // 9. Stock Opname: create, count Air Mineral = 17 (variance -1) & Produk Uji = 0 (matched), post
    await page.goto('/id/stock-opname/new');
    await page.getByRole('button', { name: 'Buat Sesi Opname' }).click();
    await expect(page).toHaveURL(/\/id\/stock-opname\/[0-9a-f-]+$/);
    await page.getByLabel(/Stok Fisik Air Mineral 600ml E2E/).fill('17');
    await page.getByLabel(/Stok Fisik Produk Uji Reversal Opening/).fill('0');
    await page.getByRole('button', { name: 'Posting Hasil Opname' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Posting Hasil Opname' }).click();
    await expect(page.getByText('Lihat Detail Transaksi')).toBeVisible();

    // 10. Verify Dashboard, Reports, Language Switch & Mobile 360px layout
    await page.goto('/id/dashboard');
    await expect(page.getByRole('heading', { level: 1, name: 'Dasbor' })).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Tren Pergerakan Stok (14 Hari Terakhir)' }),
    ).toBeVisible();

    await page.goto('/id/reports?report=inventory_valuation');
    await expect(page.getByText('Total Estimasi Valuasi Inventaris')).toBeVisible();

    // Verify authoritative PostgreSQL balance reconciliation as authenticated Owner after all UI workflows
    const ownerClient = createClient(url, publishableKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { error: signInErr } = await ownerClient.auth.signInWithPassword({
      email: TEST_OWNER_EMAIL,
      password: TEST_OWNER_PASSWORD,
    });
    expect(signInErr).toBeNull();

    const { data: reconData, error: reconError } = await ownerClient.rpc(
      'rpc_reconcile_inventory_balance',
      {},
    );
    expect(reconError).toBeNull();
    expect((reconData as { is_consistent?: boolean } | null)?.is_consistent).toBe(true);

    // Verify regular authenticated session cannot access recovery-only /reset-password page
    await page.goto('/id/reset-password');
    await expect(page).toHaveURL(/\/id\/settings$/);

    // Switch language to English
    await page.getByRole('button', { name: 'Ganti bahasa aplikasi' }).click();
    await page.getByRole('menuitem', { name: 'English' }).click();
    await expect(page).toHaveURL(/\/en\/settings/);

    // Check 360px mobile overflow and key mobile affordances across core M3 routes
    await page.setViewportSize({ width: 360, height: 800 });
    const mobileRoutes = [
      '/id/dashboard',
      '/id/products',
      '/id/suppliers',
      '/id/stock-in',
      '/id/stock-history',
      '/id/stock-opname',
      '/id/reports',
      '/id/settings',
    ];
    for (const route of mobileRoutes) {
      await page.goto(route);
      const hasOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(hasOverflow, `Horizontal overflow detected at 360px on ${route}`).toBe(false);
    }

    // Verify mobile supplier delete affordance and mobile stock-history reversed badge
    await page.goto('/id/suppliers');
    await expect(
      page.getByRole('button', { name: 'Hapus' }).filter({ visible: true }).first(),
    ).toBeVisible();

    await page.goto('/id/stock-history');
    await expect(
      page.getByText('Dibatalkan (Reversal)').filter({ visible: true }).first(),
    ).toBeVisible();

    // Sign out
    await page.getByRole('button', { name: 'Menu akun pemilik' }).click();
    await page.getByRole('menuitem', { name: 'Keluar' }).click();
    await expect(page).toHaveURL(/\/id\/login$/);
  });
});
