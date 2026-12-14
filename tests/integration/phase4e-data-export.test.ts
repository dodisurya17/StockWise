// @vitest-environment node
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { strFromU8, unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseEnvFileContent } from '../../scripts/lib/bootstrap-admin.mjs';

vi.mock('server-only', () => ({}));
// The real export Route Handler runs against the real database with a real Owner session client;
// only the cookie-based session lookup (unavailable outside Next.js) is substituted. A counting
// proxy around the client proves the number of database round-trips (no N+1).
const session = vi.hoisted(() => ({
  client: null as unknown,
  mode: 'owner' as 'owner' | 'unauthenticated',
  calls: [] as string[],
}));
vi.mock('@/lib/security/owner', () => {
  class AuthenticationRequiredError extends Error {}
  class OwnerAuthorizationError extends Error {}
  return {
    AuthenticationRequiredError,
    OwnerAuthorizationError,
    requireAuthenticatedOwner: async () => {
      if (session.mode === 'unauthenticated') throw new AuthenticationRequiredError('no session');
      const real = session.client as SupabaseClient;
      const counted = {
        from: (table: string) => {
          session.calls.push(`from:${table}`);
          return real.from(table);
        },
        rpc: (fn: string, args?: Record<string, unknown>) => {
          session.calls.push(`rpc:${fn}`);
          return real.rpc(fn, args);
        },
      };
      return { supabase: counted, profile: { preferredLanguage: 'id' } };
    },
  };
});
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

import { GET as exportRoute } from '../../src/app/api/exports/[dataset]/route';
import { EXPORT_COLUMNS, EXPORT_MAX_ROWS } from '../../src/lib/import-export/export-format';
import {
  chunkStagedImportRows,
  parseProductsImportBytes,
} from '../../src/lib/import-export/products-parser';

/**
 * M4 Phase 4E — Live local Data Export integration tests.
 *
 * Real Owner session + real PostgREST + the real `GET /api/exports/[dataset]` handler + the real M2
 * engine for ledger setup. Database evidence is read with psql inside STOCKWISE_DB_CONTAINER, and
 * beforeAll proves that container is the stack behind the REST URL. Never point at production.
 */

