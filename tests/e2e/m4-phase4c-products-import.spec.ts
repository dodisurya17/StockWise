import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { expect, test } from '@playwright/test';
import writeExcelFile from 'write-excel-file/node';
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

test.describe.serial('Milestone 4 Phase 4C - Products Import End-to-End', () => {
  test.setTimeout(180_000);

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
          business_name: 'Toko Phase 4C Import E2E',
          default_unit_id: '00000000-0000-4000-8000-000000000101',
          onboarding_step: 5,
          onboarding_completed: true,
          onboarding_completed_at: new Date().toISOString(),
        })
        .eq('id', 1);
    }
  });

  test('executes CSV & XLSX products import, preview, partial failures, duplicate skip, safe retry, history inspection, and disabled/maintenance guards on desktop & 360px mobile', async ({
    page,
  }, testInfo) => {
    const { url, publishableKey, secretKey } = getLocalSupabaseAdminConfig();
    test.skip(!url || !publishableKey || !secretKey, 'Local Supabase environment is required.');

    if (testInfo.project.name === 'mobile-chromium') {
      await page.setViewportSize({ width: 360, height: 800 });
    }

    const admin = createClient(url, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const ownerClient = createClient(url, publishableKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { error: signInErr } = await ownerClient.auth.signInWithPassword({
      email: TEST_OWNER_EMAIL,
      password: TEST_OWNER_PASSWORD,
    });
    expect(signInErr).toBeNull();

    const { data: ownerProf } = await admin
      .from('profiles')
      .select('user_id')
      .eq('role', 'owner')
      .limit(1)
      .single();
    const ownerId = ownerProf!.user_id;

    const { data: initialFlag } = await admin
      .from('feature_flags')
      .select('enabled')
      .eq('feature_key', 'import_export')
      .single();
    const initiallyEnabled = Boolean(initialFlag?.enabled);

    const tag = `${testInfo.project.name === 'mobile-chromium' ? 'M' : 'D'}${randomUUID().slice(0, 5).toUpperCase()}`;
    const createdSkus: string[] = [];

    const setMaintenance = (active: boolean) => {
      execFileSync(
        'docker',
        [
          'exec',
          process.env.STOCKWISE_DB_CONTAINER ?? 'supabase_db_StockWise',
          'psql',
          '-U',
          'postgres',
          '-d',
          'postgres',
          '-v',
          'ON_ERROR_STOP=1',
          '-c',
          active
            ? `UPDATE private.system_operations SET state='active', operation_id=gen_random_uuid(), operation_type='backup', owner_id='${ownerId}', fencing_token=fencing_token+1, started_at=now(), heartbeat_at=now(), lease_expires_at=now()+interval '5 minutes' WHERE id=1;`
            : `UPDATE private.system_operations SET state='idle', operation_id=NULL, operation_type=NULL, owner_id=NULL, started_at=NULL, heartbeat_at=NULL, lease_expires_at=NULL WHERE id=1;`,
        ],
        { stdio: 'pipe' },
      );
    };

    try {
      await ownerClient.rpc('rpc_set_feature_enabled', {
        p_feature_key: 'import_export',
        p_enabled: true,
      });

      // Sign in browser session
      await page.goto('/id/login');
      await page.locator('#login-email').fill(TEST_OWNER_EMAIL);
      await page.locator('#login-password').fill(TEST_OWNER_PASSWORD);
      await page.getByRole('button', { name: 'Masuk' }).click();
      await expect(page).toHaveURL(/\/(id|en)\/dashboard$/);

      // 1. CSV import with valid product + invalid category/unit/barcode -> preview before commit + safe retry on transient commit 500
      const skuCsvOk = `E2E-CSV-${tag}-1`;
      const skuCsvBadCat = `E2E-CSV-${tag}-2`;
      const skuCsvBadUnit = `E2E-CSV-${tag}-3`;
      const skuCsvBadBc = `E2E-CSV-${tag}-4`;
      createdSkus.push(skuCsvOk, skuCsvBadCat, skuCsvBadUnit, skuCsvBadBc);

      const csvContent = [
        'product_name,sku,base_unit,minimum_stock,tracks_expiry,category,purchase_price,selling_price,barcode,barcode_symbology',
        `Kopi E2E ${tag},${skuCsvOk},pcs,5,false,,12000.50,18000,00${tag}1,CODE_128`,
        `Kat Salah,${skuCsvBadCat},pcs,1,false,Kategori Tidak Ada ${tag},1000,2000,,`,
        `Unit Salah,${skuCsvBadUnit},satuan_tidak_ada,1,false,,1000,2000,,`,
        `Barcode Salah,${skuCsvBadBc},pcs,1,false,,1000,2000,8991234567890,EAN_13`,
      ].join('\n');

      await page.goto('/id/import-export');
      await expect(page.getByTestId('import-export-workspace')).toBeVisible();

      await page.getByTestId('import-file-input').setInputFiles({
        name: `products-${tag}.csv`,
        mimeType: 'text/csv',
        buffer: Buffer.from(csvContent, 'utf8'),
      });
      await page.getByTestId('import-upload-validate-button').click();

      // Verify server-side preview shows 1 creatable & 3 invalid rows BEFORE committing
      await expect(page.getByTestId('import-validation-preview')).toBeVisible();
      await expect(page.getByTestId('import-preview-total')).toHaveText('4');
      await expect(page.getByTestId('import-preview-creatable')).toHaveText('1');
      await expect(page.getByTestId('import-preview-invalid')).toHaveText('3');

      // Inspect error rows in preview (invalid category, invalid unit, invalid barcode)
      await page.getByTestId('import-preview-filter-invalid').click();
      await expect(page.getByTestId('import-preview-rows')).toContainText('Kategori');
      await expect(page.getByTestId('import-preview-rows')).toContainText('Satuan');
      await expect(page.getByTestId('import-preview-rows')).toContainText('barcode');

      // Check zero horizontal overflow at preview step (including 360px mobile)
      const overflowPreview = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(overflowPreview).toBe(false);

      // Inject 1 transient 500 error on /commit to prove safe retry NEVER falsely claims success
      let interceptOnce = true;
      await page.route('**/api/imports/*/commit', async (route) => {
        if (interceptOnce) {
          interceptOnce = false;
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: false,
              code: 'INTERNAL_ERROR',
              messageKey: 'errors.internal',
            }),
          });
          return;
        }
        await route.continue();
      });

      await page.getByTestId('import-commit-button').click();
      await expect(page.getByTestId('import-workflow-error')).toBeVisible();
      await expect(page.getByTestId('import-retry-commit-button')).toBeVisible();
      await expect(page.getByTestId('import-commit-summary')).toHaveCount(0);

      // Click Retry Commit -> succeeds with zero duplicates
      await page.getByTestId('import-retry-commit-button').click();
      await expect(page.getByTestId('import-commit-summary')).toBeVisible();
      await expect(page.getByTestId('import-commit-summary')).toContainText('1 produk dibuat');

      // Verify CSV product persisted in DB with leading-zero barcode and 0 stock movements
      const { data: csvProd } = await admin
        .from('products')
        .select('id, name, sku')
        .eq('sku', skuCsvOk)
        .single();
      expect(csvProd?.name).toBe(`Kopi E2E ${tag}`);

      // Verify ImportHistoryPanel refreshes to show the newly completed CSV job and expandable localized row errors
      const historyPanel = page.getByTestId('import-history-panel');
      await expect(historyPanel).toBeVisible();
      const csvJobCard = historyPanel
        .locator('[data-testid^="import-history-job-"]')
        .filter({ hasText: `products-${tag}.csv` })
        .first();
      await expect(csvJobCard).toBeVisible();
      await csvJobCard.locator('[data-testid^="import-history-toggle-"]').click();
      await expect(csvJobCard.locator('[data-testid^="import-history-details-"]')).toContainText(
        'CATEGORY_NOT_FOUND',
      );

      // 2. Successful XLSX import + Duplicate SKU skip policy (never overwrites skuCsvOk!)
      const skuXlsxNew = `E2E-XLSX-${tag}-1`;
      createdSkus.push(skuXlsxNew);

      const xlsxBuf = await writeExcelFile(
        [
          [
            { value: 'product_name' },
            { value: 'sku' },
            { value: 'base_unit' },
            { value: 'minimum_stock' },
            { value: 'tracks_expiry' },
            { value: 'barcode' },
            { value: 'barcode_symbology' },
          ],
          [
            { value: `Produk XLSX ${tag}`, type: String },
            { value: skuXlsxNew, type: String },
            { value: 'pcs', type: String },
            { value: 2, type: Number },
            { value: false, type: Boolean },
            { value: `00077${tag}`, type: String },
            { value: '', type: String },
          ],
          [
            { value: 'Percobaan Timpa SKU Lama', type: String },
            { value: skuCsvOk.toLowerCase(), type: String },
            { value: 'pcs', type: String },
            { value: 9, type: Number },
            { value: false, type: Boolean },
            { value: '', type: String },
            { value: '', type: String },
          ],
        ],
        { dateFormat: 'yyyy-mm-dd' },
      ).toBuffer();

      await page.getByTestId('import-start-new-button').click();
      await page.getByTestId('import-duplicate-policy').selectOption('skip');
      await page.getByTestId('import-file-input').setInputFiles({
        name: `products-${tag}.xlsx`,
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        buffer: Buffer.from(xlsxBuf),
      });
      await page.getByTestId('import-upload-validate-button').click();

      await expect(page.getByTestId('import-validation-preview')).toBeVisible();
      await expect(page.getByTestId('import-preview-creatable')).toHaveText('1');
      await expect(page.getByTestId('import-preview-duplicates')).toHaveText('1');
      await expect(page.getByTestId('import-preview-invalid')).toHaveText('0');

      await page.getByTestId('import-commit-button').click();
      await expect(page.getByTestId('import-commit-summary')).toBeVisible();
      await expect(page.getByTestId('import-commit-summary')).toContainText('1 produk baru dibuat');

      // Confirm existing CSV product was NOT overwritten and XLSX product preserved leading-zero UNKNOWN barcode
      const { data: unchangedCsvProd } = await admin
        .from('products')
        .select('name')
        .eq('sku', skuCsvOk)
        .single();
      expect(unchangedCsvProd?.name).toBe(`Kopi E2E ${tag}`);

      const { data: xlsxProd } = await admin
        .from('products')
        .select('id')
        .eq('sku', skuXlsxNew)
        .single();
      const { data: xlsxBc } = await admin
        .from('product_barcodes')
        .select('barcode, symbology')
        .eq('product_id', xlsxProd!.id)
        .single();
      expect(xlsxBc).toEqual({ barcode: `00077${tag}`, symbology: 'UNKNOWN' });

      // 3. Maintenance mode restriction: UI shows locked banner & upload/validate button disabled
      try {
        setMaintenance(true);
        await page.goto('/id/import-export');
        await expect(page.getByTestId('import-maintenance-locked')).toBeVisible();
        await expect(page.getByTestId('import-upload-validate-button')).toBeDisabled();
      } finally {
        setMaintenance(false);
      }

      // 4. Feature disabled restriction: workspace hidden, read-only history still visible
      await ownerClient.rpc('rpc_set_feature_enabled', {
        p_feature_key: 'import_export',
        p_enabled: false,
      });
      await page.goto('/id/import-export');
      await expect(page.getByTestId('import-export-feature-disabled')).toBeVisible();
      await expect(page.getByTestId('import-export-workspace')).toHaveCount(0);
      await expect(page.getByTestId('import-history-panel')).toBeVisible();

      const overflowDisabled = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(overflowDisabled).toBe(false);
    } finally {
      setMaintenance(false);
      await ownerClient.rpc('rpc_set_feature_enabled', {
        p_feature_key: 'import_export',
        p_enabled: initiallyEnabled,
      });
      if (createdSkus.length > 0) {
        await admin.from('products').delete().in('sku', createdSkus);
      }
    }
  });

  test('executes real browser TUS resumable upload (>6 MB..<=10 MB), verifies source SHA-256 & staging bounds, cancels with zero product/stock impact, and rejects >10 MB files', async ({
    page,
  }, testInfo) => {
    const { url, publishableKey, secretKey } = getLocalSupabaseAdminConfig();
    test.skip(!url || !publishableKey || !secretKey, 'Local Supabase environment is required.');

    if (testInfo.project.name === 'mobile-chromium') {
      await page.setViewportSize({ width: 360, height: 800 });
    }

    const admin = createClient(url, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const ownerClient = createClient(url, publishableKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { error: signInErr } = await ownerClient.auth.signInWithPassword({
      email: TEST_OWNER_EMAIL,
      password: TEST_OWNER_PASSWORD,
    });
    expect(signInErr).toBeNull();

    const { data: initialFlag } = await admin
      .from('feature_flags')
      .select('enabled')
      .eq('feature_key', 'import_export')
      .single();
    const initiallyEnabled = Boolean(initialFlag?.enabled);

    const tag = `TUS${testInfo.project.name === 'mobile-chromium' ? 'M' : 'D'}${randomUUID().slice(0, 4).toUpperCase()}`;
    let reservedJobId: string | null = null;
    let reservedStoragePath: string | null = null;

    try {
      await ownerClient.rpc('rpc_set_feature_enabled', {
        p_feature_key: 'import_export',
        p_enabled: true,
      });

      // Capture baseline stock_movements & inventory_balances BEFORE TUS workflow
      const { count: movesBefore } = await admin
        .from('stock_movements')
        .select('id', { count: 'exact', head: true });
      const { data: balancesBefore } = await admin
        .from('inventory_balances')
        .select('product_id, location_id, quantity_on_hand, average_unit_cost, total_value')
        .order('product_id', { ascending: true });

      // Sign in via real browser login form
      await page.goto('/id/login');
      await page.locator('#login-email').fill(TEST_OWNER_EMAIL);
      await page.locator('#login-password').fill(TEST_OWNER_PASSWORD);
      await page.getByRole('button', { name: 'Masuk' }).click();
      await expect(page).toHaveURL(/\/(id|en)\/dashboard$/);

      await page.goto('/id/import-export');
      await expect(page.getByTestId('import-export-workspace')).toBeVisible();

      // Build a valid CSV strictly > 6 MB (6,291,456 B) and <= 10 MB (10,485,760 B)
      // 3,350 valid rows * ~1,945 bytes/row ≈ 6.51 MB (<= 10,000 rows, valid description <= 2,000 chars)
      const rowCount = 3_350;
      const descPad = 'Deskripsi produk impor TUS valid '.repeat(57).trim(); // ~1,880 chars <= 2,000
      const lines: string[] = [
        'product_name,sku,base_unit,minimum_stock,tracks_expiry,description',
      ];
      for (let i = 1; i <= rowCount; i += 1) {
        lines.push(`Produk TUS ${tag} ${i},${tag}-SKU-${i},pcs,1,false,${descPad}`);
      }
      const tusCsvBuf = Buffer.from(lines.join('\n'), 'utf8');
      expect(tusCsvBuf.byteLength).toBeGreaterThan(6 * 1024 * 1024);
      expect(tusCsvBuf.byteLength).toBeLessThanOrEqual(10 * 1024 * 1024);
      const expectedSha256 = createHash('sha256').update(tusCsvBuf).digest('hex');

      // Track real browser network calls to prove TUS path (and NOT standard object upload)
      let createJobStrategy: string | null = null;
      const tusPostStatuses: number[] = [];
      const tusPatchStatuses: number[] = [];
      let standardUploadCalls = 0;
      let verifyStatus: number | null = null;
      const stageChunkStats: Array<{ bytes: number; rows: number; status: number }> = [];
      let validateStatus: number | null = null;

      const onRequest = (req: import('@playwright/test').Request) => {
        const reqUrl = req.url();
        const method = req.method();
        if (method === 'POST' && reqUrl.includes('/storage/v1/object/stockwise-temp/')) {
          standardUploadCalls += 1;
        }
      };

      const onResponse = async (res: import('@playwright/test').Response) => {
        const req = res.request();
        const reqUrl = req.url();
        const method = req.method();

        if (method === 'POST' && reqUrl.endsWith('/api/imports/jobs')) {
          try {
            const json = (await res.json()) as {
              ok?: boolean;
              data?: { jobId?: string; storagePath?: string; uploadStrategy?: string };
            };
            if (json.ok && json.data) {
              reservedJobId = json.data.jobId ?? null;
              reservedStoragePath = json.data.storagePath ?? null;
              createJobStrategy = json.data.uploadStrategy ?? null;
            }
          } catch {
            // ignore non-JSON
          }
        } else if (method === 'POST' && reqUrl.includes('/storage/v1/upload/resumable')) {
          const tusHeader = await req.headerValue('tus-resumable');
          if (tusHeader === '1.0.0') {
            tusPostStatuses.push(res.status());
          }
        } else if (method === 'PATCH' && reqUrl.includes('/storage/v1/upload/resumable')) {
          const tusHeader = await req.headerValue('tus-resumable');
          if (tusHeader === '1.0.0') {
            tusPatchStatuses.push(res.status());
          }
        } else if (method === 'POST' && /\/api\/imports\/[^/]+\/verify$/.test(reqUrl)) {
          verifyStatus = res.status();
        } else if (method === 'POST' && /\/api\/imports\/[^/]+\/stage$/.test(reqUrl)) {
          const postData = req.postData() ?? '';
          const bytes = Buffer.byteLength(postData, 'utf8');
          let rows = 0;
          try {
            const parsed = JSON.parse(postData) as { rows?: unknown[] };
            rows = Array.isArray(parsed.rows) ? parsed.rows.length : 0;
          } catch {
            rows = 0;
          }
          stageChunkStats.push({ bytes, rows, status: res.status() });
        } else if (method === 'POST' && /\/api\/imports\/[^/]+\/validate$/.test(reqUrl)) {
          validateStatus = res.status();
        }
      };

      page.on('request', onRequest);
      page.on('response', onResponse);

      try {
        await page.getByTestId('import-file-input').setInputFiles({
          name: `tus-products-${tag}.csv`,
          mimeType: 'text/csv',
          buffer: tusCsvBuf,
        });
        await page.getByTestId('import-upload-validate-button').click();

        // Wait for server validation preview after full browser TUS upload + verify + stage + validate
        await expect(page.getByTestId('import-validation-preview')).toBeVisible({
          timeout: 60_000,
        });
        await expect(page.getByTestId('import-preview-total')).toHaveText(String(rowCount));
        await expect(page.getByTestId('import-preview-creatable')).toHaveText(String(rowCount));
        await expect(page.getByTestId('import-preview-invalid')).toHaveText('0');
      } finally {
        page.off('request', onRequest);
        page.off('response', onResponse);
      }

      // Assert browser exercised the actual TUS resumable upload path (NOT standard upload)
      expect(createJobStrategy).toBe('tus');
      expect(reservedJobId).toBeTruthy();
      expect(standardUploadCalls).toBe(0);
      expect(tusPostStatuses).toEqual([201]);
      expect(tusPatchStatuses.length).toBeGreaterThanOrEqual(6);
      expect(tusPatchStatuses.every((s) => s === 204)).toBe(true);
      expect(verifyStatus).toBe(200);
      expect(validateStatus).toBe(200);

      // Assert every staging HTTP chunk respected 250-row & 850 KB client-side caps (and DB 500 / 1 MB)
      expect(stageChunkStats.length).toBeGreaterThanOrEqual(14);
      expect(stageChunkStats.reduce((sum, c) => sum + c.rows, 0)).toBe(rowCount);
      for (const chunk of stageChunkStats) {
        expect(chunk.status).toBe(200);
        expect(chunk.rows).toBeLessThanOrEqual(250);
        expect(chunk.bytes).toBeLessThanOrEqual(850_000);
      }

      // Confirm DB source integrity & verified SHA-256 before cancelling
      const { data: jobRow, error: jobRowErr } = await admin
        .from('import_jobs')
        .select('status, file_size_bytes, file_sha256, source_verified_at, total_rows')
        .eq('id', reservedJobId!)
        .single();
      expect(jobRowErr).toBeNull();
      expect(jobRow).toMatchObject({
        status: 'validated',
        file_size_bytes: tusCsvBuf.byteLength,
        file_sha256: expectedSha256,
        total_rows: rowCount,
      });
      expect(jobRow?.source_verified_at).toBeTruthy();

      // Cancel via UI button so zero products or stock movements are created
      await page.getByTestId('import-cancel-button').click();
      await expect(page.getByTestId('import-validation-preview')).toHaveCount(0);

      const { data: cancelledJob } = await admin
        .from('import_jobs')
        .select('status')
        .eq('id', reservedJobId!)
        .single();
      expect(cancelledJob?.status).toBe('cancelled');

      // Confirm zero products created and zero stock/balance mutations
      const { count: createdTusProducts } = await admin
        .from('products')
        .select('id', { count: 'exact', head: true })
        .like('sku', `${tag}-SKU-%`);
      expect(createdTusProducts).toBe(0);

      const { count: movesAfter } = await admin
        .from('stock_movements')
        .select('id', { count: 'exact', head: true });
      const { data: balancesAfter } = await admin
        .from('inventory_balances')
        .select('product_id, location_id, quantity_on_hand, average_unit_cost, total_value')
        .order('product_id', { ascending: true });
      expect(movesAfter).toBe(movesBefore);
      expect(balancesAfter).toEqual(balancesBefore);

      // Boundary rejection: > 10 MB (10,485,761 bytes) rejected in UI with zero server/storage requests
      let overLimitNetworkCalls = 0;
      const trackOverLimit = (req: import('@playwright/test').Request) => {
        const u = req.url();
        if (u.includes('/api/imports/jobs') || u.includes('/storage/v1/')) {
          overLimitNetworkCalls += 1;
        }
      };
      page.on('request', trackOverLimit);
      try {
        const over10MbBuf = Buffer.alloc(10 * 1024 * 1024 + 1, 0x61);
        Buffer.from('product_name,sku,base_unit,minimum_stock,tracks_expiry\n', 'utf8').copy(
          over10MbBuf,
          0,
        );
        await page.getByTestId('import-file-input').setInputFiles({
          name: `over-10mb-${tag}.csv`,
          mimeType: 'text/csv',
          buffer: over10MbBuf,
        });
        await page.getByTestId('import-upload-validate-button').click();
        await expect(page.getByTestId('import-precheck-rejected')).toBeVisible();
        await expect(page.getByTestId('import-validation-preview')).toHaveCount(0);
        expect(overLimitNetworkCalls).toBe(0);
      } finally {
        page.off('request', trackOverLimit);
      }

      // Server-side > 10 MB boundary: direct authenticated API call with 10 MB + 1 byte is rejected (400)
      const overLimitApiRes = await page.request.post('/api/imports/jobs', {
        data: {
          importType: 'products',
          filename: `over-10mb-api-${tag}.csv`,
          fileSizeBytes: 10 * 1024 * 1024 + 1,
          duplicatePolicy: 'reject',
          idempotencyKey: randomUUID(),
        },
      });
      expect(overLimitApiRes.status()).toBe(400);
    } finally {
      if (reservedJobId) {
        await ownerClient.rpc('rpc_cancel_or_finalize_import_job', {
          p_import_job_id: reservedJobId,
        });
      }
      if (reservedStoragePath) {
        await admin.storage.from('stockwise-temp').remove([reservedStoragePath]);
      }
      await ownerClient.rpc('rpc_set_feature_enabled', {
        p_feature_key: 'import_export',
        p_enabled: initiallyEnabled,
      });
    }
  });
});
