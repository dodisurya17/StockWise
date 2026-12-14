import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type Download, type Page, expect, test } from '@playwright/test';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { parseEnvFileContent } from '../../scripts/lib/bootstrap-admin.mjs';
import { parseProductsImportBytes } from '../../src/lib/import-export/products-parser';

/**
 * M4 Phase 4E — Data Export, real browser, real Next.js server, real Supabase. Nothing on the export
 * path is mocked: every download below is produced by `GET /api/exports/[dataset]` reading the live
 * database, saved by the browser, and then parsed from disk.
 */

const TEST_OWNER_EMAIL = process.env.E2E_OWNER_EMAIL ?? 'e2e-owner@stockwise.local';
const TEST_OWNER_PASSWORD = process.env.E2E_OWNER_PASSWORD ?? 'StockWiseE2E123';
const TEST_OWNER_NAME = 'E2E Owner';
const DB_CONTAINER = process.env.STOCKWISE_DB_CONTAINER ?? 'supabase_db_StockWise';
const UNIT_PCS = '00000000-0000-4000-8000-000000000101';
const UNIT_KG = '00000000-0000-4000-8000-000000000104';

function getLocalSupabaseConfig() {
  const envPath = resolve(process.cwd(), '.env.local');
  const fileEnv = existsSync(envPath) ? parseEnvFileContent(readFileSync(envPath, 'utf8')) : {};
  return {
    url: process.env.NEXT_PUBLIC_SUPABASE_URL ?? fileEnv.NEXT_PUBLIC_SUPABASE_URL ?? '',
    publishableKey:
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
      fileEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
      '',
    secretKey: process.env.SUPABASE_SECRET_KEY ?? fileEnv.SUPABASE_SECRET_KEY ?? '',
  };
}