function loadLocalConfig() {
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

const { url, publishableKey, secretKey } = loadLocalConfig();
const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(url);
const configured = Boolean(url && publishableKey && secretKey && isLocal);
const DB_CONTAINER = process.env.STOCKWISE_DB_CONTAINER ?? 'supabase_db_StockWise';
const OWNER_EMAIL = process.env.E2E_OWNER_EMAIL ?? 'e2e-owner@stockwise.local';
const OWNER_PASSWORD = process.env.E2E_OWNER_PASSWORD ?? 'StockWiseE2E123';
const UNIT_PCS = '00000000-0000-4000-8000-000000000101';
const UNIT_KG = '00000000-0000-4000-8000-000000000104';

function psql(sql: string): string {
  return execFileSync(
    'docker',
    ['exec', '-i', DB_CONTAINER, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-At'],
    { input: `\\set ON_ERROR_STOP 1\n${sql}`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
  ).trim();
}

function psqlAsync(sql: string): Promise<{ code: number; err: string }> {
  return new Promise((done) => {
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
    let err = '';
    child.stderr.on('data', (d) => (err += String(d)));
    child.on('close', (code) => done({ code: code ?? -1, err }));
    child.stdin.end(sql);
  });
}

/** md5 fingerprints of every table an export reads (and of import job state). */
function fingerprint(): Record<string, string> {
  const tables: Array<[string, string]> = [
    ['public.products', 'id'],
    ['public.product_barcodes', 'id'],
    ['public.categories', 'id'],
    ['public.inventory_transactions', 'id'],
    ['public.inventory_transaction_items', 'id'],
    ['public.stock_movements', 'id'],
    ['public.inventory_balances', 'product_id, location_id'],
    ['public.batch_inventory_balances', 'batch_id, location_id'],
    ['public.stock_batches', 'id'],
    ['public.stock_counts', 'id'],
    ['public.stock_count_items', 'id'],
    ['public.import_jobs', 'id'],
    ['private.import_job_rows', 'id'],
    ['private.system_operations', 'id'],
  ];
  const out: Record<string, string> = {};
  for (const [t, order] of tables) {
    out[t] = psql(
      `SELECT md5(COALESCE(string_agg(x::text, ',' ORDER BY ${order}), '')) || ':' || count(*) FROM (SELECT * FROM ${t}) x;`,
    );
  }
  return out;
}

function setSystemState(
  state: 'idle' | 'active' | 'recovery_required',
  op: 'backup' | 'restore' | null,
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
function parseCsv(text: string): string[][] {
  const body = text.startsWith('﻿') ? text.slice(1) : text;
  const out: string[][] = [];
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
      out.push(row);
      row = [];
      cell = '';
      i += 1;
    } else cell += ch;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    out.push(row);
  }
  return out;
}

/** Exact decimal arithmetic on NUMERIC(…,4) text (no floats). */
function toScaled(v: string): bigint {
  const neg = v.startsWith('-');
  const [i, f = ''] = v.replace('-', '').split('.');
  const n = BigInt(i ?? '0') * 10000n + BigInt((f + '0000').slice(0, 4));
  return neg ? -n : n;
}

async function callExport(dataset: string, params: Record<string, string>) {
  const qs = new URLSearchParams(params).toString();
  const res = await exportRoute(new Request(`http://localhost/api/exports/${dataset}?${qs}`), {
    params: Promise.resolve({ dataset }),
  });
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { res, bytes, text: new TextDecoder().decode(bytes) };
}

async function csvRows(dataset: string, params: Record<string, string> = {}) {
  const r = await callExport(dataset, { format: 'csv', ...params });
  expect(r.res.status, r.text.slice(0, 300)).toBe(200);
  const rows = parseCsv(r.text);
  const header = rows[0] ?? [];
  const objects = rows
    .slice(1)
    .map((cells) => Object.fromEntries(header.map((h, i) => [h, cells[i] ?? ''])) as CsvRow);
  return { ...r, header, objects };
}

describe.skipIf(!configured)('M4 Phase 4E — Live Local Data Export', () => {
  let admin: SupabaseClient;
  let owner: SupabaseClient;
  let ownerId = '';
  const suffix = randomUUID().slice(0, 6).toUpperCase();
  const cleanupPaths: string[] = [];
  const bulkPrefix = `ZZ4E-BULK-${suffix}-`;

  const P = {
    formula: { id: randomUUID(), sku: `-4E-${suffix}` },
    exp: { id: randomUUID(), sku: `4E-EXP-${suffix}` },
    dec: { id: randomUUID(), sku: `4e-dec-${suffix}` },
  };
  const CAT = { id: randomUUID(), name: `Kategori, "4E" ${suffix}` };
  const EAN = ean13(`00${String(Date.now()).slice(-10)}`);
  const CODE128 = `00aB-${suffix}`;
  const UNKNOWN_BC = `0007-${suffix}`;

  async function rpc<T = Record<string, unknown>>(fn: string, args: Record<string, unknown> = {}) {
    const res = await owner.rpc(fn, args);
    return { data: res.data as T, error: res.error };
  }

  /** Business-local date + n days (YYYY-MM-DD), computed by the database. */
  function businessDatePlus(n: number): string {
    return psql(
      `SELECT ((now() AT TIME ZONE (SELECT timezone FROM public.business_settings WHERE id = 1))::date + ${n})::text;`,
    );
  }

  async function postEngine(
    type: 'stock_in' | 'stock_out',
    items: Record<string, unknown>[],
    extra: Record<string, unknown> = {},
  ) {
    const r = await rpc('rpc_create_and_post_inventory_transaction', {
      p_transaction_type: type,
      p_idempotency_key: randomUUID(),
      p_items: items,
      ...extra,
    });
    if (r.error) throw new Error(`engine ${type}: ${r.error.message}`);
    return r.data;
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
        user_metadata: { full_name: 'Phase 4E Owner' },
      });
      if (error || !created.user) throw new Error(`Owner bootstrap failed: ${error?.message}`);
      ownerId = created.user.id;
      await admin.from('profiles').insert({
        user_id: ownerId,
        full_name: 'Phase 4E Owner',
        role: 'owner',
        preferred_language: 'id',
      });
    } else {
      ownerId = existing[0]!.user_id;
    }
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
    session.client = owner;
    setSystemState('idle', null, ownerId);
    for (const key of ['import_export', 'expiry_tracking']) {
      const { error } = await rpc('rpc_set_feature_enabled', {
        p_feature_key: key,
        p_enabled: true,
      });
      if (error) throw new Error(`enable ${key}: ${error.message}`);
    }

    // Catalog fixtures (direct catalog inserts; NOT inventory mutations).
    psql(`
      INSERT INTO public.categories (id, name, is_active) VALUES ('${CAT.id}', '${CAT.name.replace(/'/g, "''")}', true);
      INSERT INTO public.products (id, sku, name, description, category_id, base_unit_id, purchase_price, selling_price, min_stock_level, tracks_expiry, is_active) VALUES
        ('${P.formula.id}', '${P.formula.sku}', '=HYPERLINK("http://evil","x") ${suffix}', E'Baris 1\\nBaris 2, "kutip" — 日本語 🍵', '${CAT.id}', '${UNIT_PCS}', 1234.5678, 0, 5, false, true),
        ('${P.exp.id}', '${P.exp.sku}', 'Susu Expiry ${suffix}', NULL, NULL, '${UNIT_PCS}', 0, 15000.5, 0, true, true),
        ('${P.dec.id}', '${P.dec.sku}', '+Teh Decimal ${suffix}', NULL, NULL, '${UNIT_KG}', 0.0001, 99999999999999.9999, 2.5, false, true);
      INSERT INTO public.product_barcodes (product_id, barcode, is_primary, symbology) VALUES
        ('${P.formula.id}', '${EAN}', true, 'EAN_13'),
        ('${P.formula.id}', '${CODE128}', false, 'CODE_128'),
        ('${P.formula.id}', '${UNKNOWN_BC}', false, 'UNKNOWN');
    `);
  });

  afterAll(async () => {
    if (!owner) return;
    session.mode = 'owner';
    setSystemState('idle', null, ownerId);
    await rpc('rpc_set_feature_enabled', { p_feature_key: 'import_export', p_enabled: true });
    await rpc('rpc_set_feature_enabled', { p_feature_key: 'expiry_tracking', p_enabled: true });
    // Drain expiry-tracked stock created here (through the engine) so later suites can disable expiry_tracking.
    const qty = psql(
      `SELECT COALESCE(sum(quantity_on_hand), 0)::text FROM public.inventory_balances WHERE product_id = '${P.exp.id}';`,
    );
    if (toScaled(qty) > 0n) {
      await postEngine('stock_out', [{ product_id: P.exp.id, entered_quantity: qty }], {
        p_reason_code: 'sale',
      });
    }
    // Bulk products are unreferenced catalog rows: archive them so they never leak into other suites' totals.
    psql(
      `UPDATE public.products SET is_active = false, archived_at = now() WHERE sku LIKE '${bulkPrefix}%' AND is_active;`,
    );
    if (cleanupPaths.length > 0) await admin.storage.from('stockwise-temp').remove(cleanupPaths);
  });

  // ---------------------------------------------------------------------------------------------
  // Authorization & gates
  // ---------------------------------------------------------------------------------------------
  it('rejects unauthenticated requests with 401 and structured JSON', async () => {
    session.mode = 'unauthenticated';
    try {
      const { res, text } = await callExport('products', { format: 'csv' });
      expect(res.status).toBe(401);
      expect(JSON.parse(text)).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    } finally {
      session.mode = 'owner';
    }
  });

  it('denies the export RPC to anon and to authenticated non-Owners at the database', async () => {
    const anon = createClient(url, publishableKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const anonRes = await anon.rpc('rpc_export_dataset', {
      p_dataset: 'products',
      p_location_id: randomUUID(),
    });
    expect(anonRes.error).not.toBeNull();
    expect(anonRes.data).toBeNull();

    const email = `nonowner-4e-${suffix.toLowerCase()}@stockwise.local`;
    const { data: u, error: uErr } = await admin.auth.admin.createUser({
      email,
      password: 'NonOwner4E!x',
      email_confirm: true,
    });
    expect(uErr).toBeNull();
    try {
      const other = createClient(url, publishableKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
      await other.auth.signInWithPassword({ email, password: 'NonOwner4E!x' });
      const res = await other.rpc('rpc_export_dataset', {
        p_dataset: 'products',
        p_location_id: '00000000-0000-4000-8000-000000000201',
      });
      expect(res.error?.code).toBe('42501');
      expect(res.data).toBeNull();
    } finally {
      if (u.user) await admin.auth.admin.deleteUser(u.user.id);
    }
  });

  it('expiry export requires expiry_tracking (route 403 and database 23514)', async () => {
    const off = await rpc('rpc_set_feature_enabled', {
      p_feature_key: 'expiry_tracking',
      p_enabled: false,
    });
    expect(off.error, 'precondition: no positive expiry-tracked stock may exist').toBeNull();
    try {
      const { res, text } = await callExport('expiry', { format: 'xlsx' });
      expect(res.status).toBe(403);
      expect(JSON.parse(text)).toMatchObject({
        code: 'FEATURE_DISABLED',
        messageKey: 'errors.expiryTrackingDisabled',
      });
      const db = await rpc('rpc_export_dataset', {
        p_dataset: 'expiry',
        p_location_id: '00000000-0000-4000-8000-000000000201',
      });
      expect(db.error?.code).toBe('23514');
    } finally {
      await rpc('rpc_set_feature_enabled', { p_feature_key: 'expiry_tracking', p_enabled: true });
    }
  });

  it('import_export disabled -> 403 at the route AND at the database', async () => {
    const off = await rpc('rpc_set_feature_enabled', {
      p_feature_key: 'import_export',
      p_enabled: false,
    });
    expect(off.error).toBeNull();
    try {
      const { res, text } = await callExport('products', { format: 'csv' });
      expect(res.status).toBe(403);
      expect(JSON.parse(text)).toMatchObject({
        ok: false,
        code: 'FEATURE_DISABLED',
        messageKey: 'errors.importExportDisabled',
      });
      const db = await rpc('rpc_export_dataset', {
        p_dataset: 'products',
        p_location_id: '00000000-0000-4000-8000-000000000201',
      });
      expect(db.error?.code).toBe('23514');
      expect(JSON.stringify(db.error)).not.toMatch(/SELECT|plpgsql|line \d/);
    } finally {
      await rpc('rpc_set_feature_enabled', { p_feature_key: 'import_export', p_enabled: true });
    }
  });

  it('maintenance: active backup still exports; recovery_required and restore fail closed (503)', async () => {
    try {
      setSystemState('active', 'backup', ownerId);
      const ok = await callExport('products', { format: 'csv' });
      expect(ok.res.status).toBe(200);

      setSystemState('recovery_required', 'backup', ownerId);
      const rec = await callExport('products', { format: 'csv' });
      expect(rec.res.status).toBe(503);
      expect(JSON.parse(rec.text)).toMatchObject({
        code: 'MAINTENANCE_ACTIVE',
        messageKey: 'importExport.export.errors.systemUnavailable',
      });
      const db = await rpc('rpc_export_dataset', {
        p_dataset: 'products',
        p_location_id: '00000000-0000-4000-8000-000000000201',
      });
      expect(db.error?.code).toBe('55P03');

      setSystemState('active', 'restore', ownerId);
      const restore = await callExport('current_stock', { format: 'xlsx' });
      expect(restore.res.status).toBe(503);
    } finally {
      setSystemState('idle', null, ownerId);
    }
  });

  it('rejects invalid requests with 400 structured JSON (unknown dataset/format, bad dates, bad job id)', async () => {
    for (const [dataset, params] of [
      ['categories', { format: 'csv' }],
      ['products', { format: 'pdf' }],
      ['stock_in', { format: 'csv', from: '2026-02-30' }],
      ['stock_in', { format: 'csv', from: '2026-12-10', to: '2026-12-01' }],
      ['products', { format: 'csv', includeArchived: 'yes' }],
      ['import_errors', { format: 'csv', jobId: 'not-a-uuid' }],
    ] as const) {
      const { res, text } = await callExport(dataset, params as Record<string, string>);
      expect(res.status, `${dataset} ${JSON.stringify(params)}`).toBe(400);
      expect(JSON.parse(text)).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    }
  });

  // ---------------------------------------------------------------------------------------------
  // Contents, typing, headers
  // ---------------------------------------------------------------------------------------------
  it('products CSV: headers, protected formula-like text, exact identifiers, secondary barcodes, NUMERIC', async () => {
    const { res, header, objects } = await csvRows('products');
    expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Content-Disposition')).toMatch(
      /^attachment; filename="stockwise_products_\d{8}_\d{6}\.csv"; filename\*=UTF-8''stockwise_products_\d{8}_\d{6}\.csv$/,
    );
    expect(res.headers.get('X-Export-Truncated')).toBe('false');
    expect(Number(res.headers.get('X-Export-Row-Count'))).toBe(objects.length);
    expect(header).toEqual(EXPORT_COLUMNS.products.map((c) => c.key));

    const formula = objects.find((o) => o.sku === `'${P.formula.sku}`);
    expect(formula, 'SKU starting with "-" is apostrophe-protected in CSV').toBeDefined();
    expect(formula!.product_name).toBe(`'=HYPERLINK("http://evil","x") ${suffix}`);
    expect(formula!.barcode).toBe(EAN);
    expect(formula!.barcode.startsWith('00')).toBe(true);
    expect(formula!.barcode_symbology).toBe('EAN_13');
    // Deterministic order: insertion time, then barcode text in byte order ('0007-' < '00aB-').
    expect(formula!.secondary_barcodes).toBe(`UNKNOWN:${UNKNOWN_BC};CODE_128:${CODE128}`);
    expect(formula!.secondary_barcodes_json).toBe(
      `[{"symbology":"UNKNOWN","barcode":"${UNKNOWN_BC}"},{"symbology":"CODE_128","barcode":"${CODE128}"}]`,
    );
    expect(formula!.category).toBe(CAT.name);
    expect(formula!.description).toBe('Baris 1\nBaris 2, "kutip" — 日本語 🍵');
    expect(formula!.purchase_price).toBe('1234.5678');
    expect(formula!.selling_price).toBe('0.0000');
    expect(formula!.minimum_stock).toBe('5.0000');

    const dec = objects.find((o) => o.sku === P.dec.sku);
    expect(dec!.product_name).toBe(`'+Teh Decimal ${suffix}`);
    expect(dec!.selling_price).toBe('99999999999999.9999');
    expect(dec!.purchase_price).toBe('0.0001');
    expect(dec!.minimum_stock).toBe('2.5000');
    expect(dec!.base_unit).toBe('kg');
  });

  it('products ordering is deterministic and matches lower(sku), sku, id; repeated exports are byte-identical', async () => {
    const a = await csvRows('products');
    const b = await csvRows('products');
    expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(true);
    const expected = psql(
      `SELECT string_agg(sku, '|' ORDER BY lower(sku), sku, id) FROM public.products WHERE is_active;`,
    ).split('|');
    const actual = a.objects.map((o) =>
      o.sku.startsWith("'") && /^'[=+\-@]/.test(o.sku) ? o.sku.slice(1) : o.sku,
    );
    expect(actual).toEqual(expected);
  });

  it('products XLSX through the real route: exact string cells, no formulas, lossless re-import parse', async () => {
    const { res, bytes } = await callExport('products', { format: 'xlsx' });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(res.headers.get('Content-Disposition')).toMatch(
      /filename="stockwise_products_\d{8}_\d{6}\.xlsx"/,
    );
    expect(res.headers.get('X-Export-Byte-Length')).toBe(String(bytes.byteLength));
    const files = unzipSync(bytes);
    const sheet = strFromU8(files['xl/worksheets/sheet1.xml']!);
    expect(sheet).not.toMatch(/<f[ >]/);

    const parsed = await parseProductsImportBytes(bytes, 'xlsx');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const row = parsed.rows.find((r) => r.rawPayload.sku === P.formula.sku)?.rawPayload;
    expect(row, 'SKU starting with "-" round-trips EXACTLY in XLSX').toBeDefined();
    expect(row!.product_name).toBe(`=HYPERLINK("http://evil","x") ${suffix}`);
    expect(row!.barcode).toBe(EAN);
    expect(row!.secondary_barcodes).toBe(`UNKNOWN:${UNKNOWN_BC};CODE_128:${CODE128}`);
    const dec = parsed.rows.find((r) => r.rawPayload.sku === P.dec.sku)?.rawPayload;
    expect(dec!.selling_price).toBe('99999999999999.9999');
  });

  it('ledger datasets: exact quantities/costs, batches, business-date range, movements reconcile with balance', async () => {
    await postEngine(
      'stock_in',
      [
        {
          product_id: P.exp.id,
          entered_quantity: '10',
          unit_cost: '1500',
          batch_number: `B1-${suffix}`,
          expiry_date: businessDatePlus(5),
        },
        {
          product_id: P.exp.id,
          entered_quantity: '4',
          unit_cost: '1600',
          batch_number: `B2-${suffix}`,
          expiry_date: '2999-12-31',
        },
        { product_id: P.dec.id, entered_quantity: '2.5', unit_cost: '100.1234' },
      ],
      { p_reference_number: `REF-${suffix}` },
    );
    await postEngine('stock_out', [{ product_id: P.dec.id, entered_quantity: '0.5' }], {
      p_reason_code: 'sale',
    });

    const today = psql(
      `SELECT (now() AT TIME ZONE (SELECT timezone FROM public.business_settings WHERE id = 1))::date::text;`,
    );
    const sin = await csvRows('stock_in', { from: today, to: today });
    expect(sin.res.headers.get('Content-Disposition')).toContain(
      `stockwise_stock_in_${today}_to_${today}_`,
    );
    const mine = sin.objects.filter((o) => o.sku === P.exp.sku || o.sku === P.dec.sku);
    expect(mine).toHaveLength(3);
    expect(sin.objects.every((o) => o.transaction_type === 'stock_in')).toBe(true);
    const b1 = mine.find((o) => o.batch_number === `B1-${suffix}`)!;
    expect(b1).toMatchObject({
      quantity_delta: '10.0000',
      unit_cost: '1500.0000',
      value_delta: '15000.0000',
      expiry_date: businessDatePlus(5),
      reference_number: `REF-${suffix}`,
    });
    expect(b1.occurred_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);

    const sout = await csvRows('stock_out', { from: today, to: today });
    const out = sout.objects.find((o) => o.sku === P.dec.sku)!;
    expect(out).toMatchObject({
      quantity_delta: '-0.5000',
      reason_code: 'sale',
      transaction_type: 'stock_out',
    });

    const past = await csvRows('stock_movements', { from: '2000-01-01', to: '2000-01-31' });
    expect(past.objects).toHaveLength(0);
    expect(past.res.headers.get('X-Export-Row-Count')).toBe('0');

    const moves = await csvRows('stock_movements');
    const stock = await csvRows('current_stock');
    const sum = moves.objects
      .filter((o) => o.sku === P.dec.sku)
      .reduce((acc, o) => acc + toScaled(o.quantity_delta), 0n);
    const bal = stock.objects.find((o) => o.sku === P.dec.sku)!;
    expect(bal.quantity_on_hand).toBe('2.0000');
    expect(sum).toBe(toScaled(bal.quantity_on_hand));
    expect(bal.stock_status).toBe('low_stock');
    const expBal = stock.objects.find((o) => o.sku === P.exp.sku)!;
    expect(expBal).toMatchObject({
      quantity_on_hand: '14.0000',
      average_unit_cost: '1528.5714',
      total_value: '21400.0000',
      stock_status: 'in_stock',
    });
    // Movement order: newest first.
    const times = moves.objects.map((o) => o.occurred_at);
    expect([...times].sort().reverse()).toEqual(times);
  });

  it('expiry CSV/XLSX: FEFO order, real date cells, buckets relative to the business date', async () => {
    const csv = await csvRows('expiry');
    const mine = csv.objects.filter((o) => o.sku === P.exp.sku);
    expect(mine.map((o) => o.batch_number)).toEqual([`B1-${suffix}`, `B2-${suffix}`]);
    expect(mine[0]).toMatchObject({
      expiry_date: businessDatePlus(5),
      days_until_expiry: '5',
      expiry_bucket: 'due_7d',
      quantity_on_hand: '10.0000',
    });
    expect(mine[1]).toMatchObject({ expiry_bucket: 'safe' });

    const { bytes } = await callExport('expiry', { format: 'xlsx' });
    const { default: readXlsxFile } = await import('read-excel-file/node');
    const sheets = (await readXlsxFile(Buffer.from(bytes))) as unknown;
    const data =
      Array.isArray(sheets) &&
      sheets[0] &&
      typeof sheets[0] === 'object' &&
      'data' in (sheets[0] as object)
        ? (sheets[0] as { data: unknown[][] }).data
        : (sheets as unknown[][]);
    const row = data.find((r) => r[2] === `B1-${suffix}`)!;
    expect(row[3]).toBeInstanceOf(Date);
    expect((row[3] as Date).toISOString().slice(0, 10)).toBe(businessDatePlus(5));
  });

  it('uses a constant number of database calls (no N+1) and exactly one snapshot RPC per export', async () => {
    session.calls = [];
    await callExport('products', { format: 'csv' });
    const small = [...session.calls];
    expect(small.filter((c) => c === 'rpc:rpc_export_dataset')).toHaveLength(1);
    expect(small.filter((c) => c.startsWith('from:')).sort()).toEqual([
      'from:business_settings',
      'from:feature_flags',
      'from:locations',
    ]);
    expect(small).toHaveLength(5);
  });

  // ---------------------------------------------------------------------------------------------
  // 10,000-row cap
  // ---------------------------------------------------------------------------------------------
  // ---------------------------------------------------------------------------------------------
  // Lossless secondary barcodes: export -> REAL Products Import (parser + staging + DB validation
  // + commit) -> identical barcode identities. The exported file is imported UNCHANGED.
  // ---------------------------------------------------------------------------------------------
  type Identity = {
    symbology: string;
    barcode: string;
    canonical_key: string;
    is_primary: boolean;
  };

  function identitiesOf(sku: string): Identity[] {
    const raw =
      psql(`SELECT COALESCE(json_agg(json_build_object('symbology', b.symbology, 'barcode', b.barcode,
        'canonical_key', b.canonical_key, 'is_primary', b.is_primary) ORDER BY b.canonical_key), '[]')::text
      FROM public.product_barcodes b JOIN public.products p ON p.id = b.product_id WHERE p.sku = '${sku}';`);
    return JSON.parse(raw) as Identity[];
  }

  /** Runs the real Products Import pipeline on file bytes exactly as the browser would. */
  async function importProductsFile(
    bytes: Uint8Array,
    format: 'csv' | 'xlsx',
    policy: 'reject' | 'skip',
    expectedCreatable: number,
  ) {
    const mime =
      format === 'csv'
        ? 'text/csv'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const { data: job, error: jobErr } = await rpc<{ job_id: string; storage_path: string }>(
      'rpc_create_import_job',
      {
        p_import_type: 'products',
        p_file_format: format,
        p_original_filename: `rt-${suffix}.${format}`,
        p_file_size_bytes: bytes.length,
        p_duplicate_policy: policy,
        p_idempotency_key: randomUUID(),
      },
    );
    expect(jobErr).toBeNull();
    const jobId = String(job.job_id);
    cleanupPaths.push(String(job.storage_path));
    const up = await owner.storage
      .from('stockwise-temp')
      .upload(String(job.storage_path), new Blob([Uint8Array.from(bytes)], { type: mime }), {
        contentType: mime,
        upsert: false,
      });
    expect(up.error).toBeNull();
    expect(
      (
        await rpc('rpc_mark_import_source_verified', {
          p_import_job_id: jobId,
          p_file_size_bytes: bytes.length,
          p_file_sha256: createHash('sha256').update(bytes).digest('hex'),
        })
      ).error,
    ).toBeNull();
    const parsed = await parseProductsImportBytes(bytes, format);
    if (!parsed.ok) throw new Error(`parse failed: ${parsed.reason}`);
    for (const chunk of chunkStagedImportRows(parsed.rows)) {
      const st = await rpc('rpc_stage_import_rows', {
        p_import_job_id: jobId,
        p_rows: chunk.map((r) => ({ row_number: r.rowNumber, raw_payload: r.rawPayload })),
      });
      expect(st.error).toBeNull();
    }
    const val = await rpc<{ creatable_rows: number }>('rpc_finalize_import_validation', {
      p_import_job_id: jobId,
    });
    expect(val.error).toBeNull();
    if (val.data.creatable_rows !== expectedCreatable) {
      // Never commit an unexpected set of products into the shared test database.
      await rpc('rpc_cancel_or_finalize_import_job', {
        p_import_job_id: jobId,
        p_reason: 'test guard',
      });
      throw new Error(
        `expected ${expectedCreatable} creatable rows, got ${val.data.creatable_rows}: ${psql(
          `SELECT string_agg(row_number || ':' || validation_status || ':' || COALESCE(normalized_payload->>'_action', '') || ':' || error_messages::text, E'\n' ORDER BY row_number) FROM private.import_job_rows WHERE import_job_id = '${jobId}' AND (validation_status <> 'valid' OR normalized_payload->>'_action' = 'create') LIMIT 50;`,
        )}`,
      );
    }
    const lease = await rpc<{ lease_token: string }>('rpc_start_import_processing', {
      p_import_job_id: jobId,
      p_lease_seconds: 120,
    });
    expect(lease.error).toBeNull();
    for (let i = 0; i < 50; i += 1) {
      const c = await rpc<{ done: boolean }>('rpc_commit_import_chunk', {
        p_import_job_id: jobId,
        p_lease_token: lease.data.lease_token,
        p_max_groups: 25,
        p_max_rows: 500,
      });
      expect(c.error).toBeNull();
      if (c.data.done) break;
    }
    return { jobId, parsed };
  }

  for (const format of ['csv', 'xlsx'] as const) {
    it(`${format.toUpperCase()}: export -> unchanged file -> real Products Import preserves every barcode identity (";", ":", zeros, case)`, async () => {
      const tag = `${format}${suffix}`;
      const sku = `4E-RT-${tag}`;
      const productId = randomUUID();
      const primary = `P;${tag}`; // primary barcode with ';' (own column, unchanged behaviour)
      const ean = ean13(`00${String(Date.now()).slice(-6)}${format === 'csv' ? '1111' : '2222'}`);
      const secondaries: [string, string][] = [
        ['CODE_128', `AB;12-${tag}`],
        ['CODE_128', `aB:cD-${tag}`],
        ['UNKNOWN', `0007-${tag}`],
        ['UNKNOWN', `x;y ${tag}`],
        ['EAN_13', ean],
        ['CODE_128', `Q"\;${tag}`],
        ['CODE_128', `K:V-${tag}`],
      ];
      const q = (v: string) => `'${v.replace(/'/g, "''")}'`;
      psql(`
        INSERT INTO public.products (id, sku, name, base_unit_id, purchase_price, selling_price, min_stock_level, tracks_expiry, is_active)
        VALUES ('${productId}', '${sku}', 'Round Trip ${tag}', '${UNIT_PCS}', 10.5, 12, 0, false, true);
        INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary) VALUES
          ('${productId}', ${q(primary)}, 'CODE_128', true),
          ${secondaries.map(([sym, bc]) => `('${productId}', ${q(bc)}, '${sym}', false)`).join(',\n          ')};
      `);
      const before = identitiesOf(sku);
      expect(before).toHaveLength(8);

      const { res, bytes } = await callExport('products', { format });
      expect(res.status).toBe(200);
      expect(Number(res.headers.get('X-Export-Json-Only-Barcodes'))).toBeGreaterThanOrEqual(3);

      // The exported cells, read back by the REAL import parser.
      const exported = await parseProductsImportBytes(bytes, format);
      if (!exported.ok) throw new Error(exported.reason);
      const row = exported.rows.find((r) => r.rawPayload.sku === sku)?.rawPayload;
      expect(row).toBeDefined();
      const json = JSON.parse(row!.secondary_barcodes_json!) as {
        symbology: string;
        barcode: string;
      }[];
      expect(Object.keys(json[0]!)).toEqual(['symbology', 'barcode']);
      expect(new Set(json.map((e) => `${e.symbology}|${e.barcode}`))).toEqual(
        new Set(secondaries.map(([s, b]) => `${s}|${b}`)),
      );
      expect(row!.secondary_barcodes).toBe(
        json
          .filter((e) => !e.barcode.includes(';'))
          .map((e) => `${e.symbology}:${e.barcode}`)
          .join(';'),
      );
      expect(row!.barcode).toBe(primary);
      expect(row!.barcode_symbology).toBe('CODE_128');

      // Retire the original identities (test-only catalog edit), then import the SAME bytes.
      psql(`DELETE FROM public.product_barcodes WHERE product_id = '${productId}';
            UPDATE public.products SET sku = '${sku}-OLD', is_active = false, archived_at = now() WHERE id = '${productId}';`);
      // 'skip': every other exported product is an existing SKU and is skipped; exactly ONE row creates.
      await importProductsFile(bytes, format, 'skip', 1);

      const after = identitiesOf(sku);
      expect(after).toEqual(before); // same symbology, payload, canonical key and primary flag
      expect(
        Number(
          psql(
            `SELECT count(*) FROM public.product_barcodes WHERE canonical_key IN (${before.map((b) => q(b.canonical_key)).join(',')});`,
          ),
        ),
        'no extra identity anywhere',
      ).toBe(before.length);
    });
  }

  it('old Products Import file without secondary_barcodes_json keeps the Phase 4C behaviour', async () => {
    const sku = `4E-OLD-${suffix}`;
    const csv =
      'product_name,sku,base_unit,minimum_stock,tracks_expiry,barcode,barcode_symbology,secondary_barcodes\r\n' +
      `Old File ${suffix},${sku},pcs,0,false,,,CODE_128:Old-${suffix};00456${suffix.replace(/\D/g, '')};K:V-${suffix}\r\n`;
    const bytes = new TextEncoder().encode(csv);
    const { parsed } = await importProductsFile(bytes, 'csv', 'reject', 1);
    expect(parsed.ok && 'secondary_barcodes_json' in parsed.rows[0]!.rawPayload).toBe(false);
    const ids = identitiesOf(sku).map((i) => `${i.symbology}|${i.barcode}`);
    // Legacy rules: explicit prefix honoured; no prefix -> UNKNOWN; unknown prefix "K" -> whole token UNKNOWN.
    expect(ids.sort()).toEqual(
      [
        `CODE_128|Old-${suffix}`,
        `UNKNOWN|00456${suffix.replace(/\D/g, '')}`,
        `UNKNOWN|K:V-${suffix}`,
      ].sort(),
    );
  });

  it('malformed JSON or a legacy projection mismatch is a structured row error, never a fallback', async () => {
    const header =
      'product_name,sku,base_unit,minimum_stock,tracks_expiry,secondary_barcodes,secondary_barcodes_json\r\n';
    const cell = (v: string) => `"${v.replace(/"/g, '""')}"`;
    const csv =
      header +
      `Bad Json ${suffix},4E-BJ-${suffix},pcs,0,false,CODE_128:BJ-${suffix},${cell(`[{"symbology":"CODE_128","barcode":"BJ-${suffix}"}`)}\r\n` +
      `Bad Proj ${suffix},4E-BP-${suffix},pcs,0,false,CODE_128:B;P-${suffix},${cell(`[{"symbology":"CODE_128","barcode":"B;P-${suffix}"}]`)}\r\n`;
    const bytes = new TextEncoder().encode(csv);
    const { data: job } = await rpc<{ job_id: string; storage_path: string }>(
      'rpc_create_import_job',
      {
        p_import_type: 'products',
        p_file_format: 'csv',
        p_original_filename: `bad-${suffix}.csv`,
        p_file_size_bytes: bytes.length,
        p_duplicate_policy: 'reject',
        p_idempotency_key: randomUUID(),
      },
    );
    cleanupPaths.push(String(job.storage_path));
    await owner.storage
      .from('stockwise-temp')
      .upload(String(job.storage_path), new Blob([bytes], { type: 'text/csv' }), {
        contentType: 'text/csv',
      });
    await rpc('rpc_mark_import_source_verified', {
      p_import_job_id: job.job_id,
      p_file_size_bytes: bytes.length,
      p_file_sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    const parsed = await parseProductsImportBytes(bytes, 'csv');
    if (!parsed.ok) throw new Error(parsed.reason);
    await rpc('rpc_stage_import_rows', {
      p_import_job_id: job.job_id,
      p_rows: parsed.rows.map((r) => ({ row_number: r.rowNumber, raw_payload: r.rawPayload })),
    });
    const val = await rpc<{ valid_rows: number; invalid_rows: number }>(
      'rpc_finalize_import_validation',
      { p_import_job_id: job.job_id },
    );
    expect([val.data.valid_rows, val.data.invalid_rows]).toEqual([0, 2]);

    const en = await csvRows('import_errors', { jobId: job.job_id, locale: 'en' });
    expect(en.objects.map((o) => `${o.row_number}:${o.error_codes}:${o.error_fields}`)).toEqual([
      '1:INVALID_SECONDARY_BARCODES_JSON:secondary_barcodes_json',
      '2:SECONDARY_BARCODES_PROJECTION_MISMATCH:secondary_barcodes',
    ]);
    expect(en.objects[1]!.error_messages).toContain('Expected ""');
    const id = await csvRows('import_errors', { jobId: job.job_id, locale: 'id' });
    expect(id.objects[0]!.error_messages).toContain('secondary_barcodes_json tidak valid');
    await rpc('rpc_cancel_or_finalize_import_job', {
      p_import_job_id: job.job_id,
      p_reason: 'test cleanup',
    });
  });

  it('exactly 10,000 rows is complete; 10,001 rows is truncated to 10,000 with the warning metadata', async () => {
    const active = Number(psql(`SELECT count(*) FROM public.products WHERE is_active;`));
    const needed = EXPORT_MAX_ROWS - active;
    expect(needed).toBeGreaterThan(0);
    psql(`INSERT INTO public.products (sku, name, base_unit_id, min_stock_level, is_active)
          SELECT '${bulkPrefix}' || lpad(g::text, 5, '0'), 'Bulk ' || g, '${UNIT_PCS}', 0, true
          FROM generate_series(1, ${needed}) g;`);

    session.calls = [];
    const exact = await csvRows('products');
    expect(exact.res.headers.get('X-Export-Row-Count')).toBe('10000');
    expect(exact.res.headers.get('X-Export-Truncated')).toBe('false');
    expect(exact.objects).toHaveLength(EXPORT_MAX_ROWS);
    expect(session.calls).toHaveLength(5); // same call count with 10,000 rows (no N+1)

    psql(`INSERT INTO public.products (sku, name, base_unit_id, min_stock_level, is_active)
          VALUES ('${bulkPrefix}99999', 'Bulk last', '${UNIT_PCS}', 0, true);`);
    const over = await csvRows('products');
    expect(over.res.headers.get('X-Export-Truncated')).toBe('true');
    expect(over.res.headers.get('X-Export-Row-Count')).toBe('10000');
    expect(over.res.headers.get('X-Export-Limit')).toBe('10000');
    expect(over.objects).toHaveLength(EXPORT_MAX_ROWS);
    // Deterministic prefix: the truncated export is exactly the first 10,000 rows of the full order.
    expect(over.objects.map((o) => o.sku)).toEqual(exact.objects.map((o) => o.sku));
    expect(over.objects.some((o) => o.sku === `${bulkPrefix}99999`)).toBe(false);

    const xlsx = await callExport('products', { format: 'xlsx' });
    expect(xlsx.res.headers.get('X-Export-Truncated')).toBe('true');
    const parsed = await parseProductsImportBytes(xlsx.bytes, 'xlsx');
    expect(parsed.ok && parsed.rows.length).toBe(EXPORT_MAX_ROWS);

    psql(
      `UPDATE public.products SET is_active = false, archived_at = now() WHERE sku LIKE '${bulkPrefix}%';`,
    );
    const archived = await csvRows('products', { includeArchived: 'true' });
    expect(archived.res.headers.get('X-Export-Truncated')).toBe('true');
    expect(archived.objects.some((o) => o.status === 'archived')).toBe(true);
  });

  // ---------------------------------------------------------------------------------------------
  // Import errors (per job) through the existing keyset read
  // ---------------------------------------------------------------------------------------------
  it('import errors export: localized messages, exact raw values, job state unchanged', async () => {
    const csvText =
      'product_name,sku,base_unit,minimum_stock,tracks_expiry\n' +
      `Valid ${suffix},4E-IMP-OK-${suffix},pcs,0,false\n` +
      `Bad unit ${suffix},4E-IMP-BAD-${suffix},notaunit,0,false\n` +
      `,0042-${suffix},pcs,-1,maybe\n`;
    const bytes = new TextEncoder().encode(csvText);
    const { data: job, error: jobErr } = await rpc('rpc_create_import_job', {
      p_import_type: 'products',
      p_file_format: 'csv',
      p_original_filename: `exp-${suffix}.csv`,
      p_file_size_bytes: bytes.length,
      p_duplicate_policy: 'reject',
      p_idempotency_key: randomUUID(),
    });
    expect(jobErr).toBeNull();
    const jobId = String(job.job_id);
    cleanupPaths.push(String(job.storage_path));
    const up = await owner.storage
      .from('stockwise-temp')
      .upload(String(job.storage_path), new Blob([bytes], { type: 'text/csv' }), {
        contentType: 'text/csv',
        upsert: false,
      });
    expect(up.error).toBeNull();
    expect(
      (
        await rpc('rpc_mark_import_source_verified', {
          p_import_job_id: jobId,
          p_file_size_bytes: bytes.length,
          p_file_sha256: createHash('sha256').update(bytes).digest('hex'),
        })
      ).error,
    ).toBeNull();
    const parsed = await parseProductsImportBytes(bytes, 'csv');
    if (!parsed.ok) throw new Error(parsed.reason);
    for (const chunk of chunkStagedImportRows(parsed.rows)) {
      expect(
        (
          await rpc('rpc_stage_import_rows', {
            p_import_job_id: jobId,
            p_rows: chunk.map((r) => ({ row_number: r.rowNumber, raw_payload: r.rawPayload })),
          })
        ).error,
      ).toBeNull();
    }
    const val = await rpc('rpc_finalize_import_validation', { p_import_job_id: jobId });
    expect(val.error).toBeNull();
    const jobBefore = psql(
      `SELECT row_to_json(j)::text FROM public.import_jobs j WHERE id = '${jobId}';`,
    );

    const en = await csvRows('import_errors', { jobId, locale: 'en' });
    expect(en.res.headers.get('Content-Disposition')).toContain(
      `stockwise_import_errors_${jobId.slice(0, 8)}_`,
    );
    expect(en.header).toEqual(EXPORT_COLUMNS.import_errors.map((c) => c.key));
    expect(en.objects.map((o) => o.row_number)).toEqual(['2', '3']); // 1-based data rows
    expect(en.objects[0]!.error_codes).toContain('UNIT');
    expect(en.objects[0]!.error_messages).not.toBe(en.objects[0]!.error_codes);
    expect(en.objects[1]!.sku).toBe(`0042-${suffix}`);
    expect(JSON.parse(en.objects[1]!.raw_data)).toMatchObject({
      sku: `0042-${suffix}`,
      minimum_stock: '-1',
      tracks_expiry: 'maybe',
    });

    const id = await csvRows('import_errors', { jobId, locale: 'id' });
    expect(id.objects[0]!.error_messages).not.toBe(en.objects[0]!.error_messages);

    const xlsx = await callExport('import_errors', { format: 'xlsx', jobId });
    expect(xlsx.res.status).toBe(200);
    expect(
      psql(`SELECT row_to_json(j)::text FROM public.import_jobs j WHERE id = '${jobId}';`),
    ).toBe(jobBefore);

    const missing = await callExport('import_errors', { format: 'csv', jobId: randomUUID() });
    expect(missing.res.status).toBe(404);

    // Leave no open import job behind (an open job locks the import_export flag for other suites).
    const cancel = await rpc('rpc_cancel_or_finalize_import_job', {
      p_import_job_id: jobId,
      p_reason: 'phase4e-test-cleanup',
    });
    expect(cancel.error).toBeNull();
  });

  // ---------------------------------------------------------------------------------------------
  // Read-only proof & snapshot consistency
  // ---------------------------------------------------------------------------------------------
  it('every dataset in both formats is read-only (before/after fingerprints of all touched tables)', async () => {
    const before = fingerprint();
    const jobId = psql(`SELECT id FROM public.import_jobs ORDER BY created_at DESC LIMIT 1;`);
    for (const format of ['csv', 'xlsx']) {
      for (const dataset of [
        'products',
        'current_stock',
        'stock_movements',
        'stock_in',
        'stock_out',
        'expiry',
        'stock_opname',
      ]) {
        const { res } = await callExport(dataset, { format, includeArchived: 'true' });
        expect(res.status, `${dataset}/${format}`).toBe(200);
      }
      if (jobId) {
        const { res } = await callExport('import_errors', { format, jobId });
        expect(res.status).toBe(200);
      }
    }
    expect(fingerprint()).toEqual(before);
  });

  it('related records come from one snapshot under concurrent atomic writes', async () => {
    // A concurrent session commits 150 transactions, each changing a product AND its category to
    // the same generation marker. Every export must see a matching pair (never a torn mix).
    const gen = (i: number) => `GEN-${suffix}-${String(i).padStart(4, '0')}`;
    const writer = psqlAsync(`
      DO $$
      BEGIN
        FOR i IN 1..150 LOOP
          UPDATE public.products SET description = 'GEN-${suffix}-' || lpad(i::text, 4, '0') WHERE id = '${P.formula.id}';
          PERFORM pg_sleep(0.01);
          UPDATE public.categories SET description = 'GEN-${suffix}-' || lpad(i::text, 4, '0'), name = 'GEN-${suffix}-' || lpad(i::text, 4, '0') WHERE id = '${CAT.id}';
          COMMIT;
        END LOOP;
      END $$;`);
    const seen = new Set<string>();
    let done = false;
    void writer.then(() => (done = true));
    let rounds = 0;
    while (!done && rounds < 60) {
      const { objects } = await csvRows('products');
      const row = objects.find((o) => o.sku === `'${P.formula.sku}`)!;
      if (row.description.startsWith('GEN-')) {
        expect(row.category, `torn read in round ${rounds}`).toBe(row.description);
        seen.add(row.description);
      }
      rounds += 1;
    }
    const result = await writer;
    expect(result.code, result.err).toBe(0);
    expect(seen.size, 'exports actually overlapped concurrent commits').toBeGreaterThan(1);
    expect([...seen].every((g) => /^GEN-/.test(g) && g <= gen(150))).toBe(true);
  });
});
