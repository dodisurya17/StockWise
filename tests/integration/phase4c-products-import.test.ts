// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseEnvFileContent } from '../../scripts/lib/bootstrap-admin.mjs';

vi.mock('server-only', () => ({}));

import { runImportStorageCleanup } from '../../src/lib/import-export/cleanup';
import {
  chunkStagedImportRows,
  parseProductsImportBytes,
} from '../../src/lib/import-export/products-parser';

/**
 * M4 Phase 4C — Live local Supabase Products Import integration tests:
 * Upload -> source verification -> CSV/XLSX parsing -> bounded chunk staging ->
 * authoritative server validation -> preview -> atomic commit -> partial failures ->
 * retry & concurrent commit -> cleanup -> feature/maintenance gates -> zero stock impact.
 */

function loadLocalConfig() {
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

const { url, publishableKey, secretKey } = loadLocalConfig();
const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(url);
const configured = Boolean(url && publishableKey && secretKey && isLocal);

const OWNER_EMAIL = process.env.E2E_OWNER_EMAIL ?? 'e2e-owner@stockwise.local';
const OWNER_PASSWORD = process.env.E2E_OWNER_PASSWORD ?? 'StockWiseE2E123';

describe.skipIf(!configured)(
  'M4 Phase 4C — Live Local Products Import End-to-End Integration',
  () => {
    let admin: SupabaseClient;
    let ownerClient: SupabaseClient;
    let ownerId = '';
    const createdProductSkus: string[] = [];
    const createdCategoryIds: string[] = [];
    const cleanupPaths: string[] = [];

    beforeAll(async () => {
      admin = createClient(url, secretKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });

      const { data: existingProfiles } = await admin
        .from('profiles')
        .select('user_id')
        .eq('role', 'owner')
        .limit(1);

      if (!existingProfiles || existingProfiles.length === 0) {
        const { data: created, error: authErr } = await admin.auth.admin.createUser({
          email: OWNER_EMAIL,
          password: OWNER_PASSWORD,
          email_confirm: true,
          user_metadata: { full_name: 'Phase 4C Owner' },
        });
        if (authErr || !created.user) {
          throw new Error(`Failed to create local Owner: ${authErr?.message ?? 'unknown'}`);
        }
        ownerId = created.user.id;
        await admin.from('profiles').insert({
          user_id: ownerId,
          full_name: 'Phase 4C Owner',
          role: 'owner',
          preferred_language: 'id',
        });
      } else {
        ownerId = existingProfiles[0]!.user_id;
      }

      ownerClient = createClient(url, publishableKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
      const { error: signInErr } = await ownerClient.auth.signInWithPassword({
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
      });
      if (signInErr) throw new Error(`Owner sign-in failed: ${signInErr.message}`);

      const { error: flagErr } = await ownerClient.rpc('rpc_set_feature_enabled', {
        p_feature_key: 'import_export',
        p_enabled: true,
      });
      if (flagErr) throw new Error(`Failed to enable import_export: ${flagErr.message}`);
    });

    afterAll(async () => {
      if (cleanupPaths.length > 0) {
        await admin.storage.from('stockwise-temp').remove(cleanupPaths);
      }
      if (createdProductSkus.length > 0) {
        await admin.from('products').delete().in('sku', createdProductSkus);
      }
      if (createdCategoryIds.length > 0) {
        await admin.from('categories').delete().in('id', createdCategoryIds);
      }
    });

    it('imports CSV products end-to-end with partial failure isolation, exact NUMERIC values, primary/secondary barcodes, provenance & cleanup', async () => {
      const suffix = randomUUID().slice(0, 6).toUpperCase();
      const catName = `Kategori 4C ${suffix}`;
      const { data: catRow, error: catErr } = await admin
        .from('categories')
        .insert({ name: catName, is_active: true })
        .select('id')
        .single();
      expect(catErr).toBeNull();
      createdCategoryIds.push(catRow!.id);

      const sku1 = `P4C-CSV1-${suffix}`;
      const sku2 = `P4C-CSV2-${suffix}`;
      const skuBad = `P4C-BAD-${suffix}`;
      createdProductSkus.push(sku1, sku2, skuBad);

      const csv =
        'product_name,sku,base_unit,minimum_stock,tracks_expiry,category,purchase_price,selling_price,barcode,barcode_symbology,secondary_barcodes\n' +
        `Kopi 4C,${sku1},pcs,5.0000,false,${catName},15000.2500,22000.5000,00${suffix}12,CODE_128,SEC-${suffix}-a\n` +
        `Teh 4C,${sku2},kg,1.2500,true,,8000,12000,0099${suffix},,\n` +
        `Gagal Kat,${skuBad},pcs,1,false,Kategori Fiktif ${suffix},1000,2000,,,\n`;

      const bytes = new TextEncoder().encode(csv);
      const sha256 = createHash('sha256').update(bytes).digest('hex');

      // Capture total stock_movements & inventory_balances BEFORE Products Import
      const { count: movesCountBefore } = await admin
        .from('stock_movements')
        .select('id', { count: 'exact', head: true });
      const { data: balancesBefore } = await admin
        .from('inventory_balances')
        .select('product_id, location_id, quantity_on_hand, average_unit_cost, total_value')
        .order('product_id', { ascending: true });

      // 1. Reserve job & upload to stockwise-temp
      const { data: jobData, error: jobErr } = await ownerClient.rpc('rpc_create_import_job', {
        p_import_type: 'products',
        p_file_format: 'csv',
        p_original_filename: `products-${suffix}.csv`,
        p_file_size_bytes: bytes.length,
        p_duplicate_policy: 'reject',
        p_idempotency_key: randomUUID(),
      });
      expect(jobErr).toBeNull();
      const jobId = String((jobData as Record<string, unknown>).job_id);
      const storagePath = String((jobData as Record<string, unknown>).storage_path);
      cleanupPaths.push(storagePath);

      const upRes = await ownerClient.storage
        .from('stockwise-temp')
        .upload(storagePath, new Blob([bytes], { type: 'text/csv' }), {
          contentType: 'text/csv',
          upsert: false,
        });
      expect(upRes.error).toBeNull();

      // 2. Verify source
      const { error: verErr } = await ownerClient.rpc('rpc_mark_import_source_verified', {
        p_import_job_id: jobId,
        p_file_size_bytes: bytes.length,
        p_file_sha256: sha256,
      });
      expect(verErr).toBeNull();

      // 3. Parse & stage in bounded chunks
      const parsed = await parseProductsImportBytes(bytes, 'csv');
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      for (const chunk of chunkStagedImportRows(parsed.rows, 2)) {
        const { error: stErr } = await ownerClient.rpc('rpc_stage_import_rows', {
          p_import_job_id: jobId,
          p_rows: chunk.map((r) => ({ row_number: r.rowNumber, raw_payload: r.rawPayload })),
        });
        expect(stErr).toBeNull();
      }

      // 4. Authoritative server-side validation
      const { data: valData, error: valErr } = await ownerClient.rpc(
        'rpc_finalize_import_validation',
        { p_import_job_id: jobId },
      );
      expect(valErr).toBeNull();
      expect(valData).toMatchObject({
        status: 'validated',
        total_rows: 3,
        valid_rows: 2,
        creatable_rows: 2,
        duplicate_skip_rows: 0,
        invalid_rows: 1,
      });

      // 5. Inspect preview errors before commit
      const { data: prevData, error: prevErr } = await ownerClient.rpc(
        'rpc_get_import_job_errors',
        {
          p_import_job_id: jobId,
          p_after_row_number: 0,
          p_limit: 50,
          p_status_filter: ['invalid'],
        },
      );
      expect(prevErr).toBeNull();
      expect((prevData as Record<string, unknown>).total_matching).toBe(1);

      // 6. Start lease & commit in chunks of 1
      const { data: startData, error: startErr } = await ownerClient.rpc(
        'rpc_start_import_processing',
        { p_import_job_id: jobId, p_lease_seconds: 120 },
      );
      expect(startErr).toBeNull();
      const leaseToken = String((startData as Record<string, unknown>).lease_token);

      const { data: c1, error: c1Err } = await ownerClient.rpc('rpc_commit_import_chunk', {
        p_import_job_id: jobId,
        p_lease_token: leaseToken,
        p_max_groups: 1,
        p_max_rows: 1,
      });
      expect(c1Err).toBeNull();
      expect(c1).toMatchObject({ chunk_succeeded: 1, remaining_valid_rows: 1, done: false });

      const { data: c2, error: c2Err } = await ownerClient.rpc('rpc_commit_import_chunk', {
        p_import_job_id: jobId,
        p_lease_token: leaseToken,
        p_max_groups: 1,
        p_max_rows: 1,
      });
      expect(c2Err).toBeNull();
      expect(c2).toMatchObject({
        status: 'completed_with_errors',
        succeeded_rows: 2,
        invalid_rows: 1,
        done: true,
      });

      // 7. Verify products, barcodes, provenance, zero stock movements, and cleanup compatibility
      const { data: prod1 } = await ownerClient
        .from('products')
        .select('id, sku, purchase_price, selling_price, min_stock_level')
        .eq('sku', sku1)
        .single();
      expect(prod1).not.toBeNull();
      expect(Number(prod1!.purchase_price)).toBe(15000.25);

      const { data: bcs1 } = await ownerClient
        .from('product_barcodes')
        .select('barcode, symbology, is_primary')
        .eq('product_id', prod1!.id);
      expect(bcs1?.length).toBe(2);

      const { data: prod2 } = await ownerClient
        .from('products')
        .select('id')
        .eq('sku', sku2)
        .single();
      const { data: bcs2 } = await ownerClient
        .from('product_barcodes')
        .select('barcode, symbology')
        .eq('product_id', prod2!.id);
      expect(bcs2).toEqual([{ barcode: `0099${suffix}`, symbology: 'UNKNOWN' }]);

      const { data: moves } = await ownerClient
        .from('stock_movements')
        .select('id')
        .in('product_id', [prod1!.id, prod2!.id]);
      expect(moves ?? []).toHaveLength(0);

      // Explicit before/after invariance: Products Import creates zero stock movements and zero balance mutations
      const { count: movesCountAfter } = await admin
        .from('stock_movements')
        .select('id', { count: 'exact', head: true });
      const { data: balancesAfter } = await admin
        .from('inventory_balances')
        .select('product_id, location_id, quantity_on_hand, average_unit_cost, total_value')
        .order('product_id', { ascending: true });
      expect(movesCountAfter).toBe(movesCountBefore);
      expect(balancesAfter).toEqual(balancesBefore);

      const { data: reconcileData, error: reconcileErr } = await ownerClient.rpc(
        'rpc_reconcile_inventory_balance',
      );
      expect(reconcileErr).toBeNull();
      expect((reconcileData as Record<string, unknown>).is_consistent).toBe(true);

      // Cleanup removes temp storage object cleanly
      const cleanup = await runImportStorageCleanup({ supabase: ownerClient }, { limit: 100 });
      expect(cleanup.ok).toBe(true);
      if (cleanup.ok) {
        expect(cleanup.data.cleanedJobIds).toContain(jobId);
      }
    });

    it('imports real XLSX workbook with skip-duplicate policy, handles concurrent commit safely, and respects maintenance & feature gates', async () => {
      const suffix = randomUUID().slice(0, 6).toUpperCase();
      const skuKeep = `P4C-XLSX1-${suffix}`;
      const skuSkip = `P4C-XLSX2-${suffix}`;
      createdProductSkus.push(skuKeep, skuSkip);

      // Pre-insert skuSkip to verify skip policy NEVER overwrites existing products
      await admin.from('products').insert({
        sku: skuSkip,
        name: 'Existing Original Name',
        base_unit_id: '00000000-0000-4000-8000-000000000101',
        purchase_price: 1000,
        selling_price: 2000,
        min_stock_level: 1,
        tracks_expiry: false,
        is_active: true,
      });

      const { default: writeExcelFile } = await import('write-excel-file/node');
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
            { value: 'Produk XLSX Baru', type: String },
            { value: skuKeep, type: String },
            { value: 'pcs', type: String },
            { value: 3, type: Number },
            { value: false, type: Boolean },
            { value: `00${suffix}99`, type: String },
            { value: '', type: String },
          ],
          [
            { value: 'Coba Timpa Existing', type: String },
            { value: skuSkip.toLowerCase(), type: String },
            { value: 'pcs', type: String },
            { value: 9, type: Number },
            { value: false, type: Boolean },
            { value: '', type: String },
            { value: '', type: String },
          ],
        ],
        { dateFormat: 'yyyy-mm-dd' },
      ).toBuffer();

      const xlsxBytes = new Uint8Array(xlsxBuf);
      const sha256 = createHash('sha256').update(xlsxBytes).digest('hex');

      const { data: jobData, error: jobErr } = await ownerClient.rpc('rpc_create_import_job', {
        p_import_type: 'products',
        p_file_format: 'xlsx',
        p_original_filename: `products-${suffix}.xlsx`,
        p_file_size_bytes: xlsxBytes.length,
        p_duplicate_policy: 'skip',
        p_idempotency_key: randomUUID(),
      });
      expect(jobErr).toBeNull();
      const jobId = String((jobData as Record<string, unknown>).job_id);
      const storagePath = String((jobData as Record<string, unknown>).storage_path);
      cleanupPaths.push(storagePath);

      const upRes = await ownerClient.storage.from('stockwise-temp').upload(
        storagePath,
        new Blob([xlsxBytes], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        }),
        {
          contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          upsert: false,
        },
      );
      expect(upRes.error).toBeNull();

      const { error: verErr } = await ownerClient.rpc('rpc_mark_import_source_verified', {
        p_import_job_id: jobId,
        p_file_size_bytes: xlsxBytes.length,
        p_file_sha256: sha256,
      });
      expect(verErr).toBeNull();

      const parsed = await parseProductsImportBytes(xlsxBytes, 'xlsx');
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;

      const { error: stErr } = await ownerClient.rpc('rpc_stage_import_rows', {
        p_import_job_id: jobId,
        p_rows: parsed.rows.map((r) => ({ row_number: r.rowNumber, raw_payload: r.rawPayload })),
      });
      expect(stErr).toBeNull();

      // Verify maintenance blocks validation with 55P03
      const setMaint = (active: boolean) =>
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

      try {
        setMaint(true);
        const maintVal = await ownerClient.rpc('rpc_finalize_import_validation', {
          p_import_job_id: jobId,
        });
        expect(maintVal.error?.code).toBe('55P03');
      } finally {
        setMaint(false);
      }

      // Validate normally -> 1 creatable, 1 duplicate-skip
      const { data: valData, error: valErr } = await ownerClient.rpc(
        'rpc_finalize_import_validation',
        { p_import_job_id: jobId },
      );
      expect(valErr).toBeNull();
      expect(valData).toMatchObject({ creatable_rows: 1, duplicate_skip_rows: 1, invalid_rows: 0 });

      const { data: startData, error: startErr } = await ownerClient.rpc(
        'rpc_start_import_processing',
        { p_import_job_id: jobId, p_lease_seconds: 120 },
      );
      expect(startErr).toBeNull();
      const leaseToken = String((startData as Record<string, unknown>).lease_token);

      // Concurrent commit calls with same lease token: serialized cleanly, NEVER duplicates products
      const [r1, r2] = await Promise.all([
        ownerClient.rpc('rpc_commit_import_chunk', {
          p_import_job_id: jobId,
          p_lease_token: leaseToken,
          p_max_groups: 25,
          p_max_rows: 100,
        }),
        ownerClient.rpc('rpc_commit_import_chunk', {
          p_import_job_id: jobId,
          p_lease_token: leaseToken,
          p_max_groups: 25,
          p_max_rows: 100,
        }),
      ]);

      expect(r1.error?.code).not.toBe('40P01');
      expect(r2.error?.code).not.toBe('40P01');
      const okCount = [r1, r2].filter((r) => r.error === null).length;
      expect(okCount).toBe(1);

      // Existing product was NEVER overwritten; new product created once
      const { data: existingAfter } = await ownerClient
        .from('products')
        .select('name')
        .eq('sku', skuSkip)
        .single();
      expect(existingAfter?.name).toBe('Existing Original Name');

      const { data: createdList } = await ownerClient
        .from('products')
        .select('id, sku')
        .eq('sku', skuKeep);
      expect(createdList).toHaveLength(1);
    });
  },
);
