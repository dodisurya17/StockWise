import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { type Page, expect, test } from '@playwright/test';
import writeExcelFile from 'write-excel-file/node';
import { parseEnvFileContent } from '../../scripts/lib/bootstrap-admin.mjs';
import { computeOpeningStockGroupIdempotencyKey } from '../../src/lib/import-export/idempotency';

/**
 * M4 Phase 4D — Opening Stock Import, real browser, real Next.js server, real Supabase, real M2
 * inventory engine. Nothing on the commit path is mocked: the single network interception below lets
 * the real /commit request reach the server and commit, and only REPLACES THE RESPONSE with a 500,
 * reproducing a lost response so the retry can be proven not to duplicate transactions.
 */

const TEST_OWNER_EMAIL = process.env.E2E_OWNER_EMAIL ?? 'e2e-owner@stockwise.local';
const TEST_OWNER_PASSWORD = process.env.E2E_OWNER_PASSWORD ?? 'StockWiseE2E123';
const TEST_OWNER_NAME = 'E2E Owner';
const DB_CONTAINER = process.env.STOCKWISE_DB_CONTAINER ?? 'supabase_db_StockWise';
const UNIT_PCS = '00000000-0000-4000-8000-000000000101';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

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

function psql(sql: string): string {
  return execFileSync(
    'docker',
    ['exec', '-i', DB_CONTAINER, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-At'],
    { input: `\\set ON_ERROR_STOP 1\n${sql}`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
  ).trim();
}

function setMaintenance(active: boolean, ownerId: string) {
  psql(
    active
      ? `UPDATE private.system_operations SET state='active', operation_id=gen_random_uuid(), operation_type='backup', owner_id='${ownerId}', fencing_token=fencing_token+1, started_at=now(), heartbeat_at=now(), lease_expires_at=now()+interval '5 minutes' WHERE id=1;`
      : `UPDATE private.system_operations SET state='idle', operation_id=NULL, operation_type=NULL, owner_id=NULL, started_at=NULL, heartbeat_at=NULL, lease_expires_at=NULL WHERE id=1;`,
  );
}

interface Ledger {
  tx: number;
  moves: number;
  batches: string;
  bal: string;
}

/** Persisted ledger fingerprint for a set of products (transactions, movements, batches, balances). */
function ledger(productIds: string[]): Ledger {
  const ids = `ARRAY[${productIds.map((p) => `'${p}'`).join(',')}]::uuid[]`;
  return JSON.parse(
    psql(`SELECT json_build_object(
      'tx', (SELECT count(DISTINCT transaction_id) FROM public.inventory_transaction_items WHERE product_id = ANY(${ids})),
      'moves', (SELECT count(*) FROM public.stock_movements WHERE product_id = ANY(${ids})),
      'batches', (SELECT COALESCE(string_agg(batch_number || '=' || COALESCE(expiry_date::text, ''), ',' ORDER BY batch_number), '') FROM public.stock_batches WHERE product_id = ANY(${ids})),
      'bal', (SELECT COALESCE(string_agg(product_id::text || ':' || quantity_on_hand || '@' || average_unit_cost, ',' ORDER BY product_id), '') FROM public.inventory_balances WHERE product_id = ANY(${ids})));`),
  ) as Ledger;
}

function jobIdByFilename(filename: string): string {
  return psql(`SELECT id FROM public.import_jobs WHERE original_filename = '${filename}';`);
}

/** Opening-stock transaction numbers for a job's product groups, looked up by deterministic group key. */
function groupTransactionNumbers(jobId: string, productIds: string[]): string[] {
  return productIds.map((pid) =>
    psql(
      `SELECT string_agg(transaction_number, ',') FROM public.inventory_transactions WHERE transaction_type = 'opening_stock' AND idempotency_key = '${computeOpeningStockGroupIdempotencyKey(jobId, pid)}';`,
    ),
  );
}

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(overflow).toBe(false);
}

async function uploadAndValidate(
  page: Page,
  file: { name: string; mimeType: string; buffer: Buffer },
  policy: 'reject' | 'skip' = 'reject',
) {
  await page.getByTestId('import-type-opening_stock').check();
  await expect(page.getByTestId('import-opening-stock-atomic-notice')).toBeVisible();
  await page.getByTestId('import-duplicate-policy').selectOption(policy);
  await page.getByTestId('import-file-input').setInputFiles(file);
  await page.getByTestId('import-upload-validate-button').click();
  await expect(page.getByTestId('import-validation-preview')).toBeVisible({ timeout: 30_000 });
}

test.describe.serial('Milestone 4 Phase 4D - Opening Stock Import End-to-End', () => {
  test.setTimeout(300_000);

  test.beforeAll(async () => {
    const { url, secretKey } = getLocalSupabaseAdminConfig();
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
          business_name: 'Toko Phase 4D Opening Stock E2E',
          default_unit_id: UNIT_PCS,
          onboarding_step: 5,
          onboarding_completed: true,
          onboarding_completed_at: new Date().toISOString(),
        })
        .eq('id', 1);
    }
  });

  test('imports opening stock via CSV & XLSX with per-product atomic transactions, row errors, group failure isolation, lost-response retry, history transaction numbers, cancel, and expiry/import/maintenance guards on desktop & 360px mobile', async ({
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

    const flagState = async (key: string) =>
      Boolean(
        (await admin.from('feature_flags').select('enabled').eq('feature_key', key).single()).data
          ?.enabled,
      );
    const initialImport = await flagState('import_export');

    const tag = `${testInfo.project.name === 'mobile-chromium' ? 'M' : 'D'}${randomUUID().slice(0, 5).toUpperCase()}`;
    const createProduct = (key: string, expiry = false) => {
      const id = randomUUID();
      const sku = `E2E4D-${tag}-${key}`;
      psql(`INSERT INTO public.products (id, sku, name, base_unit_id, tracks_expiry, is_active)
            VALUES ('${id}', '${sku}', 'Stok Awal ${key} ${tag}', '${UNIT_PCS}', ${expiry}, true);`);
      return { id, sku };
    };
    const csvFile = (name: string, lines: string[]) => ({
      name,
      mimeType: 'text/csv',
      buffer: Buffer.from(lines.join('\n'), 'utf8'),
    });

    try {
      for (const key of ['import_export', 'expiry_tracking']) {
        expect(
          (await owner.rpc('rpc_set_feature_enabled', { p_feature_key: key, p_enabled: true }))
            .error,
        ).toBeNull();
      }

      await page.goto('/id/login');
      await page.locator('#login-email').fill(TEST_OWNER_EMAIL);
      await page.locator('#login-password').fill(TEST_OWNER_PASSWORD);
      await page.getByRole('button', { name: 'Masuk' }).click();
      await expect(page).toHaveURL(/\/(id|en)\/dashboard$/);
      await page.goto('/id/import-export');
      await expect(page.getByTestId('import-export-workspace')).toBeVisible();

      // ---------------------------------------------------------------------------------------
      // 1. CSV: one product with 3 batches + a second product -> 4 rows, 2 transaction groups
      // ---------------------------------------------------------------------------------------
      const a = createProduct('A', true);
      const b = createProduct('B');
      const csv1Name = `opening-${tag}-multi.csv`;
      await uploadAndValidate(
        page,
        csvFile(csv1Name, [
          'sku,quantity,unit,unit_cost,batch_number,expiry_date',
          `${a.sku},50,pcs,10000,A1-${tag},2027-06-30`,
          `${b.sku},12,pcs,2500,,`,
          `${a.sku},30,pcs,11000,A2-${tag},2027-07-31`,
          `${a.sku},20,pcs,12000,A3-${tag},2027-08-31`,
        ]),
      );
      await expect(page.getByTestId('import-preview-total')).toHaveText('4');
      await expect(page.getByTestId('import-preview-creatable')).toHaveText('4');
      await expect(page.getByTestId('import-preview-invalid')).toHaveText('0');
      await expect(page.getByTestId('import-preview-groups')).toContainText('2');
      await expect(page.getByTestId('import-commit-button')).toContainText('4 baris, 2 produk');
      await expect(page.getByTestId('import-preview-rows')).toContainText(`Batch A2-${tag}`);
      await expectNoHorizontalOverflow(page);
      expect(ledger([a.id, b.id]).tx).toBe(0); // preview never posts anything

      await page.getByTestId('import-commit-button').click();
      await expect(page.getByTestId('import-commit-summary-text')).toContainText(
        '4 baris dicatat dalam 2 transaksi',
        { timeout: 60_000 },
      );
      const job1 = jobIdByFilename(csv1Name);
      const [txA, txB] = groupTransactionNumbers(job1, [a.id, b.id]);
      expect(txA).toMatch(/^TRX-OPN-/);
      expect(txB).toMatch(/^TRX-OPN-/);
      expect(txA).not.toBe(txB);
      const posted = page.getByTestId('import-posted-transactions');
      await expect(posted.locator('li')).toHaveCount(2);
      await expect(posted).toContainText(`${txA} · ${a.sku} (3 baris)`);
      await expect(posted).toContainText(`${txB} · ${b.sku} (1 baris)`);
      await expectNoHorizontalOverflow(page);
      const ledgerAB = ledger([a.id, b.id]);
      expect(ledgerAB.tx).toBe(2);
      expect(ledgerAB.moves).toBe(4);
      expect(ledger([a.id]).bal).toBe(`${a.id}:100.0000@10700.0000`);
      expect(
        psql(
          `SELECT count(DISTINCT created_transaction_id) || '/' || count(*) FROM private.import_job_rows WHERE import_job_id = '${job1}' AND target_product_id = '${a.id}';`,
        ),
      ).toBe('1/3');

      // History shows the actual posted transaction numbers.
      const history = page.getByTestId('import-history-panel');
      const job1Card = history
        .locator('[data-testid^="import-history-job-"]')
        .filter({ hasText: csv1Name })
        .first();
      await expect(job1Card).toBeVisible();
      await job1Card.locator('[data-testid^="import-history-toggle-"]').click();
      const job1Tx = job1Card.locator('[data-testid^="import-history-transactions-"]');
      await expect(job1Tx).toContainText(`${txA} · ${a.sku} (3 baris)`);
      await expect(job1Tx).toContainText(`${txB} · ${b.sku} (1 baris)`);

      // ---------------------------------------------------------------------------------------
      // 2. XLSX: Date cells + numeric cells, multi-batch product + second product
      // ---------------------------------------------------------------------------------------
      const d = createProduct('D', true);
      const e = createProduct('E');
      const xlsxName = `opening-${tag}.xlsx`;
      const xlsxBuf = await writeExcelFile(
        [
          ['sku', 'quantity', 'unit', 'unit_cost', 'batch_number', 'expiry_date'].map((v) => ({
            value: v,
          })),
          [
            { value: d.sku, type: String },
            { value: 7, type: Number },
            { value: 'pcs', type: String },
            { value: 1500.25, type: Number },
            { value: `XD1-${tag}`, type: String },
            { value: new Date(Date.UTC(2027, 10, 30)), type: Date },
          ],
          [
            { value: d.sku, type: String },
            { value: 3, type: Number },
            { value: 'pcs', type: String },
            { value: 1600, type: Number },
            { value: `XD2-${tag}`, type: String },
            { value: new Date(Date.UTC(2027, 11, 31)), type: Date },
          ],
          [
            { value: e.sku, type: String },
            { value: 4, type: Number },
            { value: 'pcs', type: String },
            { value: 900, type: Number },
            { value: '', type: String },
            { value: '', type: String },
          ],
        ],
        { dateFormat: 'yyyy-mm-dd' },
      ).toBuffer();
      await page.getByTestId('import-start-new-button').click();
      await uploadAndValidate(page, {
        name: xlsxName,
        mimeType: XLSX_MIME,
        buffer: Buffer.from(xlsxBuf),
      });
      await expect(page.getByTestId('import-preview-total')).toHaveText('3');
      await expect(page.getByTestId('import-preview-creatable')).toHaveText('3');
      await expect(page.getByTestId('import-preview-groups')).toContainText('2');
      await page.getByTestId('import-commit-button').click();
      await expect(page.getByTestId('import-commit-summary-text')).toContainText(
        '3 baris dicatat dalam 2 transaksi',
        { timeout: 60_000 },
      );
      expect(ledger([d.id]).batches).toBe(`XD1-${tag}=2027-11-30,XD2-${tag}=2027-12-31`);
      expect(ledger([d.id, e.id]).tx).toBe(2);

      // ---------------------------------------------------------------------------------------
      // 3. Row errors: missing product, missing batch, missing expiry, duplicate batch,
      //    invalid quantity, invalid cost -> then CANCEL before commit (nothing posted)
      // ---------------------------------------------------------------------------------------
      const f = createProduct('F', true);
      const g = createProduct('G', true);
      const h = createProduct('H', true);
      const i = createProduct('I');
      const j = createProduct('J');
      const k = createProduct('K');
      const errName = `opening-${tag}-errors.csv`;
      await page.getByTestId('import-start-new-button').click();
      await uploadAndValidate(
        page,
        csvFile(errName, [
          'sku,quantity,unit,unit_cost,batch_number,expiry_date',
          `E2E4D-${tag}-MISSING,5,pcs,100,,`,
          `${f.sku},5,pcs,100,,2027-01-31`,
          `${g.sku},5,pcs,100,G1-${tag},`,
          `${h.sku},5,pcs,100,H1-${tag},2027-01-31`,
          `${h.sku},6,pcs,100,H1-${tag},2027-01-31`,
          `${i.sku},abc,pcs,100,,`,
          `${j.sku},5,pcs,-1,,`,
          `${k.sku},5,pcs,100,,`,
        ]),
      );
      await expect(page.getByTestId('import-preview-total')).toHaveText('8');
      await expect(page.getByTestId('import-preview-creatable')).toHaveText('1');
      await expect(page.getByTestId('import-preview-invalid')).toHaveText('7');
      await expect(page.getByTestId('import-preview-groups')).toContainText('1');
      await page.getByTestId('import-preview-filter-invalid').click();
      const errRows = page.getByTestId('import-preview-rows');
      await expect(errRows).toContainText('tidak ditemukan');
      await expect(errRows).toContainText('Nomor batch wajib diisi');
      await expect(errRows).toContainText('Tanggal kedaluwarsa wajib diisi');
      await expect(errRows).toContainText('duplikat dengan baris #4');
      await expect(errRows).toContainText('Semua baris satu produk dicatat bersama');
      await expect(errRows).toContainText('Jumlah "abc"');
      await expect(errRows).toContainText('Harga satuan "-1"');
      await expectNoHorizontalOverflow(page);

      await page.getByTestId('import-cancel-button').click();
      const errJob = jobIdByFilename(errName);
      await expect
        .poll(() => psql(`SELECT status FROM public.import_jobs WHERE id = '${errJob}';`))
        .toBe('cancelled');
      expect(ledger([f.id, g.id, h.id, i.id, j.id, k.id])).toEqual({
        tx: 0,
        moves: 0,
        batches: '',
        bal: '',
      });

      // ---------------------------------------------------------------------------------------
      // 4. Group failure isolation: batch conflict created AFTER preview fails product L's whole
      //    group (both batches) while product N still posts.
      // ---------------------------------------------------------------------------------------
      const l = createProduct('L', true);
      const n = createProduct('N');
      const isoName = `opening-${tag}-isolation.csv`;
      await page.getByTestId('import-start-new-button').click();
      await uploadAndValidate(
        page,
        csvFile(isoName, [
          'sku,quantity,unit,unit_cost,batch_number,expiry_date',
          `${l.sku},10,pcs,100,L1-${tag},2027-01-31`,
          `${l.sku},20,pcs,200,L2-${tag},2027-02-28`,
          `${n.sku},8,pcs,300,,`,
        ]),
      );
      await expect(page.getByTestId('import-preview-creatable')).toHaveText('3');
      const conflict = await owner.rpc('rpc_create_and_post_inventory_transaction', {
        p_transaction_type: 'stock_in',
        p_idempotency_key: randomUUID(),
        p_items: [
          {
            product_id: l.id,
            entered_quantity: '5',
            unit_cost: '150',
            batch_number: `L2-${tag}`,
            expiry_date: '2027-12-31',
          },
        ],
      });
      expect(conflict.error).toBeNull();
      const lBefore = ledger([l.id]);
      await page.getByTestId('import-commit-button').click();
      await expect(page.getByTestId('import-commit-summary-text')).toContainText(
        '1 baris dicatat dalam 1 transaksi',
        { timeout: 60_000 },
      );
      await expect(page.getByTestId('import-commit-summary-text')).toContainText(
        '2 baris error/gagal',
      );
      expect(ledger([l.id])).toEqual(lBefore); // no L1 batch, no movement, balance unchanged
      expect(lBefore.batches).toBe(`L2-${tag}=2027-12-31`);
      const isoJob = jobIdByFilename(isoName);
      const [txL, txN] = groupTransactionNumbers(isoJob, [l.id, n.id]);
      expect(txL).toBe('');
      expect(txN).toMatch(/^TRX-OPN-/);
      await expect(page.getByTestId('import-posted-transactions')).toContainText(
        `${txN} · ${n.sku}`,
      );

      // ---------------------------------------------------------------------------------------
      // 5. Lost commit response: 26 product groups -> chunk 1 (25 groups) REALLY commits on the
      //    server but the browser receives a 500; Retry finishes the job without duplicates.
      // ---------------------------------------------------------------------------------------
      const many = Array.from({ length: 26 }, (_, idx) => createProduct(`R${idx}`));
      const retryName = `opening-${tag}-retry.csv`;
      await page.getByTestId('import-start-new-button').click();
      await uploadAndValidate(
        page,
        csvFile(retryName, [
          'sku,quantity,unit,unit_cost',
          ...many.map((p, idx) => `${p.sku},${idx + 1},pcs,1000`),
        ]),
      );
      await expect(page.getByTestId('import-preview-groups')).toContainText('26');
      let lostOnce = true;
      await page.route('**/api/imports/*/commit', async (route) => {
        if (lostOnce) {
          lostOnce = false;
          const real = await route.fetch(); // the real commit executes on the server
          expect(real.status()).toBe(200);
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
      await expect(page.getByTestId('import-workflow-error')).toBeVisible({ timeout: 60_000 });
      await expect(page.getByTestId('import-commit-summary')).toHaveCount(0);
      const retryJob = jobIdByFilename(retryName);
      expect(
        Number(
          psql(
            `SELECT count(DISTINCT created_transaction_id) FROM private.import_job_rows WHERE import_job_id = '${retryJob}' AND created_transaction_id IS NOT NULL;`,
          ),
        ),
      ).toBe(25);
      await page.getByTestId('import-retry-commit-button').click();
      await expect(page.getByTestId('import-commit-summary-text')).toContainText(
        '26 baris dicatat dalam 26 transaksi',
        { timeout: 60_000 },
      );
      await page.unroute('**/api/imports/*/commit');
      const retryTx = groupTransactionNumbers(
        retryJob,
        many.map((p) => p.id),
      );
      expect(retryTx.every((t) => /^TRX-OPN-[^,]+$/.test(t))).toBe(true); // exactly one per group
      expect(new Set(retryTx).size).toBe(26);
      expect(ledger(many.map((p) => p.id)).tx).toBe(26);
      // The summary lists ALL 26 numbers from the database, including the lost chunk's 25.
      const retryList = page.getByTestId('import-posted-transactions');
      await expect(retryList.locator('li')).toHaveCount(26);
      for (const number of retryTx) await expect(retryList).toContainText(number);
      await expect(page.getByTestId('import-workflow-error')).toHaveCount(0);

      // ---------------------------------------------------------------------------------------
      // 5b. Lost response on the FINAL chunk: the server completes the whole job, the browser
      //     gets a 500. Retry must show the authoritative completed summary (no error) and must
      //     not post anything again.
      // ---------------------------------------------------------------------------------------
      const fa = createProduct('FA', true);
      const fb = createProduct('FB');
      const finalName = `opening-${tag}-final-lost.csv`;
      await page.getByTestId('import-start-new-button').click();
      await uploadAndValidate(
        page,
        csvFile(finalName, [
          'sku,quantity,unit,unit_cost,batch_number,expiry_date',
          `${fa.sku},3,pcs,500,FA1-${tag},2027-05-31`,
          `${fa.sku},2,pcs,700,FA2-${tag},2027-06-30`,
          `${fb.sku},9,pcs,250,,`,
        ]),
      );
      await expect(page.getByTestId('import-preview-groups')).toContainText('2');
      let lostFinal = true;
      await page.route('**/api/imports/*/commit', async (route) => {
        if (lostFinal) {
          lostFinal = false;
          const real = await route.fetch(); // the real final chunk completes the job on the server
          expect(real.status()).toBe(200);
          expect(((await real.json()) as { data: { done: boolean } }).data.done).toBe(true);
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
      await expect(page.getByTestId('import-workflow-error')).toBeVisible({ timeout: 60_000 });
      const finalJob = jobIdByFilename(finalName);
      expect(psql(`SELECT status FROM public.import_jobs WHERE id = '${finalJob}';`)).toBe(
        'completed',
      );
      const finalLedger = ledger([fa.id, fb.id]);
      const globalMoves = psql(`SELECT count(*) FROM public.stock_movements;`);
      const globalTx = psql(`SELECT count(*) FROM public.inventory_transactions;`);
      expect(finalLedger.tx).toBe(2);

      const commitsAfterLoss: string[] = [];
      page.on('request', (req) => {
        if (req.url().includes('/commit')) commitsAfterLoss.push(req.url());
      });
      await page.getByTestId('import-retry-commit-button').click();
      await expect(page.getByTestId('import-commit-summary-text')).toContainText(
        'Impor stok awal selesai. 3 baris dicatat dalam 2 transaksi',
        { timeout: 60_000 },
      );
      await expect(page.getByTestId('import-workflow-error')).toHaveCount(0);
      const [txFa, txFb] = groupTransactionNumbers(finalJob, [fa.id, fb.id]);
      const finalList = page.getByTestId('import-posted-transactions');
      await expect(finalList.locator('li')).toHaveCount(2);
      await expect(finalList).toContainText(`${txFa} · ${fa.sku} (2 baris)`);
      await expect(finalList).toContainText(`${txFb} · ${fb.sku} (1 baris)`);
      expect(commitsAfterLoss).toEqual([]); // recovery never re-sent /commit
      expect(ledger([fa.id, fb.id])).toEqual(finalLedger);
      expect(psql(`SELECT count(*) FROM public.stock_movements;`)).toBe(globalMoves);
      expect(psql(`SELECT count(*) FROM public.inventory_transactions;`)).toBe(globalTx);
      await expectNoHorizontalOverflow(page);
      await page.unroute('**/api/imports/*/commit');

      // ---------------------------------------------------------------------------------------
      // 5c. Products Import: same lost FINAL response -> authoritative products summary, each
      //     product created exactly once, zero inventory side effects.
      // ---------------------------------------------------------------------------------------
      const prodSkus = [`E2E4D-${tag}-PL1`, `E2E4D-${tag}-PL2`];
      const prodName = `products-${tag}-final-lost.csv`;
      await page.getByTestId('import-start-new-button').click();
      await page.getByTestId('import-type-products').check();
      await page.getByTestId('import-duplicate-policy').selectOption('reject');
      await page
        .getByTestId('import-file-input')
        .setInputFiles(
          csvFile(prodName, [
            'product_name,sku,base_unit,minimum_stock,tracks_expiry',
            `Produk Hilang 1 ${tag},${prodSkus[0]},pcs,0,false`,
            `Produk Hilang 2 ${tag},${prodSkus[1]},pcs,0,false`,
          ]),
        );
      await page.getByTestId('import-upload-validate-button').click();
      await expect(page.getByTestId('import-preview-creatable')).toHaveText('2', {
        timeout: 30_000,
      });
      let lostProducts = true;
      await page.route('**/api/imports/*/commit', async (route) => {
        if (lostProducts) {
          lostProducts = false;
          const real = await route.fetch();
          expect(real.status()).toBe(200);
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
      await expect(page.getByTestId('import-workflow-error')).toBeVisible({ timeout: 60_000 });
      expect(
        psql(`SELECT status FROM public.import_jobs WHERE id = '${jobIdByFilename(prodName)}';`),
      ).toBe('completed');
      await page.getByTestId('import-retry-commit-button').click();
      await expect(page.getByTestId('import-commit-summary')).toContainText(
        'Impor produk selesai. 2 produk baru dibuat, 0 dilewati.',
        { timeout: 60_000 },
      );
      await expect(page.getByTestId('import-workflow-error')).toHaveCount(0);
      await page.unroute('**/api/imports/*/commit');
      const prodIds = psql(
        `SELECT string_agg(id::text, ',') FROM public.products WHERE sku IN ('${prodSkus.join("','")}');`,
      ).split(',');
      expect(prodIds).toHaveLength(2);
      expect(ledger(prodIds)).toEqual({ tx: 0, moves: 0, batches: '', bal: '' });

      // ---------------------------------------------------------------------------------------
      // 6. Expiry feature disabled -> expiry-tracked rows rejected at validation, others postable.
      //    Disabling requires zero positive expiry-tracked stock: drain it through the real engine.
      // ---------------------------------------------------------------------------------------
      const positive = JSON.parse(
        psql(`SELECT COALESCE(json_agg(json_build_object('p', b.product_id, 'b', b.batch_id, 'q', b.quantity_on_hand::text, 'expired', sb.expiry_date < current_date)), '[]')
              FROM public.batch_inventory_balances b JOIN public.stock_batches sb ON sb.id = b.batch_id
              WHERE b.quantity_on_hand > 0;`),
      ) as { p: string; b: string; q: string; expired: boolean }[];
      for (const row of positive) {
        const drained = await owner.rpc('rpc_create_and_post_inventory_transaction', {
          p_transaction_type: 'stock_out',
          p_idempotency_key: randomUUID(),
          p_reason_code: row.expired ? 'expired' : 'other',
          p_notes: 'E2E 4D: drain expiry stock so expiry_tracking can be disabled',
          p_items: [{ product_id: row.p, batch_id: row.b, entered_quantity: row.q }],
        });
        expect(drained.error).toBeNull();
      }
      const expiryOff = await owner.rpc('rpc_set_feature_enabled', {
        p_feature_key: 'expiry_tracking',
        p_enabled: false,
      });
      expect(expiryOff.error).toBeNull();
      try {
        const p = createProduct('P', true);
        const q = createProduct('Q');
        const noExpName = `opening-${tag}-noexpiry.csv`;
        await page.goto('/id/import-export');
        await uploadAndValidate(
          page,
          csvFile(noExpName, [
            'sku,quantity,unit,unit_cost,batch_number,expiry_date',
            `${p.sku},5,pcs,100,P1-${tag},2027-01-31`,
            `${q.sku},5,pcs,100,,`,
          ]),
        );
        await expect(page.getByTestId('import-preview-invalid')).toHaveText('1');
        await expect(page.getByTestId('import-preview-creatable')).toHaveText('1');
        await page.getByTestId('import-preview-filter-invalid').click();
        await expect(page.getByTestId('import-preview-rows')).toContainText(
          'fitur Peringatan Kedaluwarsa sedang nonaktif',
        );
        await page.getByTestId('import-cancel-button').click();
        await expect
          .poll(() =>
            psql(
              `SELECT status FROM public.import_jobs WHERE id = '${jobIdByFilename(noExpName)}';`,
            ),
          )
          .toBe('cancelled');
        expect(ledger([p.id, q.id]).tx).toBe(0);
      } finally {
        await owner.rpc('rpc_set_feature_enabled', {
          p_feature_key: 'expiry_tracking',
          p_enabled: true,
        });
      }

      // ---------------------------------------------------------------------------------------
      // 7. Maintenance: locked banner, upload/validate disabled
      // ---------------------------------------------------------------------------------------
      try {
        setMaintenance(true, ownerId);
        await page.goto('/id/import-export');
        await expect(page.getByTestId('import-maintenance-locked')).toBeVisible();
        await expect(page.getByTestId('import-upload-validate-button')).toBeDisabled();
      } finally {
        setMaintenance(false, ownerId);
      }

      // ---------------------------------------------------------------------------------------
      // 8. import_export disabled: workspace hidden, read-only history keeps transaction numbers
      // ---------------------------------------------------------------------------------------
      expect(
        (
          await owner.rpc('rpc_set_feature_enabled', {
            p_feature_key: 'import_export',
            p_enabled: false,
          })
        ).error,
      ).toBeNull();
      await page.goto('/id/import-export');
      await expect(page.getByTestId('import-export-feature-disabled')).toBeVisible();
      await expect(page.getByTestId('import-export-workspace')).toHaveCount(0);
      const roCard = page
        .getByTestId('import-history-panel')
        .locator('[data-testid^="import-history-job-"]')
        .filter({ hasText: csv1Name })
        .first();
      await roCard.locator('[data-testid^="import-history-toggle-"]').click();
      await expect(roCard.locator('[data-testid^="import-history-transactions-"]')).toContainText(
        txA!,
      );
      await expectNoHorizontalOverflow(page);

      // Reconciliation stays consistent after everything above.
      expect(
        (
          await owner.rpc('rpc_set_feature_enabled', {
            p_feature_key: 'import_export',
            p_enabled: true,
          })
        ).error,
      ).toBeNull();
      const recon = await owner.rpc('rpc_reconcile_inventory_balance', {});
      expect(recon.error).toBeNull();
      expect(recon.data).toMatchObject({ is_consistent: true });
    } finally {
      setMaintenance(false, ownerId);
      // expiry_tracking stays enabled: expiry stock created above blocks disabling it again.
      await owner.rpc('rpc_set_feature_enabled', {
        p_feature_key: 'expiry_tracking',
        p_enabled: true,
      });
      await owner.rpc('rpc_set_feature_enabled', {
        p_feature_key: 'import_export',
        p_enabled: initialImport,
      });
    }
  });
});