function psql(sql: string): string {
  return execFileSync(
    'docker',
    ['exec', '-i', DB_CONTAINER, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-At'],
    { input: `\\set ON_ERROR_STOP 1\n${sql}`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
  ).trim();
}

function setSystemState(
  state: 'idle' | 'active' | 'recovery_required',
  op: 'backup' | null,
  ownerId: string,
) {
  psql(
    state === 'idle'
      ? `UPDATE private.system_operations SET state='idle', operation_id=NULL, operation_type=NULL, owner_id=NULL, started_at=NULL, heartbeat_at=NULL, lease_expires_at=NULL WHERE id=1;`
      : `UPDATE private.system_operations SET state='${state}', operation_id=gen_random_uuid(), operation_type='${op}', owner_id='${ownerId}', fencing_token=fencing_token+1, started_at=now(), heartbeat_at=now(), lease_expires_at=now()+interval '5 minutes' WHERE id=1;`,
  );
}

function ean13(twelve: string): string {
  const sum = twelve.split('').reduce((acc, d, i) => acc + Number(d) * (i % 2 === 0 ? 1 : 3), 0);
  return `${twelve}${(10 - (sum % 10)) % 10}`;
}

/** Known export column keys (a missing column reads as ''). */
type CsvRow = Record<
  | 'sku'
  | 'product_name'
  | 'base_unit'
  | 'minimum_stock'
  | 'tracks_expiry'
  | 'barcode'
  | 'barcode_symbology'
  | 'secondary_barcodes'
  | 'secondary_barcodes_json'
  | 'category'
  | 'description'
  | 'purchase_price'
  | 'selling_price'
  | 'status'
  | 'quantity_on_hand'
  | 'average_unit_cost'
  | 'total_value'
  | 'stock_status'
  | 'occurred_at'
  | 'transaction_number'
  | 'transaction_type'
  | 'reference_number'
  | 'supplier'
  | 'reason_code'
  | 'batch_number'
  | 'expiry_date'
  | 'quantity_delta'
  | 'unit_cost'
  | 'value_delta'
  | 'manufactured_date'
  | 'days_until_expiry'
  | 'expiry_bucket'
  | 'product_status'
  | 'count_number'
  | 'count_status'
  | 'row_number'
  | 'validation_status'
  | 'error_codes'
  | 'error_fields'
  | 'error_messages'
  | 'raw_data',
  string
>;

/** Minimal RFC 4180 parser (quotes, CRLF, embedded LF). */
function parseCsv(text: string): CsvRow[] {
  const body = text.startsWith('﻿') ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quoted) {
      if (ch === '"' && body[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && body[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i += 1;
    } else cell += ch;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  const header = rows[0] ?? [];
  return rows
    .slice(1)
    .map((cells) => Object.fromEntries(header.map((h, i) => [h, cells[i] ?? ''])) as CsvRow);
}

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(overflow).toBe(false);
}

async function readDownload(download: Download): Promise<Buffer> {
  const path = await download.path();
  expect(path).toBeTruthy();
  return readFileSync(path!);
}

/** Selects dataset/format, clicks download, waits for BOTH the browser download and the success UI. */
async function exportVia(
  page: Page,
  dataset: string,
  format: 'csv' | 'xlsx',
  opts: { from?: string; to?: string; includeArchived?: boolean } = {},
) {
  const panel = page.getByTestId('export-panel');
  await panel.getByTestId(`export-dataset-${dataset}`).check();
  await panel.getByTestId(`export-format-${format}`).check();
  if (opts.from !== undefined) await panel.getByTestId('export-from').fill(opts.from);
  if (opts.to !== undefined) await panel.getByTestId('export-to').fill(opts.to);
  if (opts.includeArchived !== undefined) {
    await panel.getByTestId('export-include-archived').setChecked(opts.includeArchived);
  }
  const downloadPromise = page.waitForEvent('download', { timeout: 120_000 });
  await panel.getByTestId('export-download').click();
  const download = await downloadPromise;
  await expect(panel.getByTestId('export-success')).toBeVisible({ timeout: 120_000 });
  const bytes = await readDownload(download);
  const count = Number(await panel.getByTestId('export-row-count').textContent());
  return { download, bytes, count, filename: download.suggestedFilename() };
}

test.describe.serial('Milestone 4 Phase 4E - Data Export End-to-End', () => {
  test.setTimeout(600_000);

  test.beforeAll(async () => {
    const { url, secretKey } = getLocalSupabaseConfig();
    if (!url || !secretKey) return;
    const admin = createClient(url, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data: existingProfiles } = await admin.from('profiles').select('user_id').limit(1);
    if (!existingProfiles || existingProfiles.length === 0) {
      const { data: created, error } = await admin.auth.admin.createUser({
        email: TEST_OWNER_EMAIL,
        password: TEST_OWNER_PASSWORD,
        email_confirm: true,
        user_metadata: { full_name: TEST_OWNER_NAME },
      });
      if (error || !created.user)
        throw new Error(`Failed to bootstrap E2E Owner: ${error?.message}`);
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
          business_name: 'Toko Phase 4E Export E2E',
          default_unit_id: UNIT_PCS,
          onboarding_step: 5,
          onboarding_completed: true,
          onboarding_completed_at: new Date().toISOString(),
        })
        .eq('id', 1);
    }
  });

  test('exports products, stock, ledger, expiry and import errors as CSV/XLSX with exact values, 10,000-row cap, feature/maintenance/auth guards, and intact imports on desktop & 360px mobile', async ({
    page,
    request,
  }, testInfo) => {
    const { url, publishableKey, secretKey } = getLocalSupabaseConfig();
    test.skip(!url || !publishableKey || !secretKey, 'Local Supabase environment is required.');
    const mobile = testInfo.project.name === 'mobile-chromium';
    if (mobile) await page.setViewportSize({ width: 360, height: 800 });

    const admin = createClient(url, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const owner: SupabaseClient = createClient(url, publishableKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    expect(
      (
        await owner.auth.signInWithPassword({
          email: TEST_OWNER_EMAIL,
          password: TEST_OWNER_PASSWORD,
        })
      ).error,
    ).toBeNull();
    const { data: ownerProf } = await admin
      .from('profiles')
      .select('user_id')
      .eq('role', 'owner')
      .limit(1)
      .single();
    const ownerId = String(ownerProf!.user_id);
    // SAFETY: psql container and REST API must be the same local stack.
    expect(psql(`SELECT user_id FROM public.profiles WHERE role = 'owner' LIMIT 1;`)).toBe(ownerId);

    const tag = `${mobile ? 'M' : 'D'}${randomUUID().slice(0, 5).toUpperCase()}`;
    const bulkPrefix = `ZZE2E4E-${tag}-`;
    const formula = { id: randomUUID(), sku: `-E2E4E-${tag}` };
    const exp = { id: randomUUID(), sku: `E2E4E-EXP-${tag}` };
    const ean = ean13(`00${String(Date.now()).slice(-10)}`);
    const code128 = `00aB-${tag}`;
    const semi128 = `AB;12-${tag}`; // valid CODE_128 payload containing ';'
    const semiUnknown = `x;y-${tag}`; // stored UNKNOWN payload containing ';'
    const rt = { id: randomUUID(), sku: `E2E4E-RT-${tag}` };
    const rtBarcodes: [string, string, boolean][] = [
      ['CODE_128', `P;${tag}`, true],
      ['CODE_128', `AB;RT-${tag}`, false],
      ['CODE_128', `aB:c-${tag}`, false],
      ['UNKNOWN', `0007-${tag}`, false],
      ['UNKNOWN', `u;v ${tag}`, false],
    ];
    const businessDate = psql(
      `SELECT (now() AT TIME ZONE (SELECT timezone FROM public.business_settings WHERE id = 1))::date::text;`,
    );
    const expiryDate = psql(
      `SELECT ((now() AT TIME ZONE (SELECT timezone FROM public.business_settings WHERE id = 1))::date + 20)::text;`,
    );

    try {
      for (const key of ['import_export', 'expiry_tracking']) {
        expect(
          (await owner.rpc('rpc_set_feature_enabled', { p_feature_key: key, p_enabled: true }))
            .error,
        ).toBeNull();
      }
      // Catalog fixtures (direct catalog inserts, NOT inventory mutations); stock via the real engine.
      psql(`
        INSERT INTO public.products (id, sku, name, base_unit_id, purchase_price, selling_price, min_stock_level, tracks_expiry, is_active) VALUES
          ('${formula.id}', '${formula.sku}', '=HYPERLINK("http://evil","x") ${tag}', '${UNIT_KG}', 1234.5678, 0, 0, false, true),
          ('${exp.id}', '${exp.sku}', 'Susu E2E ${tag}', '${UNIT_PCS}', 0, 0, 0, true, true),
          ('${rt.id}', '${rt.sku}', 'Round Trip E2E ${tag}', '${UNIT_PCS}', 10, 12, 0, false, true);
        INSERT INTO public.product_barcodes (product_id, barcode, is_primary, symbology) VALUES
          ('${formula.id}', '${ean}', true, 'EAN_13'),
          ('${formula.id}', '${code128}', false, 'CODE_128'),
          ('${formula.id}', '${semi128}', false, 'CODE_128'),
          ('${formula.id}', '${semiUnknown}', false, 'UNKNOWN'),
          ${rtBarcodes.map(([sym, bc, prim]) => `('${rt.id}', '${bc}', ${prim}, '${sym}')`).join(',\n          ')};`);
      const identitiesOf = (sku: string) =>
        psql(`SELECT string_agg(b.symbology || '|' || b.barcode || '|' || b.canonical_key || '|' || b.is_primary, E'\\n' ORDER BY b.canonical_key)
              FROM public.product_barcodes b JOIN public.products p ON p.id = b.product_id WHERE p.sku = '${sku}';`);
      const formulaJson = JSON.stringify([
        { symbology: 'CODE_128', barcode: code128 },
        { symbology: 'CODE_128', barcode: semi128 },
        { symbology: 'UNKNOWN', barcode: semiUnknown },
      ]);
      const posted = await owner.rpc('rpc_create_and_post_inventory_transaction', {
        p_transaction_type: 'stock_in',
        p_idempotency_key: randomUUID(),
        p_items: [
          {
            product_id: exp.id,
            entered_quantity: '6',
            unit_cost: '1250.5',
            batch_number: `EB-${tag}`,
            expiry_date: expiryDate,
          },
          { product_id: formula.id, entered_quantity: '2.5', unit_cost: '100' },
        ],
        p_reference_number: `REF-${tag}`,
      });
      expect(posted.error).toBeNull();

      // ---------------------------------------------------------------------------------------
      // 1. Auth failure: an unauthenticated request never receives data.
      // ---------------------------------------------------------------------------------------
      const anon = await request.get('/api/exports/products?format=csv');
      expect(anon.status()).toBe(401);
      expect(await anon.json()).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
      expect(anon.headers()['cache-control']).toBe('no-store');

      await page.goto('/id/login');
      await page.locator('#login-email').fill(TEST_OWNER_EMAIL);
      await page.locator('#login-password').fill(TEST_OWNER_PASSWORD);
      await page.getByRole('button', { name: 'Masuk' }).click();
      await expect(page).toHaveURL(/\/(id|en)\/dashboard$/);
      await page.goto('/id/import-export');
      const panel = page.getByTestId('export-panel');
      await expect(panel).toBeVisible();
      await expect(panel.getByTestId('export-format-xlsx')).toBeChecked();
      await expect(panel.getByTestId('export-limit-note')).toContainText('10.000');
      await expectNoHorizontalOverflow(page);

      // ---------------------------------------------------------------------------------------
      // 2. Products CSV: filename, protected formula-like text, leading zeros, secondary barcodes.
      // ---------------------------------------------------------------------------------------
      const pCsv = await exportVia(page, 'products', 'csv');
      await expect(panel.getByTestId('export-csv-warning')).toBeVisible();
      expect(pCsv.filename).toMatch(/^stockwise_products_\d{8}_\d{6}\.csv$/);
      await expect(panel.getByTestId('export-filename')).toHaveText(pCsv.filename);
      expect(pCsv.bytes.subarray(0, 3).toString('hex')).toBe('efbbbf');
      const pRows = parseCsv(pCsv.bytes.toString('utf8'));
      expect(pRows).toHaveLength(pCsv.count);
      expect(pCsv.count).toBe(
        Number(psql(`SELECT count(*) FROM public.products WHERE is_active;`)),
      );
      const fRow = pRows.find((r) => r.sku === `'${formula.sku}`);
      expect(fRow, 'formula-like SKU is apostrophe-protected in CSV').toBeDefined();
      expect(fRow!.product_name).toBe(`'=HYPERLINK("http://evil","x") ${tag}`);
      expect(fRow!.barcode).toBe(ean);
      expect(fRow!.barcode.startsWith('00')).toBe(true);
      expect(fRow!.barcode_symbology).toBe('EAN_13');
      // Legacy column: only ';'-free entries; JSON column: every secondary barcode, exact.
      expect(fRow!.secondary_barcodes).toBe(`CODE_128:${code128}`);
      expect(fRow!.secondary_barcodes_json).toBe(formulaJson);
      await expect(panel.getByTestId('export-json-only-barcodes')).toContainText(
        'secondary_barcodes_json',
      );
      expect(fRow!.purchase_price).toBe('1234.5678');
      expect(fRow!.selling_price).toBe('0.0000');
      await expect(panel.getByTestId('export-truncated')).toHaveCount(0);
      await expectNoHorizontalOverflow(page);

      // ---------------------------------------------------------------------------------------
      // 3. Products XLSX: exact values (formula-like SKU round-trips exactly as a string cell).
      // ---------------------------------------------------------------------------------------
      const pXlsx = await exportVia(page, 'products', 'xlsx');
      await expect(panel.getByTestId('export-csv-warning')).toHaveCount(0);
      expect(pXlsx.filename).toMatch(/^stockwise_products_\d{8}_\d{6}\.xlsx$/);
      const parsedX = await parseProductsImportBytes(new Uint8Array(pXlsx.bytes), 'xlsx');
      expect(parsedX.ok).toBe(true);
      if (!parsedX.ok) return;
      expect(parsedX.rows).toHaveLength(pXlsx.count);
      const xRow = parsedX.rows.find((r) => r.rawPayload.sku === formula.sku)?.rawPayload;
      expect(xRow).toBeDefined();
      expect(xRow!.product_name).toBe(`=HYPERLINK("http://evil","x") ${tag}`);
      expect(xRow!.barcode).toBe(ean);
      expect(xRow!.secondary_barcodes).toBe(`CODE_128:${code128}`);
      expect(xRow!.secondary_barcodes_json).toBe(formulaJson);

      // ---------------------------------------------------------------------------------------
      // 4. Current stock, stock-in (business date range) and expiry exports.
      // ---------------------------------------------------------------------------------------
      const cs = parseCsv((await exportVia(page, 'current_stock', 'csv')).bytes.toString('utf8'));
      expect(cs.find((r) => r.sku === exp.sku)).toMatchObject({
        quantity_on_hand: '6.0000',
        average_unit_cost: '1250.5000',
        total_value: '7503.0000',
      });
      expect(cs.find((r) => r.sku === `'${formula.sku}`)).toMatchObject({
        quantity_on_hand: '2.5000',
      });

      const sin = await exportVia(page, 'stock_in', 'csv', {
        from: businessDate,
        to: businessDate,
      });
      expect(sin.filename).toContain(`stockwise_stock_in_${businessDate}_to_${businessDate}_`);
      const sinRows = parseCsv(sin.bytes.toString('utf8'));
      expect(sinRows.find((r) => r.sku === exp.sku)).toMatchObject({
        batch_number: `EB-${tag}`,
        expiry_date: expiryDate,
        quantity_delta: '6.0000',
        unit_cost: '1250.5000',
        reference_number: `REF-${tag}`,
      });

      const ex = parseCsv(
        (await exportVia(page, 'expiry', 'csv', { includeArchived: false })).bytes.toString('utf8'),
      );
      expect(ex.find((r) => r.batch_number === `EB-${tag}`)).toMatchObject({
        sku: exp.sku,
        expiry_date: expiryDate,
        days_until_expiry: '20',
        expiry_bucket: 'due_30d',
      });

      // ---------------------------------------------------------------------------------------
      // 5. Empty export: a range with no movements still downloads a header-only file.
      // ---------------------------------------------------------------------------------------
      const empty = await exportVia(page, 'stock_movements', 'xlsx', {
        from: '2000-01-01',
        to: '2000-01-31',
      });
      expect(empty.count).toBe(0);
      await expect(panel.getByTestId('export-success')).toContainText('tidak ada baris');
      await expect(panel.getByTestId('export-truncated')).toHaveCount(0);
      await expectNoHorizontalOverflow(page);

      // ---------------------------------------------------------------------------------------
      // 6. Products Import still works (and leaves an error row for the history export).
      // ---------------------------------------------------------------------------------------
      const importName = `exp4e-products-${tag}.csv`;
      await page.getByTestId('import-type-products').check();
      await page.getByTestId('import-file-input').setInputFiles({
        name: importName,
        mimeType: 'text/csv',
        buffer: Buffer.from(
          'product_name,sku,base_unit,minimum_stock,tracks_expiry\n' +
            `Impor OK ${tag},E2E4E-IMP-${tag},pcs,0,false\n` +
            `Impor Salah ${tag},0099-${tag},satuan-tidak-ada,0,false\n`,
          'utf8',
        ),
      });
      await page.getByTestId('import-upload-validate-button').click();
      await expect(page.getByTestId('import-validation-preview')).toBeVisible({ timeout: 60_000 });
      await expect(page.getByTestId('import-preview-creatable')).toHaveText('1');
      await expect(page.getByTestId('import-preview-invalid')).toHaveText('1');
      await page.getByTestId('import-commit-button').click();
      await expect(page.getByTestId('import-commit-summary')).toContainText('1 produk', {
        timeout: 60_000,
      });
      expect(psql(`SELECT count(*) FROM public.products WHERE sku = 'E2E4E-IMP-${tag}';`)).toBe(
        '1',
      );

      // ---------------------------------------------------------------------------------------
      // 7. Opening Stock Import still works and its history shows the posted transaction.
      // ---------------------------------------------------------------------------------------
      await page.getByTestId('import-start-new-button').click();
      const osName = `exp4e-opening-${tag}.csv`;
      await page.getByTestId('import-type-opening_stock').check();
      await page.getByTestId('import-file-input').setInputFiles({
        name: osName,
        mimeType: 'text/csv',
        buffer: Buffer.from(
          `sku,quantity,unit,unit_cost,batch_number,expiry_date\nE2E4E-IMP-${tag},9,pcs,300,,\n`,
          'utf8',
        ),
      });
      await page.getByTestId('import-upload-validate-button').click();
      await expect(page.getByTestId('import-validation-preview')).toBeVisible({ timeout: 60_000 });
      await page.getByTestId('import-commit-button').click();
      await expect(page.getByTestId('import-commit-summary-text')).toContainText('1 baris', {
        timeout: 60_000,
      });

      await page.reload();
      const history = page.getByTestId('import-history-panel');
      const osCard = history
        .locator('[data-testid^="import-history-job-"]')
        .filter({ hasText: osName })
        .first();
      await expect(osCard).toBeVisible();
      await osCard.locator('[data-testid^="import-history-toggle-"]').click();
      await expect(osCard.locator('[data-testid^="import-history-transactions-"]')).toContainText(
        'TRX-OPN-',
      );

      // ---------------------------------------------------------------------------------------
      // 8. Import Errors export from history (per job, CSV and XLSX).
      // ---------------------------------------------------------------------------------------
      const prodCard = history
        .locator('[data-testid^="import-history-job-"]')
        .filter({ hasText: importName })
        .first();
      await expect(prodCard).toBeVisible();
      const errCsvBtn = prodCard.locator('[data-testid^="import-errors-export-csv-"]');
      const errDownloadPromise = page.waitForEvent('download');
      await errCsvBtn.click();
      const errDownload = await errDownloadPromise;
      await expect(
        prodCard.locator('[data-testid^="import-errors-export-success-"]'),
      ).toContainText('1 baris');
      expect(errDownload.suggestedFilename()).toMatch(
        /^stockwise_import_errors_[0-9a-f]{8}_\d{8}_\d{6}\.csv$/,
      );
      const errRows = parseCsv((await readDownload(errDownload)).toString('utf8'));
      expect(errRows).toHaveLength(1);
      expect(errRows[0]).toMatchObject({ row_number: '2', sku: `0099-${tag}` });
      expect(errRows[0]!.error_messages.length).toBeGreaterThan(0);
      expect(JSON.parse(errRows[0]!.raw_data)).toMatchObject({ base_unit: 'satuan-tidak-ada' });
      // Opening Stock job without error rows offers no error export.
      await expect(osCard.locator('[data-testid^="import-errors-export-"]')).toHaveCount(0);
      await expectNoHorizontalOverflow(page);

      // ---------------------------------------------------------------------------------------
      // 8b. Lossless round trip through the UI: download the Products export, retire the original
      //     identities, upload the SAME file to Products Import (skip duplicates) -> identical
      //     barcode identities. Desktop uses XLSX, mobile uses CSV.
      // ---------------------------------------------------------------------------------------
      await page.goto('/id/import-export');
      await expect(panel).toBeVisible();
      const rtFormat = mobile ? 'csv' : 'xlsx';
      const rtBefore = identitiesOf(rt.sku);
      expect(rtBefore.split('\n')).toHaveLength(rtBarcodes.length);
      const rtExport = await exportVia(page, 'products', rtFormat);
      psql(`DELETE FROM public.product_barcodes WHERE product_id = '${rt.id}';
            UPDATE public.products SET sku = '${rt.sku}-OLD', is_active = false, archived_at = now() WHERE id = '${rt.id}';`);
      await page.getByTestId('import-type-products').check();
      await page.getByTestId('import-duplicate-policy').selectOption('skip');
      await page.getByTestId('import-file-input').setInputFiles({
        name: `roundtrip-${tag}.${rtFormat}`,
        mimeType:
          rtFormat === 'csv'
            ? 'text/csv'
            : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        buffer: rtExport.bytes,
      });
      await page.getByTestId('import-upload-validate-button').click();
      await expect(page.getByTestId('import-validation-preview')).toBeVisible({ timeout: 60_000 });
      // Every other exported product already exists and is skipped: exactly one product is created.
      await expect(page.getByTestId('import-preview-creatable')).toHaveText('1');
      await page.getByTestId('import-commit-button').click();
      await expect(page.getByTestId('import-commit-summary')).toContainText('1 produk', {
        timeout: 60_000,
      });
      expect(identitiesOf(rt.sku)).toBe(rtBefore);
      expect(
        psql(
          `SELECT count(*) FROM public.product_barcodes WHERE barcode IN (${rtBarcodes.map(([, bc]) => `'${bc}'`).join(',')});`,
        ),
      ).toBe(String(rtBarcodes.length));
      await expectNoHorizontalOverflow(page);

      // ---------------------------------------------------------------------------------------
      // 9. Exactly 10,000 rows: complete, no truncation warning.
      // ---------------------------------------------------------------------------------------
      const active = Number(psql(`SELECT count(*) FROM public.products WHERE is_active;`));
      expect(active).toBeLessThan(10_000);
      psql(`INSERT INTO public.products (sku, name, base_unit_id, min_stock_level, is_active)
            SELECT '${bulkPrefix}' || lpad(g::text, 5, '0'), 'Bulk ' || g, '${UNIT_PCS}', 0, true
            FROM generate_series(1, ${10_000 - active}) g;`);
      const exact = await exportVia(page, 'products', 'csv');
      expect(exact.count).toBe(10_000);
      expect(parseCsv(exact.bytes.toString('utf8'))).toHaveLength(10_000);
      await expect(panel.getByTestId('export-success')).toContainText('10.000');
      await expect(panel.getByTestId('export-truncated')).toHaveCount(0);

      // ---------------------------------------------------------------------------------------
      // 10. More than 10,000 rows: first 10,000 exported + visible truncation warning.
      // ---------------------------------------------------------------------------------------
      psql(`INSERT INTO public.products (sku, name, base_unit_id, min_stock_level, is_active)
            VALUES ('${bulkPrefix}99999', 'Bulk last', '${UNIT_PCS}', 0, true);`);
      const over = await exportVia(page, 'products', 'xlsx');
      expect(over.count).toBe(10_000);
      await expect(panel.getByTestId('export-truncated')).toBeVisible();
      await expect(panel.getByTestId('export-truncated')).toContainText('10.000');
      const overParsed = await parseProductsImportBytes(new Uint8Array(over.bytes), 'xlsx');
      expect(overParsed.ok && overParsed.rows.length).toBe(10_000);
      expect(
        overParsed.ok && overParsed.rows.some((r) => r.rawPayload.sku === `${bulkPrefix}99999`),
      ).toBe(false);
      await expectNoHorizontalOverflow(page);
      psql(
        `UPDATE public.products SET is_active = false, archived_at = now() WHERE sku LIKE '${bulkPrefix}%';`,
      );

      // ---------------------------------------------------------------------------------------
      // 11. Active backup/maintenance: localized notice, export still works (read-only).
      // ---------------------------------------------------------------------------------------
      setSystemState('active', 'backup', ownerId);
      await page.reload();
      await expect(panel.getByTestId('export-maintenance-notice')).toBeVisible();
      await expect(page.getByTestId('import-maintenance-locked')).toBeVisible();
      const during = await exportVia(page, 'current_stock', 'xlsx');
      expect(during.count).toBeGreaterThan(0);

      // ---------------------------------------------------------------------------------------
      // 12. recovery_required: fails closed in the UI and at the API.
      // ---------------------------------------------------------------------------------------
      setSystemState('recovery_required', 'backup', ownerId);
      await page.reload();
      await expect(panel.getByTestId('export-unavailable')).toBeVisible();
      await expect(panel.getByTestId('export-download')).toBeDisabled();
      const blocked = await page.request.get('/api/exports/products?format=csv');
      expect(blocked.status()).toBe(503);
      expect(await blocked.json()).toMatchObject({
        messageKey: 'importExport.export.errors.systemUnavailable',
      });
      setSystemState('idle', null, ownerId);

      // ---------------------------------------------------------------------------------------
      // 13. Feature disabled: no export UI; API refuses with 403; history stays read-only.
      // ---------------------------------------------------------------------------------------
      expect(
        (
          await owner.rpc('rpc_set_feature_enabled', {
            p_feature_key: 'import_export',
            p_enabled: false,
          })
        ).error,
      ).toBeNull();
      await page.reload();
      await expect(page.getByTestId('import-export-feature-disabled')).toBeVisible();
      await expect(page.getByTestId('export-panel')).toHaveCount(0);
      await expect(page.locator('[data-testid^="import-errors-export-"]')).toHaveCount(0);
      const disabled = await page.request.get('/api/exports/products?format=xlsx');
      expect(disabled.status()).toBe(403);
      expect(await disabled.json()).toMatchObject({ code: 'FEATURE_DISABLED' });
      expect(
        (
          await owner.rpc('rpc_set_feature_enabled', {
            p_feature_key: 'import_export',
            p_enabled: true,
          })
        ).error,
      ).toBeNull();

      // ---------------------------------------------------------------------------------------
      // 14. English UI: localized panel and success text; ID/EN share the same contract.
      // ---------------------------------------------------------------------------------------
      await page.goto('/en/import-export');
      await expect(page.getByTestId('export-panel')).toContainText('Export Data');
      const enExport = await exportVia(page, 'stock_opname', 'csv');
      await expect(page.getByTestId('export-success')).toContainText(
        enExport.count === 0 ? 'no rows' : 'row',
      );
      await expectNoHorizontalOverflow(page);

      // ---------------------------------------------------------------------------------------
      // 15. Exports never touched the ledger: the stock posted above is unchanged.
      // ---------------------------------------------------------------------------------------
      expect(
        psql(
          `SELECT string_agg(quantity_on_hand::text || '@' || average_unit_cost::text, ',' ORDER BY product_id) FROM public.inventory_balances WHERE product_id IN ('${exp.id}', '${formula.id}');`,
        )
          .split(',')
          .sort(),
      ).toEqual(['2.5000@100.0000', '6.0000@1250.5000'].sort());
    } finally {
      setSystemState('idle', null, ownerId);
      await owner.rpc('rpc_set_feature_enabled', {
        p_feature_key: 'import_export',
        p_enabled: true,
      });
      psql(
        `UPDATE public.products SET is_active = false, archived_at = now() WHERE sku LIKE '${bulkPrefix}%' AND is_active;`,
      );
      // Drain the expiry-tracked stock (through the engine) so later specs can disable expiry_tracking.
      const qty = psql(
        `SELECT COALESCE(sum(quantity_on_hand), 0)::text FROM public.inventory_balances WHERE product_id = '${exp.id}';`,
      );
      if (qty !== '0' && qty !== '0.0000') {
        await owner.rpc('rpc_create_and_post_inventory_transaction', {
          p_transaction_type: 'stock_out',
          p_idempotency_key: randomUUID(),
          p_items: [{ product_id: exp.id, entered_quantity: qty }],
          p_reason_code: 'sale',
        });
      }
    }
  });
});
