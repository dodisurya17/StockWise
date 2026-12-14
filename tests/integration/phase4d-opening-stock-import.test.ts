// @vitest-environment node
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseEnvFileContent } from '../../scripts/lib/bootstrap-admin.mjs';

vi.mock('server-only', () => ({}));
// The real /status Route Handler runs against the real database with the real Owner session client;
// only the cookie-based session lookup (unavailable outside Next.js) is substituted.
const ownerSession = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/security/owner', () => ({
  requireAuthenticatedOwner: async () => ({ supabase: ownerSession.client }),
}));
// Live DB scenarios (lock waits up to ~5 s, stress rounds) exceed vitest's 5 s default.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

import { GET as statusRoute } from '../../src/app/api/imports/[jobId]/status/route';
import { computeOpeningStockGroupIdempotencyKey } from '../../src/lib/import-export/idempotency';
import {
  chunkStagedImportRows,
  parseOpeningStockImportBytes,
} from '../../src/lib/import-export/opening-stock-parser';

/**
 * M4 Phase 4D — Live local Opening Stock Import integration tests.
 *
 * Real authenticated Owner session + real PostgREST + real Storage + the real M2 inventory engine.
 * Database evidence (ledger rows, private staging rows, lock waits) is read with psql inside the
 * database container named by STOCKWISE_DB_CONTAINER; beforeAll proves that container and the REST
 * API are the SAME stack before anything runs. Never point this at a hosted/production project.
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
const DB_CONTAINER = process.env.STOCKWISE_DB_CONTAINER ?? 'supabase_db_StockWise';

const OWNER_EMAIL = process.env.E2E_OWNER_EMAIL ?? 'e2e-owner@stockwise.local';
const OWNER_PASSWORD = process.env.E2E_OWNER_PASSWORD ?? 'StockWiseE2E123';

const UNIT_PCS = '00000000-0000-4000-8000-000000000101';
const UNIT_BOX = '00000000-0000-4000-8000-000000000102';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// ---------------------------------------------------------------------------------------------
// psql helpers (superuser, inside the verified local container)
// ---------------------------------------------------------------------------------------------
function psql(sql: string): string {
  return execFileSync(
    'docker',
    ['exec', '-i', DB_CONTAINER, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-At'],
    { input: `\\set ON_ERROR_STOP 1\n${sql}`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
  ).trim();
}

function psqlJson<T>(sql: string): T {
  return JSON.parse(psql(sql)) as T;
}

interface PsqlRun {
  code: number;
  out: string;
  err: string;
  ms: number;
}

/** Runs a psql session asynchronously (used to hold row locks open in a separate session). */
function psqlAsync(sql: string): Promise<PsqlRun> {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    const child = spawn('docker', [
      'exec',
      '-i',
      DB_CONTAINER,
      'psql',
      '-U',
      'postgres',
      '-d',
      'postgres',
      '-X',
      '-q',
      '-At',
      '-v',
      'ON_ERROR_STOP=1',
    ]);
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += String(d)));
    child.stderr.on('data', (d) => (err += String(d)));
    child.on('close', (code) =>
      resolvePromise({
        code: code ?? -1,
        out: out.trim(),
        err: err.trim(),
        ms: Date.now() - started,
      }),
    );
    child.stdin.end(sql);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sqlList = (ids: string[]) => `ARRAY[${ids.map((i) => `'${i}'`).join(',')}]::uuid[]`;

interface Snapshot {
  tx: number;
  items: number;
  moves: number;
  batches: string[];
  bbal: { p: string; b: string; q: number }[];
  bal: Record<string, { q: number; a: number; v: number }>;
}

/** Before/after snapshot of every ledger record touching the given products. */
function snapshot(productIds: string[]): Snapshot {
  const ids = sqlList(productIds);
  return psqlJson<Snapshot>(`
    SELECT json_build_object(
      'tx', (SELECT count(DISTINCT i.transaction_id) FROM public.inventory_transaction_items i WHERE i.product_id = ANY(${ids})),
      'items', (SELECT count(*) FROM public.inventory_transaction_items WHERE product_id = ANY(${ids})),
      'moves', (SELECT count(*) FROM public.stock_movements WHERE product_id = ANY(${ids})),
      'batches', (SELECT COALESCE(json_agg(product_id::text || ':' || batch_number ORDER BY product_id, batch_number), '[]') FROM public.stock_batches WHERE product_id = ANY(${ids})),
      'bbal', (SELECT COALESCE(json_agg(json_build_object('p', product_id, 'b', batch_id, 'q', quantity_on_hand) ORDER BY product_id, batch_id), '[]') FROM public.batch_inventory_balances WHERE product_id = ANY(${ids})),
      'bal', (SELECT COALESCE(json_object_agg(product_id, json_build_object('q', quantity_on_hand, 'a', average_unit_cost, 'v', total_value)), '{}') FROM public.inventory_balances WHERE product_id = ANY(${ids}))
    );`);
}

interface StagedRow {
  row: number;
  status: string;
  product: string | null;
  tx: string | null;
  codes: string[];
}

function rowsOf(jobId: string): StagedRow[] {
  return psqlJson<StagedRow[]>(`
    SELECT COALESCE(json_agg(json_build_object(
      'row', r.row_number, 'status', r.validation_status, 'product', r.target_product_id,
      'tx', r.created_transaction_id,
      'codes', (SELECT COALESCE(json_agg(e->>'code'), '[]') FROM jsonb_array_elements(r.error_messages) e)
    ) ORDER BY r.row_number), '[]')
    FROM private.import_job_rows r WHERE r.import_job_id = '${jobId}';`);
}

function openingTxForKey(key: string): number {
  return Number(
    psql(
      `SELECT count(*) FROM public.inventory_transactions WHERE transaction_type = 'opening_stock' AND idempotency_key = '${key}';`,
    ),
  );
}

function setMaintenance(active: boolean, ownerId: string) {
  psql(
    active
      ? `UPDATE private.system_operations SET state='active', operation_id=gen_random_uuid(), operation_type='backup', owner_id='${ownerId}', fencing_token=fencing_token+1, started_at=now(), heartbeat_at=now(), lease_expires_at=now()+interval '5 minutes' WHERE id=1;`
      : `UPDATE private.system_operations SET state='idle', operation_id=NULL, operation_type=NULL, owner_id=NULL, started_at=NULL, heartbeat_at=NULL, lease_expires_at=NULL WHERE id=1;`,
  );
}

describe.skipIf(!configured)('M4 Phase 4D — Live Local Opening Stock Import', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let ownerId = '';
  const suffix = randomUUID().slice(0, 6).toUpperCase();
  const cleanupPaths: string[] = [];
  const expiryProductIds: string[] = [];

  /** Creates an active product (direct catalog insert; NOT an inventory mutation). */
  function createProduct(
    tag: string,
    opts: { expiry?: boolean; boxFactor?: number } = {},
  ): { id: string; sku: string } {
    const id = randomUUID();
    const sku = `OS4D-${tag}-${suffix}`;
    psql(`INSERT INTO public.products (id, sku, name, base_unit_id, tracks_expiry, is_active)
          VALUES ('${id}', '${sku}', 'Produk ${tag}', '${UNIT_PCS}', ${opts.expiry ? 'true' : 'false'}, true);`);
    if (opts.boxFactor) {
      psql(`INSERT INTO public.product_unit_conversions (product_id, from_unit_id, conversion_factor)
            VALUES ('${id}', '${UNIT_BOX}', ${opts.boxFactor});`);
    }
    if (opts.expiry) expiryProductIds.push(id);
    return { id, sku };
  }

  async function rpc<T = Record<string, unknown>>(fn: string, args: Record<string, unknown> = {}) {
    const res = await owner.rpc(fn, args);
    return { data: res.data as T, error: res.error };
  }

  /** Real flow: reserve job -> Storage upload -> source verification -> parse -> bounded staging. */
  async function prepareJob(input: {
    csv?: string;
    xlsx?: Uint8Array;
    policy?: 'reject' | 'skip';
    name: string;
  }): Promise<string> {
    const format = input.xlsx ? 'xlsx' : 'csv';
    const bytes = input.xlsx ?? new TextEncoder().encode(input.csv ?? '');
    const { data: job, error: jobErr } = await rpc('rpc_create_import_job', {
      p_import_type: 'opening_stock',
      p_file_format: format,
      p_original_filename: `${input.name}-${suffix}.${format}`,
      p_file_size_bytes: bytes.length,
      p_duplicate_policy: input.policy ?? 'reject',
      p_idempotency_key: randomUUID(),
    });
    expect(jobErr).toBeNull();
    const jobId = String(job.job_id);
    const storagePath = String(job.storage_path);
    cleanupPaths.push(storagePath);
    const mime = format === 'xlsx' ? XLSX_MIME : 'text/csv';
    const up = await owner.storage
      .from('stockwise-temp')
      .upload(storagePath, new Blob([new Uint8Array(bytes)], { type: mime }), {
        contentType: mime,
        upsert: false,
      });
    expect(up.error).toBeNull();
    const { error: verErr } = await rpc('rpc_mark_import_source_verified', {
      p_import_job_id: jobId,
      p_file_size_bytes: bytes.length,
      p_file_sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    expect(verErr).toBeNull();
    const parsed = await parseOpeningStockImportBytes(bytes, format);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(`parse failed: ${parsed.reason}`);
    for (const chunk of chunkStagedImportRows(parsed.rows, 3)) {
      const { error } = await rpc('rpc_stage_import_rows', {
        p_import_job_id: jobId,
        p_rows: chunk.map((r) => ({ row_number: r.rowNumber, raw_payload: r.rawPayload })),
      });
      expect(error).toBeNull();
    }
    return jobId;
  }

  async function validate(jobId: string) {
    const { data, error } = await rpc('rpc_finalize_import_validation', { p_import_job_id: jobId });
    expect(error).toBeNull();
    return data;
  }

  async function startLease(jobId: string): Promise<string> {
    const { data, error } = await rpc('rpc_start_import_processing', {
      p_import_job_id: jobId,
      p_lease_seconds: 120,
    });
    expect(error).toBeNull();
    return String(data.lease_token);
  }

  async function commitAll(jobId: string, lease: string, maxGroups = 25) {
    const chunks: Record<string, unknown>[] = [];
    for (let i = 0; i < 50; i += 1) {
      const { data, error } = await rpc('rpc_commit_import_chunk', {
        p_import_job_id: jobId,
        p_lease_token: lease,
        p_max_groups: maxGroups,
        p_max_rows: 100,
      });
      expect(error).toBeNull();
      chunks.push(data);
      if (data.done) return { last: data, chunks };
    }
    throw new Error('commit loop did not finish');
  }

  async function postEngine(
    type: 'opening_stock' | 'stock_in' | 'stock_out',
    items: Record<string, unknown>[],
    reason?: string,
  ) {
    return rpc('rpc_create_and_post_inventory_transaction', {
      p_transaction_type: type,
      p_idempotency_key: randomUUID(),
      p_items: items,
      p_reason_code: reason ?? null,
    });
  }

  beforeAll(async () => {
    admin = createClient(url, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const { data: existing } = await admin
      .from('profiles')
      .select('user_id')
      .eq('role', 'owner')
      .limit(1);
    if (!existing || existing.length === 0) {
      const { data: created, error } = await admin.auth.admin.createUser({
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
        email_confirm: true,
        user_metadata: { full_name: 'Phase 4D Owner' },
      });
      if (error || !created.user) throw new Error(`Owner bootstrap failed: ${error?.message}`);
      ownerId = created.user.id;
      await admin.from('profiles').insert({
        user_id: ownerId,
        full_name: 'Phase 4D Owner',
        role: 'owner',
        preferred_language: 'id',
      });
    } else {
      ownerId = existing[0]!.user_id;
    }

    // SAFETY: the psql container must be the very stack behind the REST URL.
    const viaContainer = psql(`SELECT user_id FROM public.profiles WHERE role = 'owner' LIMIT 1;`);
    if (viaContainer !== ownerId) {
      throw new Error(
        `STOCKWISE_DB_CONTAINER (${DB_CONTAINER}) is not the database behind ${url}; refusing to run.`,
      );
    }

    owner = createClient(url, publishableKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { error: signInErr } = await owner.auth.signInWithPassword({
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
    });
    if (signInErr) throw new Error(`Owner sign-in failed: ${signInErr.message}`);
    ownerSession.client = owner;

    for (const key of ['import_export', 'expiry_tracking']) {
      const { error } = await rpc('rpc_set_feature_enabled', {
        p_feature_key: key,
        p_enabled: true,
      });
      if (error) throw new Error(`enable ${key}: ${error.message}`);
    }
  });

  afterAll(async () => {
    if (!owner) return;
    setMaintenance(false, ownerId);
    await rpc('rpc_set_feature_enabled', { p_feature_key: 'import_export', p_enabled: true });
    await rpc('rpc_set_feature_enabled', { p_feature_key: 'expiry_tracking', p_enabled: true });
    // Drain expiry-tracked stock created here (through the engine) so a rerun can still disable expiry_tracking.
    if (expiryProductIds.length > 0) {
      const positive = psqlJson<{ id: string; q: string }[]>(`
        SELECT COALESCE(json_agg(json_build_object('id', product_id, 'q', quantity_on_hand::text)), '[]')
        FROM public.inventory_balances WHERE product_id = ANY(${sqlList(expiryProductIds)}) AND quantity_on_hand > 0;`);
      for (const p of positive) {
        const drained = await postEngine(
          'stock_out',
          [{ product_id: p.id, entered_quantity: p.q }],
          'sale',
        );
        if (drained.error)
          throw new Error(`Failed to drain expiry stock: ${drained.error.message}`);
      }
    }
    if (cleanupPaths.length > 0) await admin.storage.from('stockwise-temp').remove(cleanupPaths);
  });

  // -------------------------------------------------------------------------------------------
  // 9. expiry_tracking disabled (runs first: disabling needs zero positive expiry-tracked stock)
  // -------------------------------------------------------------------------------------------
  it('rejects expiry-tracked rows while expiry_tracking is disabled (validation AND commit time) without touching stock', async () => {
    const exp = createProduct('NOEXP-E', { expiry: true });
    const non = createProduct('NOEXP-N');

    const off = await rpc('rpc_set_feature_enabled', {
      p_feature_key: 'expiry_tracking',
      p_enabled: false,
    });
    expect(off.error, 'precondition: no positive expiry-tracked stock may exist').toBeNull();
    try {
      const job = await prepareJob({
        name: 'noexp',
        csv:
          'sku,quantity,unit,unit_cost,batch_number,expiry_date\n' +
          `${exp.sku},5,pcs,100,NE1,2027-09-30\n${non.sku},4,pcs,50,,\n`,
      });
      const val = await validate(job);
      expect(val).toMatchObject({ valid_rows: 1, invalid_rows: 1 });
      expect(rowsOf(job)[0]!.codes).toContain('EXPIRY_TRACKING_DISABLED');
      const { last } = await commitAll(job, await startLease(job));
      expect(last).toMatchObject({ status: 'completed_with_errors', succeeded_rows: 1 });
    } finally {
      await rpc('rpc_set_feature_enabled', { p_feature_key: 'expiry_tracking', p_enabled: true });
    }

    // Validated while enabled, then disabled before commit -> engine rejects the group atomically.
    const exp2 = createProduct('NOEXP-E2', { expiry: true });
    const job2 = await prepareJob({
      name: 'noexp2',
      csv: `sku,quantity,unit,unit_cost,batch_number,expiry_date\n${exp2.sku},5,pcs,100,X1,2027-09-30\n${exp2.sku},6,pcs,110,X2,2027-10-31\n`,
    });
    expect(await validate(job2)).toMatchObject({ valid_rows: 2, valid_groups: 1 });
    const before = snapshot([exp2.id]);
    expect(
      (await rpc('rpc_set_feature_enabled', { p_feature_key: 'expiry_tracking', p_enabled: false }))
        .error,
    ).toBeNull();
    try {
      const { last } = await commitAll(job2, await startLease(job2));
      expect(last).toMatchObject({ status: 'failed', failed_rows: 2, transactions_created: 0 });
    } finally {
      await rpc('rpc_set_feature_enabled', { p_feature_key: 'expiry_tracking', p_enabled: true });
    }
    expect(
      rowsOf(job2).every(
        (r) =>
          r.status === 'failed' && r.codes.includes('EXPIRY_TRACKING_DISABLED') && r.tx === null,
      ),
    ).toBe(true);
    expect(snapshot([exp2.id])).toEqual(before);
  });

  // -------------------------------------------------------------------------------------------
  // 1, 2, 3, 13. One tx per product group, shared created_transaction_id, engine-equal valuation
  // -------------------------------------------------------------------------------------------
  it('posts 3 batches of one product as ONE transaction and 2 products as exactly 2, valued exactly like the M2 engine', async () => {
    const a = createProduct('ONE-A', { expiry: true });
    const b = createProduct('ONE-B', { boxFactor: 12 });
    const twin = createProduct('ONE-TWIN', { expiry: true });
    const before = snapshot([a.id, b.id]);

    const job = await prepareJob({
      name: 'one-tx',
      csv:
        'sku,quantity,unit,unit_cost,batch_number,expiry_date,manufactured_date\n' +
        `${a.sku.toLowerCase()},50,pcs,10000,A1,2027-06-30,2026-12-01\n` +
        `${b.sku},2,box,5000,,,\n` +
        `${a.sku},30,pcs,11000,A2,2027-07-31,\n` +
        `${a.sku},20,pcs,12000,A3,2027-08-31,\n`,
    });
    expect(await validate(job)).toMatchObject({
      total_rows: 4,
      valid_rows: 4,
      valid_groups: 2,
      invalid_rows: 0,
    });
    const lease = await startLease(job);
    // p_max_rows=1 is smaller than A's 3-row group: the group must still never be split.
    const first = await rpc('rpc_commit_import_chunk', {
      p_import_job_id: job,
      p_lease_token: lease,
      p_max_groups: 1,
      p_max_rows: 1,
    });
    expect(first.error).toBeNull();
    expect(first.data).toMatchObject({
      chunk_succeeded: 3,
      chunk_groups_succeeded: 1,
      transactions_created: 1,
      done: false,
    });
    const { last } = await commitAll(job, lease);
    expect(last).toMatchObject({ status: 'completed', succeeded_rows: 4, transactions_created: 2 });

    const after = snapshot([a.id, b.id]);
    expect(after.tx - before.tx).toBe(2);
    expect(after.items - before.items).toBe(4);
    expect(after.moves - before.moves).toBe(4);
    expect(after.batches).toEqual([`${a.id}:A1`, `${a.id}:A2`, `${a.id}:A3`]);

    const rows = rowsOf(job);
    const aRows = rows.filter((r) => r.product === a.id);
    expect(aRows).toHaveLength(3);
    expect(new Set(aRows.map((r) => r.tx)).size).toBe(1);
    expect(aRows[0]!.tx).not.toBeNull();
    const bTx = rows.find((r) => r.product === b.id)!.tx;
    expect(bTx).not.toBeNull();
    expect(bTx).not.toBe(aRows[0]!.tx);

    // Header facts for A's transaction: type, deterministic UUIDv5 key, item count.
    const header = psqlJson<{ type: string; key: string; items: number }>(`
      SELECT json_build_object('type', t.transaction_type, 'key', t.idempotency_key,
        'items', (SELECT count(*) FROM public.inventory_transaction_items i WHERE i.transaction_id = t.id))
      FROM public.inventory_transactions t WHERE t.id = '${aRows[0]!.tx}';`);
    expect(header).toEqual({
      type: 'opening_stock',
      key: computeOpeningStockGroupIdempotencyKey(job, a.id),
      items: 3,
    });

    expect(after.bal[a.id]).toEqual({ q: 100, a: 10700, v: 1070000 });
    expect(after.bal[b.id]).toEqual({ q: 24, a: 5000, v: 120000 });

    // Twin product posted DIRECTLY through the M2 engine with identical items must value identically.
    const tw = await postEngine('opening_stock', [
      {
        product_id: twin.id,
        entered_quantity: '50',
        unit_cost: '10000',
        batch_number: 'A1',
        expiry_date: '2027-06-30',
      },
      {
        product_id: twin.id,
        entered_quantity: '30',
        unit_cost: '11000',
        batch_number: 'A2',
        expiry_date: '2027-07-31',
      },
      {
        product_id: twin.id,
        entered_quantity: '20',
        unit_cost: '12000',
        batch_number: 'A3',
        expiry_date: '2027-08-31',
      },
    ]);
    expect(tw.error).toBeNull();
    expect(snapshot([twin.id]).bal[twin.id]).toEqual(after.bal[a.id]);
    const deltas = (pid: string) =>
      psql(
        `SELECT string_agg(quantity_delta::text || '@' || value_delta::text, ',' ORDER BY value_delta) FROM public.stock_movements WHERE product_id = '${pid}';`,
      );
    expect(deltas(twin.id)).toBe(deltas(a.id));
  });

  // -------------------------------------------------------------------------------------------
  // 4, 5. Second-batch failure rolls back the whole group; an independent group still commits
  // -------------------------------------------------------------------------------------------
  it('rolls back batch 1, movements, balances and header when batch 2 fails, while another group commits', async () => {
    const c = createProduct('ROLL-C', { expiry: true });
    const d = createProduct('ROLL-D');
    const job = await prepareJob({
      name: 'rollback',
      csv:
        'sku,quantity,unit,unit_cost,batch_number,expiry_date\n' +
        `${c.sku},10,pcs,100,C1,2027-01-31\n${c.sku},20,pcs,200,C2,2027-02-28\n${c.sku},30,pcs,300,C3,2027-03-31\n` +
        `${d.sku},7,pcs,3000,,\n`,
    });
    expect(await validate(job)).toMatchObject({ valid_rows: 4, valid_groups: 2 });

    // After validation: a stock_in creates C2 with a DIFFERENT expiry -> engine fails on item #2.
    const si = await postEngine('stock_in', [
      {
        product_id: c.id,
        entered_quantity: '5',
        unit_cost: '150',
        batch_number: 'C2',
        expiry_date: '2027-12-31',
      },
    ]);
    expect(si.error).toBeNull();

    const beforeC = snapshot([c.id]);
    const beforeD = snapshot([d.id]);
    const { last } = await commitAll(job, await startLease(job));
    expect(last).toMatchObject({
      status: 'completed_with_errors',
      failed_rows: 3,
      succeeded_rows: 1,
      transactions_created: 1,
    });

    expect(snapshot([c.id])).toEqual(beforeC); // no C1/C3 batch, no movement, no balance change
    expect(snapshot([c.id]).batches).toEqual([`${c.id}:C2`]);
    expect(openingTxForKey(computeOpeningStockGroupIdempotencyKey(job, c.id))).toBe(0);

    const cRows = rowsOf(job).filter((r) => r.product === c.id);
    expect(
      cRows.every(
        (r) => r.status === 'failed' && r.tx === null && r.codes.includes('BATCH_EXPIRY_MISMATCH'),
      ),
    ).toBe(true);

    const afterD = snapshot([d.id]);
    expect(afterD.tx - beforeD.tx).toBe(1);
    expect(afterD.bal[d.id]).toEqual({ q: 7, a: 3000, v: 21000 });
    expect(openingTxForKey(computeOpeningStockGroupIdempotencyKey(job, d.id))).toBe(1);
  });

  // -------------------------------------------------------------------------------------------
  // 6. Retrying a successful group never creates another transaction
  // -------------------------------------------------------------------------------------------
  it('never duplicates a successful group: finished-job retry, engine key replay, and worker replay after lost row state', async () => {
    const e = createProduct('RETRY-E', { expiry: true });
    const job = await prepareJob({
      name: 'retry',
      csv: `sku,quantity,unit,unit_cost,batch_number,expiry_date,notes\n${e.sku},4,pcs,250,R1,2027-04-30,rak 1\n${e.sku},6,pcs,300,R2,2027-05-31,\n`,
    });
    await validate(job);
    const lease = await startLease(job);
    const { last } = await commitAll(job, lease);
    expect(last).toMatchObject({ status: 'completed', transactions_created: 1 });
    const key = computeOpeningStockGroupIdempotencyKey(job, e.id);
    const txId = rowsOf(job)[0]!.tx!;
    const snap1 = snapshot([e.id]);

    // (a) client retries commit on a finished job -> lease released, rejected, nothing posted.
    const again = await rpc('rpc_commit_import_chunk', {
      p_import_job_id: job,
      p_lease_token: lease,
      p_max_groups: 25,
      p_max_rows: 100,
    });
    expect(again.error?.code).toBe('23514');
    expect(again.error?.details).toContain('IMPORT_LEASE_INVALID');

    // (b) the exact group payload replayed through the engine with the group key -> idempotent replay.
    const payloads = psqlJson<Record<string, string | null>[]>(`
      SELECT json_agg(normalized_payload ORDER BY row_number) FROM private.import_job_rows WHERE import_job_id = '${job}';`);
    const items = payloads.map((p) => ({
      product_id: e.id,
      entered_quantity: p.entered_quantity,
      entered_unit_id: p.entered_unit_id,
      unit_cost: p.unit_cost,
      batch_number: p.batch_number,
      expiry_date: p.expiry_date,
      ...(p.notes ? { notes: p.notes } : {}),
    }));
    const filename = psql(`SELECT original_filename FROM public.import_jobs WHERE id = '${job}';`);
    const replay = await rpc('rpc_create_and_post_inventory_transaction', {
      p_transaction_type: 'opening_stock',
      p_idempotency_key: key,
      p_items: items,
      p_reference_number: `IMP-${job.slice(0, 8)}`,
      p_notes: `Opening stock import: ${filename}`,
    });
    expect(replay.error).toBeNull();
    expect(replay.data).toMatchObject({ idempotent_replay: true, transaction_id: txId });
    // A different payload under the same key is refused, never posted.
    const conflict = await rpc('rpc_create_and_post_inventory_transaction', {
      p_transaction_type: 'opening_stock',
      p_idempotency_key: key,
      p_items: [{ ...items[0], entered_quantity: '999' }],
    });
    expect(conflict.error?.details).toContain('IDEMPOTENCY_CONFLICT');

    // (c) fault injection: the group's staging rows "lost" their processed state while the posted
    //     transaction exists -> the worker's engine call replays and re-links the SAME transaction.
    //     trg_protect_import_job_rows forbids processed -> valid (that state cannot arise naturally because
    //     the engine call and the row update share one DB transaction), so ONLY this superuser injection
    //     session bypasses triggers via session_replication_role = replica.
    psql(`
      SET session_replication_role = replica;
      UPDATE private.import_job_rows SET validation_status = 'valid', created_transaction_id = NULL, processed_at = NULL WHERE import_job_id = '${job}';
      UPDATE public.import_jobs SET status = 'processing', completed_at = NULL, processing_lease_token = '${lease}',
        processing_lease_expires_at = now() + interval '2 minutes', processing_heartbeat_at = now() WHERE id = '${job}';`);
    const redo = await rpc('rpc_commit_import_chunk', {
      p_import_job_id: job,
      p_lease_token: lease,
      p_max_groups: 25,
      p_max_rows: 100,
    });
    expect(redo.error).toBeNull();
    expect(redo.data).toMatchObject({ done: true, transactions_created: 1 });
    expect(
      (redo.data.chunk_transactions as { idempotent_replay: boolean; transaction_id: string }[])[0],
    ).toMatchObject({
      idempotent_replay: true,
      transaction_id: txId,
    });
    expect(rowsOf(job).every((r) => r.tx === txId && r.status === 'processed')).toBe(true);
    expect(openingTxForKey(key)).toBe(1);
    expect(snapshot([e.id])).toEqual(snap1);
  });

  // -------------------------------------------------------------------------------------------
  // 7. Concurrent commits with the same lease cannot duplicate transactions
  // -------------------------------------------------------------------------------------------
  it('serializes concurrent commit attempts: every product group posts exactly once', async () => {
    const prods = [1, 2, 3, 4, 5].map((n) => createProduct(`CONC-${n}`));
    const job = await prepareJob({
      name: 'concurrent',
      csv:
        'sku,quantity,unit,unit_cost\n' +
        prods.map((p, i) => `${p.sku},${i + 1},pcs,${100 * (i + 1)}\n`).join(''),
    });
    await validate(job);
    const lease = await startLease(job);
    const before = snapshot(prods.map((p) => p.id));

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        rpc('rpc_commit_import_chunk', {
          p_import_job_id: job,
          p_lease_token: lease,
          p_max_groups: 1,
          p_max_rows: 100,
        }),
      ),
    );
    // Errors are only allowed to be "job already finished" (lease released) - never duplicates.
    for (const r of results) {
      if (r.error) expect(r.error.details).toContain('IMPORT_LEASE_INVALID');
    }
    const succeededGroups = results.reduce(
      (n, r) => n + Number(r.data?.chunk_groups_succeeded ?? 0),
      0,
    );
    expect(succeededGroups).toBe(5);
    expect(psql(`SELECT status FROM public.import_jobs WHERE id = '${job}';`)).toBe('completed');

    const after = snapshot(prods.map((p) => p.id));
    expect(after.tx - before.tx).toBe(5);
    for (const p of prods) {
      expect(openingTxForKey(computeOpeningStockGroupIdempotencyKey(job, p.id))).toBe(1);
    }
    expect(new Set(rowsOf(job).map((r) => r.tx)).size).toBe(5);
  });

  // -------------------------------------------------------------------------------------------
  // 8 (+ quantity/cost/product rules). Validation errors + group atomicity, zero inventory change
  // -------------------------------------------------------------------------------------------
  it('enforces batch/expiry, quantity, cost, product and in-file duplicate rules with whole-group rejection', async () => {
    const e = [1, 2, 3, 4, 5, 6].map((n) => createProduct(`VAL-E${n}`, { expiry: true }));
    const n = [1, 2, 3, 4].map((k) => createProduct(`VAL-N${k}`));
    const ok = createProduct('VAL-OK');
    const all = [...e, ...n, ok].map((p) => p.id);
    const before = snapshot(all);

    const csv =
      'sku,quantity,unit,unit_cost,batch_number,expiry_date\n' +
      `${e[0]!.sku},1,pcs,10,,2027-01-31\n` + // 1 missing batch
      `${e[1]!.sku},1,pcs,10,B2,\n` + // 2 missing expiry
      `${e[2]!.sku},1,pcs,10,B3,2027-02-30\n` + // 3 impossible date
      `${e[3]!.sku},1,pcs,10,D1,2027-03-31\n` + // 4 first of duplicate batch
      `${e[3]!.sku},2,pcs,10,D1,2027-03-31\n` + // 5 duplicate batch in file
      `${e[4]!.sku},1,pcs,10,K1,2027-03-31\n` + // 6 first of conflicting expiry
      `${e[4]!.sku},1,pcs,10,K1,2027-04-30\n` + // 7 conflicting expiry for same batch
      `${n[0]!.sku},-1,pcs,10,,\n` + // 8 negative quantity
      `${n[1]!.sku},1.5,pcs,10,,\n` + // 9 decimal for integer-only unit
      `${n[2]!.sku},1,pcs,-5,,\n` + // 10 negative cost
      `${n[3]!.sku},1,pcs,10,NB,\n` + // 11 batch on non-expiry product
      `OS4D-NOPE-${suffix},1,pcs,10,,\n` + // 12 missing product
      `${e[5]!.sku},3,pcs,10,G1,2027-05-31\n` + // 13 valid sibling ...
      `${e[5]!.sku},0,pcs,10,G2,2027-06-30\n` + // 14 ... of an invalid row (qty 0)
      `${ok.sku},9,pcs,10,,\n`; // 15 valid
    const job = await prepareJob({ name: 'rules', csv });
    expect(await validate(job)).toMatchObject({
      total_rows: 15,
      valid_rows: 1,
      invalid_rows: 14,
      valid_groups: 1,
    });

    const codes = Object.fromEntries(rowsOf(job).map((r) => [r.row, r.codes]));
    expect(codes[1]).toContain('BATCH_NUMBER_REQUIRED');
    expect(codes[2]).toContain('EXPIRY_DATE_REQUIRED');
    expect(codes[3]).toContain('INVALID_EXPIRY_DATE');
    expect(codes[4]).toContain('GROUP_HAS_INVALID_ROWS');
    expect(codes[5]).toContain('DUPLICATE_BATCH_IN_FILE');
    expect(codes[7]).toContain('CONFLICTING_BATCH_EXPIRY_IN_FILE');
    expect(codes[8]).toContain('INVALID_QUANTITY');
    expect(codes[9]).toContain('INTEGER_UNIT_REQUIRED');
    expect(codes[10]).toContain('INVALID_UNIT_COST');
    expect(codes[11]).toContain('BATCH_NOT_ALLOWED_FOR_NON_EXPIRY');
    expect(codes[12]).toContain('PRODUCT_NOT_FOUND');
    expect(codes[13]).toEqual(['GROUP_HAS_INVALID_ROWS']);
    expect(codes[14]).toContain('INVALID_QUANTITY');
    expect(codes[15]).toEqual([]);

    const { last } = await commitAll(job, await startLease(job));
    expect(last).toMatchObject({
      status: 'completed_with_errors',
      succeeded_rows: 1,
      transactions_created: 1,
    });
    const after = snapshot(all);
    expect(after.tx - before.tx).toBe(1);
    expect(after.batches).toEqual(before.batches);
    expect(after.bal[ok.id]).toEqual({ q: 9, a: 10, v: 90 });
    for (const p of [...e, ...n]) expect(after.bal[p.id]).toEqual(before.bal[p.id]);
  });

  // -------------------------------------------------------------------------------------------
  // 10. Duplicate opening stock protection (existing, skip policy, and commit-time race)
  // -------------------------------------------------------------------------------------------
  it('respects duplicate-opening-stock protection under reject, skip, and a post-validation race', async () => {
    const x = createProduct('DUP-X');
    const y = createProduct('DUP-Y');
    expect(
      (
        await postEngine('opening_stock', [
          { product_id: x.id, entered_quantity: '3', unit_cost: '1500' },
        ])
      ).error,
    ).toBeNull();
    const before = snapshot([x.id]);

    const rejectJob = await prepareJob({
      name: 'dup-reject',
      csv: `sku,quantity,unit,unit_cost\n${x.sku},9,pcs,9\n`,
    });
    expect(await validate(rejectJob)).toMatchObject({ invalid_rows: 1, valid_rows: 0 });
    expect(rowsOf(rejectJob)[0]!.codes).toContain('OPENING_STOCK_ALREADY_EXISTS');
    expect(
      (
        await rpc('rpc_cancel_or_finalize_import_job', {
          p_import_job_id: rejectJob,
          p_reason: 'test',
        })
      ).error,
    ).toBeNull();

    const skipJob = await prepareJob({
      name: 'dup-skip',
      policy: 'skip',
      csv: `sku,quantity,unit,unit_cost\n${x.sku},9,pcs,9\n`,
    });
    expect(await validate(skipJob)).toMatchObject({ duplicate_skip_rows: 1 });
    const { last } = await commitAll(skipJob, await startLease(skipJob));
    expect(last).toMatchObject({ skipped_rows: 1, transactions_created: 0 });
    expect(snapshot([x.id])).toEqual(before);

    // Race: Y validated clean, then a manual opening stock lands before commit -> group fails, no double posting.
    const raceJob = await prepareJob({
      name: 'dup-race',
      csv: `sku,quantity,unit,unit_cost\n${y.sku},5,pcs,10\n`,
    });
    expect(await validate(raceJob)).toMatchObject({ valid_rows: 1 });
    expect(
      (
        await postEngine('opening_stock', [
          { product_id: y.id, entered_quantity: '2', unit_cost: '20' },
        ])
      ).error,
    ).toBeNull();
    const beforeY = snapshot([y.id]);
    const race = await commitAll(raceJob, await startLease(raceJob));
    expect(race.last).toMatchObject({ status: 'failed', failed_rows: 1 });
    expect(rowsOf(raceJob)[0]!.codes).toContain('OPENING_STOCK_ALREADY_EXISTS');
    expect(snapshot([y.id])).toEqual(beforeY);
  });

  // -------------------------------------------------------------------------------------------
  // 11. Stale leases cannot commit
  // -------------------------------------------------------------------------------------------
  it('rejects expired and superseded lease tokens without posting anything', async () => {
    const s = createProduct('LEASE-S');
    const job = await prepareJob({
      name: 'lease',
      csv: `sku,quantity,unit,unit_cost\n${s.sku},2,pcs,10\n`,
    });
    await validate(job);
    const oldLease = await startLease(job);
    psql(
      `UPDATE public.import_jobs SET processing_lease_expires_at = now() - interval '1 second' WHERE id = '${job}';`,
    );

    const expired = await rpc('rpc_commit_import_chunk', {
      p_import_job_id: job,
      p_lease_token: oldLease,
      p_max_groups: 25,
      p_max_rows: 100,
    });
    expect(expired.error?.code).toBe('23514');
    expect(expired.error?.details).toContain('IMPORT_LEASE_INVALID');

    const newLease = await startLease(job); // stale-lease takeover issues a NEW token
    expect(newLease).not.toBe(oldLease);
    const superseded = await rpc('rpc_commit_import_chunk', {
      p_import_job_id: job,
      p_lease_token: oldLease,
      p_max_groups: 25,
      p_max_rows: 100,
    });
    expect(superseded.error?.details).toContain('IMPORT_LEASE_INVALID');
    expect(snapshot([s.id]).tx).toBe(0);

    const { last } = await commitAll(job, newLease);
    expect(last).toMatchObject({ status: 'completed', transactions_created: 1 });
  });

  // -------------------------------------------------------------------------------------------
  // 12. Maintenance and import_export gates
  // -------------------------------------------------------------------------------------------
  it('enforces the maintenance gate on validate/commit and the import_export gate on every mutating RPC', async () => {
    const m = createProduct('GATE-M');
    const job = await prepareJob({
      name: 'gates',
      csv: `sku,quantity,unit,unit_cost\n${m.sku},2,pcs,10\n`,
    });

    setMaintenance(true, ownerId);
    try {
      const v = await rpc('rpc_finalize_import_validation', { p_import_job_id: job });
      expect(v.error?.code).toBe('55P03');
    } finally {
      setMaintenance(false, ownerId);
    }
    await validate(job);
    const lease = await startLease(job);
    setMaintenance(true, ownerId);
    try {
      const c = await rpc('rpc_commit_import_chunk', {
        p_import_job_id: job,
        p_lease_token: lease,
        p_max_groups: 25,
        p_max_rows: 100,
      });
      expect(c.error?.code).toBe('55P03');
      // read-only error history stays available during maintenance
      expect((await rpc('rpc_get_import_job_errors', { p_import_job_id: job })).error).toBeNull();
    } finally {
      setMaintenance(false, ownerId);
    }
    expect(snapshot([m.id]).tx).toBe(0);

    // import_export cannot be disabled while this job is active
    const blocked = await rpc('rpc_set_feature_enabled', {
      p_feature_key: 'import_export',
      p_enabled: false,
    });
    expect(blocked.error?.code).toBe('23514');
    await commitAll(job, lease);

    // With no active jobs: disable -> every mutating import RPC refuses; re-enable restores.
    psql(
      `UPDATE public.import_jobs SET status = 'cancelled' WHERE status IN ('uploaded','staging','validated','processing') AND original_filename LIKE '%-${suffix}.%';`,
    );
    const off = await rpc('rpc_set_feature_enabled', {
      p_feature_key: 'import_export',
      p_enabled: false,
    });
    expect(off.error, 'no other suite may hold an active import job').toBeNull();
    try {
      const create = await rpc('rpc_create_import_job', {
        p_import_type: 'opening_stock',
        p_file_format: 'csv',
        p_original_filename: 'blocked.csv',
        p_file_size_bytes: 10,
        p_duplicate_policy: 'reject',
        p_idempotency_key: randomUUID(),
      });
      expect(create.error?.code).toBe('23514');
      const val = await rpc('rpc_finalize_import_validation', { p_import_job_id: job });
      expect(val.error?.details).toContain('IMPORT_EXPORT_DISABLED');
      const com = await rpc('rpc_commit_import_chunk', {
        p_import_job_id: job,
        p_lease_token: lease,
        p_max_groups: 25,
        p_max_rows: 100,
      });
      expect(com.error?.details).toContain('IMPORT_EXPORT_DISABLED');
    } finally {
      expect(
        (await rpc('rpc_set_feature_enabled', { p_feature_key: 'import_export', p_enabled: true }))
          .error,
      ).toBeNull();
    }
  });

  // -------------------------------------------------------------------------------------------
  // Lock behavior against rpc_set_feature_enabled (measured, not inferred from source)
  // -------------------------------------------------------------------------------------------
  it('serializes with rpc_set_feature_enabled(expiry_tracking) in both lock orders and never deadlocks', async () => {
    const asOwner = `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${ownerId}","role":"authenticated"}', false);`;
    const lockWaiters = (fn: string) =>
      Number(
        psql(
          `SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%${fn}%' AND pid <> pg_backend_pid();`,
        ),
      );

    // (a) Import validation holds the flag rows FOR SHARE -> the setter WAITS (no race, no deadlock).
    const p1 = createProduct('LOCK-1', { expiry: true });
    const jobA = await prepareJob({
      name: 'lock-a',
      csv: `sku,quantity,unit,unit_cost,batch_number,expiry_date\n${p1.sku},1,pcs,10,L1,2027-09-30\n`,
    });
    const holderA = psqlAsync(`BEGIN; ${asOwner}
      SELECT (public.rpc_finalize_import_validation('${jobA}')->>'valid_rows');
      SELECT pg_sleep(2.5); COMMIT;`);
    await sleep(700);
    const setterStart = Date.now();
    const setterP = rpc('rpc_set_feature_enabled', {
      p_feature_key: 'expiry_tracking',
      p_enabled: true,
    });
    await sleep(600);
    const setterWaiting = lockWaiters('rpc_set_feature_enabled');
    const setter = await setterP;
    const setterMs = Date.now() - setterStart;
    const a = await holderA;
    expect(a.code, a.err).toBe(0);
    expect(setter.error).toBeNull();
    expect(setterWaiting).toBeGreaterThanOrEqual(1);
    expect(setterMs).toBeGreaterThanOrEqual(1000);

    // (b) The setter holds expiry_tracking FOR UPDATE briefly -> import commit WAITS, then succeeds.
    const leaseA = await startLease(jobA);
    const holderB = psqlAsync(`BEGIN; ${asOwner}
      SELECT (public.rpc_set_feature_enabled('expiry_tracking', true)->>'enabled');
      SELECT pg_sleep(1.5); COMMIT;`);
    await sleep(500);
    const commitStart = Date.now();
    const commitP = rpc('rpc_commit_import_chunk', {
      p_import_job_id: jobA,
      p_lease_token: leaseA,
      p_max_groups: 25,
      p_max_rows: 100,
    });
    await sleep(400);
    const commitWaiting = lockWaiters('rpc_commit_import_chunk');
    const committed = await commitP;
    const commitMs = Date.now() - commitStart;
    const b = await holderB;
    expect(b.code, b.err).toBe(0);
    expect(committed.error).toBeNull();
    expect(committed.data).toMatchObject({ status: 'completed', transactions_created: 1 });
    expect(commitWaiting).toBeGreaterThanOrEqual(1);
    expect(commitMs).toBeGreaterThanOrEqual(600);

    // (c) The setter holds the lock longer than the import lock_timeout (3s) -> clean 55P03, zero writes, retry works.
    const p2 = createProduct('LOCK-2', { expiry: true });
    const jobC = await prepareJob({
      name: 'lock-c',
      csv: `sku,quantity,unit,unit_cost,batch_number,expiry_date\n${p2.sku},2,pcs,10,L2,2027-09-30\n`,
    });
    await validate(jobC);
    const leaseC = await startLease(jobC);
    const beforeC = snapshot([p2.id]);
    const holderC = psqlAsync(`BEGIN; ${asOwner}
      SELECT (public.rpc_set_feature_enabled('expiry_tracking', true)->>'enabled');
      SELECT pg_sleep(5); COMMIT;`);
    await sleep(500);
    const timedOut = await rpc('rpc_commit_import_chunk', {
      p_import_job_id: jobC,
      p_lease_token: leaseC,
      p_max_groups: 25,
      p_max_rows: 100,
    });
    expect(timedOut.error?.code).toBe('55P03');
    expect(snapshot([p2.id])).toEqual(beforeC);
    expect(rowsOf(jobC).every((r) => r.status === 'valid')).toBe(true);
    expect((await holderC).code).toBe(0);
    const retried = await commitAll(jobC, leaseC);
    expect(retried.last).toMatchObject({ status: 'completed', transactions_created: 1 });

    // (d) Stress: commits, validations, setters on both flags and reads interleaved -> zero 40P01.
    const deadlocksBefore = Number(
      psql(`SELECT deadlocks FROM pg_stat_database WHERE datname = current_database();`),
    );
    const stressProducts = Array.from({ length: 12 }, (_, i) =>
      createProduct(`STRESS-${i}`, { expiry: i % 2 === 0 }),
    );
    const stressJob = await prepareJob({
      name: 'stress',
      csv:
        'sku,quantity,unit,unit_cost,batch_number,expiry_date\n' +
        stressProducts
          .map((p, i) =>
            i % 2 === 0
              ? `${p.sku},${i + 1},pcs,10,S${i},2027-10-31\n`
              : `${p.sku},${i + 1},pcs,10,,\n`,
          )
          .join(''),
    });
    await validate(stressJob);
    const stressLease = await startLease(stressJob);
    const errors: { code?: string; details?: string }[] = [];
    for (let round = 0; round < 15; round += 1) {
      const res = await Promise.all([
        rpc('rpc_commit_import_chunk', {
          p_import_job_id: stressJob,
          p_lease_token: stressLease,
          p_max_groups: 1,
          p_max_rows: 100,
        }),
        rpc('rpc_set_feature_enabled', { p_feature_key: 'expiry_tracking', p_enabled: true }),
        rpc('rpc_set_feature_enabled', { p_feature_key: 'import_export', p_enabled: true }),
        rpc('rpc_finalize_import_validation', { p_import_job_id: stressJob }),
        rpc('rpc_get_import_job_errors', { p_import_job_id: stressJob }),
      ]);
      for (const r of res) if (r.error) errors.push(r.error);
    }
    expect(errors.filter((e) => e.code === '40P01')).toEqual([]);
    // Only legitimate refusal: commit after the job finished (lease released).
    expect(errors.filter((e) => !String(e.details).includes('IMPORT_LEASE_INVALID'))).toEqual([]);
    expect(psql(`SELECT status FROM public.import_jobs WHERE id = '${stressJob}';`)).toBe(
      'completed',
    );
    expect(new Set(rowsOf(stressJob).map((r) => r.tx)).size).toBe(12);
    await sleep(1500); // let backends flush cumulative stats
    const deadlocksAfter = Number(
      psql(`SELECT deadlocks FROM pg_stat_database WHERE datname = current_database();`),
    );
    expect(deadlocksAfter - deadlocksBefore).toBe(0);
  });

  // -------------------------------------------------------------------------------------------
  // XLSX path through the same real pipeline
  // -------------------------------------------------------------------------------------------
  it('imports a real XLSX workbook (Date cells, numeric cells) through the same atomic group path', async () => {
    const xp = createProduct('XLSX-E', { expiry: true });
    const { default: writeExcelFile } = await import('write-excel-file/node');
    const buf = await writeExcelFile(
      [
        ['sku', 'quantity', 'unit', 'unit_cost', 'batch_number', 'expiry_date'].map((v) => ({
          value: v,
        })),
        [
          { value: xp.sku, type: String },
          { value: 12, type: Number },
          { value: 'pcs', type: String },
          { value: 1234.5678, type: Number },
          { value: 'XB1', type: String },
          { value: new Date(Date.UTC(2027, 10, 30)), type: Date },
        ],
        [
          { value: xp.sku, type: String },
          { value: 8, type: Number },
          { value: 'pcs', type: String },
          { value: 1000, type: Number },
          { value: 'XB2', type: String },
          { value: new Date(Date.UTC(2027, 11, 31)), type: Date },
        ],
      ],
      { dateFormat: 'yyyy-mm-dd' },
    ).toBuffer();
    const job = await prepareJob({ name: 'xlsx', xlsx: new Uint8Array(buf) });
    expect(await validate(job)).toMatchObject({ valid_rows: 2, valid_groups: 1 });
    const { last } = await commitAll(job, await startLease(job));
    expect(last).toMatchObject({ status: 'completed', transactions_created: 1 });
    const expiries = psql(
      `SELECT string_agg(batch_number || '=' || expiry_date, ',' ORDER BY batch_number) FROM public.stock_batches WHERE product_id = '${xp.id}';`,
    );
    expect(expiries).toBe('XB1=2027-11-30,XB2=2027-12-31');
    // (12*1234.5678 + 8*1000) / 20 = 1140.74068 -> engine rounds to 4 dp
    expect(snapshot([xp.id]).bal[xp.id]).toEqual({ q: 20, a: 1140.7407, v: 22814.8136 });
  });

  // -------------------------------------------------------------------------------------------
  // 14, 15. Reconciliation and Products Import regression
  // -------------------------------------------------------------------------------------------
  // -------------------------------------------------------------------------------------------
  // Lost-response recovery: authoritative read-only status (non-final and final chunk)
  // -------------------------------------------------------------------------------------------
  it('recovers lost commit responses from the authoritative read-only /status route without any new ledger writes', async () => {
    const status = async (jobId: string) => {
      const res = await statusRoute(new Request(`http://local/api/imports/${jobId}/status`), {
        params: Promise.resolve({ jobId }),
      });
      expect(res.status).toBe(200);
      return (await res.json()).data as {
        status: string;
        terminal: boolean;
        succeededRows: number;
        transactionsCreated: number;
        transactions: {
          transactionId: string;
          transactionNumber: string;
          productSku: string;
          rowCount: number;
        }[];
      };
    };
    const prods = [
      createProduct('LOST-1', { expiry: true }),
      createProduct('LOST-2'),
      createProduct('LOST-3'),
    ];
    const ids = prods.map((p) => p.id);
    const job = await prepareJob({
      name: 'lost-response',
      csv:
        'sku,quantity,unit,unit_cost,batch_number,expiry_date\n' +
        `${prods[0]!.sku},4,pcs,100,LR1,2027-03-31\n${prods[0]!.sku},6,pcs,200,LR2,2027-04-30\n` +
        `${prods[1]!.sku},5,pcs,300,,\n${prods[2]!.sku},7,pcs,400,,\n`,
    });
    await validate(job);
    const lease = await startLease(job);

    // (1) NON-FINAL chunk commits on the server; its response is "lost" (we ignore it).
    const chunk1 = await rpc('rpc_commit_import_chunk', {
      p_import_job_id: job,
      p_lease_token: lease,
      p_max_groups: 1,
      p_max_rows: 100,
    });
    expect(chunk1.error).toBeNull();
    expect(chunk1.data).toMatchObject({ done: false, transactions_created: 1 });
    const mid = await status(job);
    expect(mid).toMatchObject({ status: 'processing', terminal: false, transactionsCreated: 1 });
    expect(mid.transactions[0]).toMatchObject({ productSku: prods[0]!.sku, rowCount: 2 });

    // Resume with the SAME lease (what the UI does when status is not terminal) until done.
    // (2) The FINAL chunk commits on the server; its response is lost too.
    const finalChunk = await rpc('rpc_commit_import_chunk', {
      p_import_job_id: job,
      p_lease_token: lease,
      p_max_groups: 25,
      p_max_rows: 100,
    });
    expect(finalChunk.data).toMatchObject({
      done: true,
      status: 'completed',
      transactions_created: 3,
    });
    const afterCommit = snapshot(ids);
    const movementsTotal = psql(`SELECT count(*) FROM public.stock_movements;`);
    const txTotal = psql(`SELECT count(*) FROM public.inventory_transactions;`);

    // (3) Retry after the job already completed: the lease is gone, nothing can be posted again.
    const retry = await rpc('rpc_commit_import_chunk', {
      p_import_job_id: job,
      p_lease_token: lease,
      p_max_groups: 25,
      p_max_rows: 100,
    });
    expect(retry.error?.details).toContain('IMPORT_LEASE_INVALID');
    const restart = await rpc('rpc_start_import_processing', {
      p_import_job_id: job,
      p_lease_seconds: 60,
    });
    expect(restart.error?.details).toContain('IMPORT_INVALID_STATE');

    // (4) Authoritative recovery: terminal, exact transaction numbers, same count as the worker.
    const done = await status(job);
    expect(done).toMatchObject({
      status: 'completed',
      terminal: true,
      succeededRows: 4,
      transactionsCreated: 3,
    });
    const dbNumbers = ids.map((pid) =>
      psql(
        `SELECT transaction_number FROM public.inventory_transactions WHERE idempotency_key = '${computeOpeningStockGroupIdempotencyKey(job, pid)}';`,
      ),
    );
    expect(done.transactions.map((t) => t.transactionNumber)).toEqual(dbNumbers);
    expect(done.transactions.map((t) => t.rowCount)).toEqual([2, 1, 1]);

    // (5) No new transactions or movements anywhere from the retry/recovery path.
    expect(snapshot(ids)).toEqual(afterCommit);
    expect(psql(`SELECT count(*) FROM public.stock_movements;`)).toBe(movementsTotal);
    expect(psql(`SELECT count(*) FROM public.inventory_transactions;`)).toBe(txTotal);
    expect(psql(`SELECT status FROM public.import_jobs WHERE id = '${job}';`)).toBe('completed');

    // (6) Read-only route still works while maintenance is active (it must never be blocked or write).
    setMaintenance(true, ownerId);
    try {
      expect(await status(job)).toMatchObject({ terminal: true, transactionsCreated: 3 });
    } finally {
      setMaintenance(false, ownerId);
    }
  });

  it('keeps rpc_reconcile_inventory_balance consistent and Products Import behavior unchanged', async () => {
    const recon = await rpc('rpc_reconcile_inventory_balance');
    expect(recon.error).toBeNull();
    expect(recon.data).toMatchObject({ is_consistent: true, discrepancy_count: 0 });

    const sku = `OS4D-PRODREG-${suffix}`;
    const csv = new TextEncoder().encode(
      `product_name,sku,base_unit,minimum_stock,tracks_expiry\nRegresi 4D,${sku},pcs,1,false\n`,
    );
    const { data: job } = await rpc('rpc_create_import_job', {
      p_import_type: 'products',
      p_file_format: 'csv',
      p_original_filename: `prod-reg-${suffix}.csv`,
      p_file_size_bytes: csv.length,
      p_duplicate_policy: 'reject',
      p_idempotency_key: randomUUID(),
    });
    const jobId = String(job.job_id);
    cleanupPaths.push(String(job.storage_path));
    expect(
      (
        await owner.storage
          .from('stockwise-temp')
          .upload(String(job.storage_path), new Blob([csv], { type: 'text/csv' }), {
            contentType: 'text/csv',
          })
      ).error,
    ).toBeNull();
    expect(
      (
        await rpc('rpc_mark_import_source_verified', {
          p_import_job_id: jobId,
          p_file_size_bytes: csv.length,
          p_file_sha256: createHash('sha256').update(csv).digest('hex'),
        })
      ).error,
    ).toBeNull();
    expect(
      (
        await rpc('rpc_stage_import_rows', {
          p_import_job_id: jobId,
          p_rows: [
            {
              row_number: 1,
              raw_payload: {
                product_name: 'Regresi 4D',
                sku,
                base_unit: 'pcs',
                minimum_stock: '1',
                tracks_expiry: 'false',
              },
            },
          ],
        })
      ).error,
    ).toBeNull();
    expect(await validate(jobId)).toMatchObject({ creatable_rows: 1, invalid_rows: 0 });
    const { last } = await commitAll(jobId, await startLease(jobId));
    expect(last).toMatchObject({ status: 'completed', succeeded_rows: 1 });
    const prodStatus = await (
      await statusRoute(new Request(`http://local/api/imports/${jobId}/status`), {
        params: Promise.resolve({ jobId }),
      })
    ).json();
    expect(prodStatus.data).toMatchObject({
      importType: 'products',
      status: 'completed',
      terminal: true,
      succeededRows: 1,
      transactions: [],
      transactionsCreated: 0,
    });
    const pid = psql(`SELECT id FROM public.products WHERE sku = '${sku}';`);
    expect(pid).not.toBe('');
    expect(snapshot([pid])).toMatchObject({ tx: 0, moves: 0, bal: {} });

    const recon2 = await rpc('rpc_reconcile_inventory_balance');
    expect(recon2.data).toMatchObject({ is_consistent: true });
  });
});
