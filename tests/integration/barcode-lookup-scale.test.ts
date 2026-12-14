// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseEnvFileContent } from '../../scripts/lib/bootstrap-admin.mjs';

vi.mock('server-only', () => ({}));

// Only the authentication boundary is replaced: the real action then talks to the real database
// as the signed-in Owner (RLS, feature flag, the lookup function and the by-id detail loader all
// apply).
const ownerHolder = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/security/owner', () => ({
  requireAuthenticatedOwner: async () => ({ supabase: ownerHolder.client }),
  AuthenticationRequiredError: class extends Error {},
  OwnerAuthorizationError: class extends Error {},
}));
vi.mock('@/lib/storage/images-server', () => ({
  createSignedImageUrl: async () => null,
}));

import { lookupBarcodeAction } from '@/lib/actions/barcode-lookup';
import {
  type BarcodeLookupResponse,
  type BarcodeScanMetadata,
  computeBarcodeCanonicalKey,
  hasValidGs1CheckDigit,
  isValidUpcE8,
  toBarcodeLookupInput,
} from '@/lib/barcode/barcode-utils';
import type { BarcodeLookupContext } from '@/lib/barcode/lookup-details';

/**
 * Barcode lookup against catalogs LARGER than PostgREST's 1,000-row response cap.
 *
 * Before: the barcode catalog, the product list and a stock-count session's items were fetched whole
 * and searched in the browser, so anything beyond the first 1,000 rows was silently "not found".
 * Now each scan is resolved in PostgreSQL and the minimum product detail is fetched by the resolved
 * product id. These tests place the matches beyond that cap and prove they are still found.
 *
 * Skipped (not failed) without local Supabase credentials. Requires NEXT_PUBLIC_SUPABASE_URL,
 * NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY and SUPABASE_SECRET_KEY for the LOCAL stack.
 */

function loadConfig() {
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

const { url, publishableKey, secretKey } = loadConfig();
const configured =
  Boolean(url && publishableKey && secretKey) &&
  /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(url);

const OWNER_EMAIL = process.env.E2E_OWNER_EMAIL ?? 'e2e-owner@stockwise.local';
const OWNER_PASSWORD = process.env.E2E_OWNER_PASSWORD ?? 'StockWiseE2E123';
const BASE_UNIT_ID = '00000000-0000-4000-8000-000000000101';
const RUN = randomUUID().slice(0, 8);
const BARCODE_FILLERS = 1300;
const PRODUCT_FILLERS = 1050;

// Other integration files share this database and its GLOBAL identity uniqueness, so every
// GTIN-shaped fixture here is generated per run instead of being a fixed, collidable value.
function randomDigits(length: number): string {
  return Array.from({ length }, () => Math.floor(Math.random() * 10)).join('');
}

function randomEan13(): string {
  const body = `9${randomDigits(11)}`;
  for (let check = 0; check < 10; check += 1) {
    if (hasValidGs1CheckDigit(`${body}${check}`)) return `${body}${check}`;
  }
  throw new Error('unreachable: one check digit always validates');
}

function randomUpcE(): string {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    const candidate = `0${randomDigits(7)}`;
    if (isValidUpcE8(candidate)) return candidate;
  }
  throw new Error('Could not generate a valid UPC-E');
}

/** A valid EAN-13 that is also a legitimate numeric Code 128 payload. */
const GTIN = randomEan13();
/** A valid UPC-E, plus the GTIN-13 / UPC-A forms an AIM ]E0 scan or another encoding would carry. */
const UPC_E = randomUpcE();
const UPC_E_GTIN13 = (computeBarcodeCanonicalKey(UPC_E, 'UPC_E') ?? '').replace('GTIN13:', '');
const UPC_E_AS_UPC_A = UPC_E_GTIN13.slice(1);
const ABSENT_GTIN = randomEan13();

// Case-sensitive Code 128 fixtures
const UPPER = `StockWise-${RUN}`;
const LOWER = `stockwise-${RUN}`;
const ONLY_UPPER = `OnlyUpper-${RUN}`;
const LEGACY_UPPER = `LegacyCase${RUN}`;
const LEGACY_LOWER = `legacycase${RUN}`;

const PRODUCTS_CTX: BarcodeLookupContext = { kind: 'products' };

describe.skipIf(!configured)(
  'M4 Phase 3 — barcode lookup beyond the 1,000-row cap (real DB)',
  () => {
    let admin: SupabaseClient;
    let owner: SupabaseClient;
    let scannerWasEnabled = false;
    const ids = { a: '', b: '', c: '' };
    let totalBarcodes = 0;

    async function lookup(
      raw: string,
      metadata?: BarcodeScanMetadata,
      context: BarcodeLookupContext = PRODUCTS_CTX,
    ): Promise<BarcodeLookupResponse> {
      const result = await lookupBarcodeAction(toBarcodeLookupInput(raw, metadata, context));
      if (!result.ok) {
        throw new Error(`lookup failed: ${result.code} ${result.messageKey}`);
      }
      return result.data;
    }

    const camera = (value: string, format: BarcodeScanMetadata['format']): BarcodeScanMetadata => ({
      value,
      source: 'camera',
      format,
      possibleFormats: [],
      ambiguous: false,
    });

    beforeAll(async () => {
      admin = createClient(url, secretKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });

      // Reuse the E2E Owner when present, otherwise create the single Owner.
      const { data: profiles } = await admin.from('profiles').select('user_id').limit(1);
      if (!profiles || profiles.length === 0) {
        const { data: created, error } = await admin.auth.admin.createUser({
          email: OWNER_EMAIL,
          password: OWNER_PASSWORD,
          email_confirm: true,
          user_metadata: { full_name: 'E2E Owner' },
        });
        if (error || !created.user) throw new Error(`Cannot create Owner: ${error?.message}`);
        const { error: profileError } = await admin.from('profiles').insert({
          user_id: created.user.id,
          full_name: 'E2E Owner',
          role: 'owner',
          preferred_language: 'id',
        });
        if (profileError) throw new Error(`Cannot create Owner profile: ${profileError.message}`);
      }

      owner = createClient(url, publishableKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
      const { error: signInError } = await owner.auth.signInWithPassword({
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
      });
      if (signInError) throw new Error(`Cannot sign in as Owner: ${signInError.message}`);
      ownerHolder.client = owner;

      const { data: flag } = await admin
        .from('feature_flags')
        .select('enabled')
        .eq('feature_key', 'barcode_scanner')
        .single();
      scannerWasEnabled = flag?.enabled === true;
      if (!scannerWasEnabled) {
        const { error } = await owner.rpc('rpc_set_feature_enabled', {
          p_feature_key: 'barcode_scanner',
          p_enabled: true,
        });
        if (error) throw new Error(`Cannot enable barcode_scanner: ${error.message}`);
      }

      for (const key of ['a', 'b', 'c'] as const) {
        const { data, error } = await admin
          .from('products')
          .insert({
            sku: `SCALE-${RUN}-${key.toUpperCase()}`,
            name: `Skala ${key.toUpperCase()}`,
            base_unit_id: BASE_UNIT_ID,
          })
          .select('id')
          .single();
        if (error || !data) throw new Error(`Cannot create fixture product: ${error?.message}`);
        ids[key] = data.id;
      }

      // 1) A barcode catalog larger than the response cap...
      for (let start = 0; start < BARCODE_FILLERS; start += 500) {
        const batch = Array.from({ length: Math.min(500, BARCODE_FILLERS - start) }, (_, i) => ({
          product_id: ids.a,
          barcode: `SC-${RUN}-${String(start + i).padStart(5, '0')}`,
          symbology: 'CODE_128',
          is_primary: false,
        }));
        const { error } = await admin.from('product_barcodes').insert(batch);
        if (error) throw new Error(`Cannot seed filler barcodes: ${error.message}`);
      }

      // 2) ...and the matches inserted AFTER it, so they sit beyond the first 1,000 rows.
      const targets = [
        { product_id: ids.a, barcode: `TARGET-${RUN}`, symbology: 'CODE_128' },
        { product_id: ids.b, barcode: GTIN, symbology: 'EAN_13' },
        { product_id: ids.c, barcode: GTIN, symbology: 'CODE_128' },
        { product_id: ids.a, barcode: UPC_E, symbology: 'UPC_E' },
        { product_id: ids.a, barcode: `00LEGACY${RUN}` }, // no symbology: stays UNKNOWN
        // Code 128 is case-sensitive: these two are DISTINCT identities on different products
        { product_id: ids.a, barcode: UPPER, symbology: 'CODE_128' },
        { product_id: ids.b, barcode: LOWER, symbology: 'CODE_128' },
        { product_id: ids.c, barcode: ONLY_UPPER, symbology: 'CODE_128' },
        // Legacy rows that differ only by case keep their exact case and stay distinct
        { product_id: ids.c, barcode: LEGACY_UPPER },
        { product_id: ids.b, barcode: LEGACY_LOWER },
      ];
      for (const row of targets) {
        const { error } = await admin
          .from('product_barcodes')
          .insert({ ...row, is_primary: false });
        if (error) throw new Error(`Cannot seed ${row.barcode}: ${error.message}`);
      }

      const { count } = await admin
        .from('product_barcodes')
        .select('id', { count: 'exact', head: true });
      totalBarcodes = count ?? 0;
    }, 120_000);

    afterAll(async () => {
      if (!admin) return;
      await admin.from('products').delete().in('id', Object.values(ids));
      if (!scannerWasEnabled && owner) {
        await owner.rpc('rpc_set_feature_enabled', {
          p_feature_key: 'barcode_scanner',
          p_enabled: false,
        });
      }
    }, 60_000);

    describe('barcodes beyond the first 1,000 rows', () => {
      it('premise: the catalog really exceeds the 1,000-row cap and a whole-catalog fetch misses the target', async () => {
        expect(totalBarcodes).toBeGreaterThan(1000);

        // This is what the old implementation did: fetch every barcode and search locally.
        const { data: capped } = await owner
          .from('product_barcodes')
          .select('barcode')
          .order('created_at', { ascending: true });
        expect(capped).toHaveLength(1000);
        expect(capped?.some((r) => r.barcode === `TARGET-${RUN}`)).toBe(false);
        expect(capped?.some((r) => r.barcode === `00LEGACY${RUN}`)).toBe(false);
      });

      it('matched: a typed barcode beyond the first 1,000 rows is found', async () => {
        expect(await lookup(`TARGET-${RUN}`)).toMatchObject({
          status: 'matched',
          match: { productId: ids.a, barcode: `TARGET-${RUN}`, symbology: 'CODE_128' },
        });
        expect(await lookup(`TARGET-${RUN}`, camera(`TARGET-${RUN}`, 'CODE_128'))).toMatchObject({
          status: 'matched',
          match: { productId: ids.a },
        });
      });

      it('matched: a legacy UNKNOWN row beyond the cap is found and keeps its UNKNOWN identity', async () => {
        expect(await lookup(`00LEGACY${RUN}`)).toMatchObject({
          status: 'matched',
          match: { productId: ids.a, symbology: 'UNKNOWN', barcode: `00LEGACY${RUN}` },
        });
      });

      it('matched: equivalent GTIN representations of a UPC-E beyond the cap resolve by identity', async () => {
        for (const raw of [UPC_E_AS_UPC_A, UPC_E_GTIN13, `]E0${UPC_E_GTIN13}`]) {
          expect(await lookup(raw), raw).toMatchObject({
            status: 'matched',
            match: { productId: ids.a, symbology: 'UPC_E' },
          });
        }
      });

      it('ambiguous: untyped input matching different identities on different products requires selection', async () => {
        const res = await lookup(GTIN);
        expect(res.status).toBe('ambiguous');
        if (res.status === 'ambiguous') {
          expect(res.matches.map((m) => m.productId).sort()).toEqual([ids.b, ids.c].sort());
        }
      });

      it('matched: typed camera scans pick exactly one of several same-digit identities', async () => {
        expect(await lookup(GTIN, camera(GTIN, 'EAN_13'))).toMatchObject({
          status: 'matched',
          match: { productId: ids.b },
        });
        expect(await lookup(GTIN, camera(GTIN, 'CODE_128'))).toMatchObject({
          status: 'matched',
          match: { productId: ids.c },
        });
      });

      it('not_found: an absent barcode is reported as not found, never guessed', async () => {
        expect(await lookup(`NOPE-${RUN}`)).toEqual({
          status: 'not_found',
          normalized: `NOPE-${RUN}`,
        });
        expect(await lookup(ABSENT_GTIN)).toEqual({ status: 'not_found', normalized: ABSENT_GTIN });
      });

      it('rejects add-on and unsupported AIM scans without querying', async () => {
        expect(await lookup(']E3089912345678412')).toMatchObject({
          status: 'invalid',
          reason: 'unsupported_aim_identifier',
        });
      });
    });

    describe('exact, case-sensitive Code 128 identity (real database)', () => {
      it('stores `StockWise` and `stockwise` as distinct identities that coexist', async () => {
        const { data } = await admin
          .from('product_barcodes')
          .select('product_id, barcode, symbology, canonical_key')
          .in('barcode', [UPPER, LOWER])
          .order('barcode');
        expect(data).toHaveLength(2);
        expect(new Set(data?.map((r) => r.canonical_key)).size).toBe(2);
        expect(data?.map((r) => r.barcode).sort()).toEqual([LOWER, UPPER].sort());
        // The original case is preserved exactly in storage
        expect(data?.find((r) => r.barcode === UPPER)).toMatchObject({
          product_id: ids.a,
          canonical_key: `CODE_128:${UPPER}`,
        });
        expect(data?.find((r) => r.barcode === LOWER)).toMatchObject({
          product_id: ids.b,
          canonical_key: `CODE_128:${LOWER}`,
        });
      });

      it('resolves each exact scan to its own product', async () => {
        expect(await lookup(UPPER)).toMatchObject({
          status: 'matched',
          match: { productId: ids.a },
        });
        expect(await lookup(LOWER)).toMatchObject({
          status: 'matched',
          match: { productId: ids.b },
        });
        expect(await lookup(UPPER, camera(UPPER, 'CODE_128'))).toMatchObject({
          status: 'matched',
          match: { productId: ids.a, barcode: UPPER },
        });
        expect(await lookup(LOWER, camera(LOWER, 'CODE_128'))).toMatchObject({
          status: 'matched',
          match: { productId: ids.b, barcode: LOWER },
        });
      });

      it('does NOT match a scan whose case differs, and does not fall back after the exact miss', async () => {
        // `OnlyUpper` is stored once, in mixed case only
        expect(await lookup(ONLY_UPPER)).toMatchObject({
          status: 'matched',
          match: { productId: ids.c },
        });
        for (const scan of [ONLY_UPPER.toLowerCase(), ONLY_UPPER.toUpperCase()]) {
          expect(await lookup(scan)).toEqual({ status: 'not_found', normalized: scan });
          expect(await lookup(scan, camera(scan, 'CODE_128'))).toEqual({
            status: 'not_found',
            normalized: scan,
          });
        }
        expect(await lookup(`STOCKWISE-${RUN}`)).toEqual({
          status: 'not_found',
          normalized: `STOCKWISE-${RUN}`,
        });
      });

      it('the lookup function itself is exact: keys for one case never return the other', async () => {
        const { data, error } = await owner.rpc('rpc_find_product_barcodes', {
          p_canonical_keys: [`CODE_128:${UPPER}`],
          p_legacy_raw: [],
        });
        expect(error).toBeNull();
        expect((data as { barcode: string }[]).map((r) => r.barcode)).toEqual([UPPER]);
      });

      it('legacy UNKNOWN values preserve exact case and never match another case', async () => {
        const { data } = await admin
          .from('product_barcodes')
          .select('barcode, symbology, canonical_key')
          .in('barcode', [LEGACY_UPPER, LEGACY_LOWER]);
        expect(data).toHaveLength(2);
        for (const row of data ?? []) {
          expect(row.symbology).toBe('UNKNOWN');
          expect(row.canonical_key).toBe(`UNKNOWN:${row.barcode}`);
        }
        expect(await lookup(LEGACY_UPPER)).toMatchObject({
          status: 'matched',
          match: { productId: ids.c, symbology: 'UNKNOWN', barcode: LEGACY_UPPER },
        });
        expect(await lookup(LEGACY_LOWER)).toMatchObject({
          status: 'matched',
          match: { productId: ids.b, symbology: 'UNKNOWN', barcode: LEGACY_LOWER },
        });
        expect(await lookup(`LEGACYCASE${RUN}`)).toEqual({
          status: 'not_found',
          normalized: `LEGACYCASE${RUN}`,
        });
      });
    });

    describe('products beyond the first 1,000 loaded products (every workflow)', () => {
      const fillerSkuPrefix = `SCP-${RUN}-`;
      let targetId = '';
      let archivedId = '';
      let stockCountId = '';
      const TARGET_BARCODE = `PT-${RUN}`;
      const ARCHIVED_BARCODE = `PA-${RUN}`;

      beforeAll(async () => {
        // Products that sort BEFORE the target by name, so the cap hides the target.
        const fillerIds: string[] = [];
        for (let start = 0; start < PRODUCT_FILLERS; start += 500) {
          const batch = Array.from({ length: Math.min(500, PRODUCT_FILLERS - start) }, (_, i) => ({
            sku: `${fillerSkuPrefix}${String(start + i).padStart(5, '0')}`,
            name: `Aaa ${RUN} ${String(start + i).padStart(5, '0')}`,
            base_unit_id: BASE_UNIT_ID,
          }));
          const { data, error } = await admin.from('products').insert(batch).select('id');
          if (error) throw new Error(`Cannot seed filler products: ${error.message}`);
          fillerIds.push(...(data ?? []).map((p) => p.id as string));
        }

        const { data: target, error: targetError } = await admin
          .from('products')
          .insert({
            sku: `${fillerSkuPrefix}TARGET`,
            name: `Zzz Target ${RUN}`,
            base_unit_id: BASE_UNIT_ID,
          })
          .select('id')
          .single();
        if (targetError || !target) throw new Error(`Cannot seed target: ${targetError?.message}`);
        targetId = target.id;

        const { data: archived, error: archivedError } = await admin
          .from('products')
          .insert({
            sku: `${fillerSkuPrefix}ARCH`,
            name: `Zzz Archived ${RUN}`,
            base_unit_id: BASE_UNIT_ID,
            is_active: false,
            archived_at: new Date().toISOString(),
          })
          .select('id')
          .single();
        if (archivedError || !archived)
          throw new Error(`Cannot seed archived: ${archivedError?.message}`);
        archivedId = archived.id;

        const { error: barcodeError } = await admin.from('product_barcodes').insert([
          {
            product_id: targetId,
            barcode: TARGET_BARCODE,
            symbology: 'CODE_128',
            is_primary: false,
          },
          {
            product_id: archivedId,
            barcode: ARCHIVED_BARCODE,
            symbology: 'CODE_128',
            is_primary: false,
          },
        ]);
        if (barcodeError) throw new Error(`Cannot seed product barcodes: ${barcodeError.message}`);

        // A Stock Opname session with more than 1,000 rows; the target's row is created LAST.
        const { data: location } = await admin
          .from('locations')
          .select('id')
          .eq('is_default', true)
          .eq('is_active', true)
          .single();
        const {
          data: { user },
        } = await owner.auth.getUser();
        const { data: session, error: sessionError } = await admin
          .from('stock_counts')
          .insert({
            count_number: `SO-IT-${RUN}`,
            location_id: location?.id,
            status: 'counting',
            started_at: new Date().toISOString(),
            created_by: user?.id,
          })
          .select('id')
          .single();
        if (sessionError || !session)
          throw new Error(`Cannot seed session: ${sessionError?.message}`);
        stockCountId = session.id;

        const itemRow = (productId: string) => ({
          stock_count_id: stockCountId,
          product_id: productId,
          batch_id: null,
          system_quantity_snapshot: 0,
          balance_version_snapshot: 0,
        });
        for (let start = 0; start < fillerIds.length; start += 500) {
          const { error } = await admin
            .from('stock_count_items')
            .insert(fillerIds.slice(start, start + 500).map(itemRow));
          if (error) throw new Error(`Cannot seed session items: ${error.message}`);
        }
        const { error: lastItemError } = await admin
          .from('stock_count_items')
          .insert(itemRow(targetId));
        if (lastItemError) throw new Error(`Cannot seed target item: ${lastItemError.message}`);
      }, 240_000);

      afterAll(async () => {
        if (!admin) return;
        if (stockCountId) {
          await admin.from('stock_count_items').delete().eq('stock_count_id', stockCountId);
          await admin.from('stock_counts').delete().eq('id', stockCountId);
        }
        await admin.from('products').delete().like('sku', `${fillerSkuPrefix}%`);
      }, 120_000);

      it('premise: a locally loaded product list and a session item list are both capped at 1,000 and miss the target', async () => {
        const { data: loadedProducts } = await owner.from('products').select('id').order('name');
        expect(loadedProducts).toHaveLength(1000);
        expect(loadedProducts?.some((p) => p.id === targetId)).toBe(false);

        const { data: loadedItems } = await owner
          .from('stock_count_items')
          .select('id, product_id')
          .eq('stock_count_id', stockCountId)
          .order('created_at', { ascending: true });
        expect(loadedItems).toHaveLength(1000);
        expect(loadedItems?.some((i) => i.product_id === targetId)).toBe(false);

        const { count } = await admin
          .from('stock_count_items')
          .select('id', { count: 'exact', head: true })
          .eq('stock_count_id', stockCountId);
        expect(count).toBeGreaterThan(1000);
      });

      it('Products: returns the list row for the resolved product by id', async () => {
        const res = await lookup(TARGET_BARCODE, undefined, { kind: 'products' });
        expect(res).toMatchObject({ status: 'matched', match: { productId: targetId } });
        if (res.status === 'matched') {
          expect(res.details).toMatchObject({
            kind: 'products',
            product: {
              id: targetId,
              sku: `${fillerSkuPrefix}TARGET`,
              name: `Zzz Target ${RUN}`,
              isActive: true,
              quantityOnHand: 0,
              baseUnitSymbol: expect.any(String),
            },
          });
        }
      });

      it.each(['stock_in', 'stock_out', 'adjustment'] as const)(
        '%s: returns the full transaction product (units, balance) for the resolved id',
        async (mode) => {
          const res = await lookup(TARGET_BARCODE, undefined, { kind: 'transaction', mode });
          expect(res).toMatchObject({ status: 'matched', match: { productId: targetId } });
          if (res.status === 'matched' && res.details?.kind === 'transaction') {
            const product = res.details.product;
            expect(res.details.unavailable).toBeUndefined();
            expect(product).toMatchObject({
              id: targetId,
              sku: `${fillerSkuPrefix}TARGET`,
              isActive: true,
              tracksExpiry: false,
              quantityOnHand: '0',
              barcodes: [TARGET_BARCODE],
              batches: [],
            });
            expect(product?.units[0]).toMatchObject({ isBase: true, conversionFactor: '1' });
            expect(product?.baseUnitId).toBe(BASE_UNIT_ID);
          } else {
            throw new Error('expected transaction details');
          }
        },
      );

      it('archived products keep their restrictions: unusable for Stock In, and for Stock Out / Adjustment without stock', async () => {
        for (const mode of ['stock_in', 'stock_out', 'adjustment'] as const) {
          const res = await lookup(ARCHIVED_BARCODE, undefined, { kind: 'transaction', mode });
          expect(res).toMatchObject({ status: 'matched', match: { productId: archivedId } });
          if (res.status === 'matched') {
            expect(res.details).toEqual({
              kind: 'transaction',
              product: null,
              unavailable: 'archived',
            });
          }
        }
        // ...but the Products list still shows it (archived products are listed there)
        const listRes = await lookup(ARCHIVED_BARCODE, undefined, { kind: 'products' });
        if (listRes.status === 'matched' && listRes.details?.kind === 'products') {
          expect(listRes.details.product).toMatchObject({ id: archivedId, isActive: false });
        } else {
          throw new Error('expected products details');
        }
      });

      it('Stock Opname: returns the resolved product rows of THIS session although the page-loaded items miss them', async () => {
        const res = await lookup(TARGET_BARCODE, undefined, { kind: 'stock_count', stockCountId });
        expect(res).toMatchObject({ status: 'matched', match: { productId: targetId } });
        if (res.status === 'matched' && res.details?.kind === 'stock_count') {
          expect(res.details.items).toHaveLength(1);
          expect(res.details.items[0]).toMatchObject({
            productId: targetId,
            productName: `Zzz Target ${RUN}`,
            productSku: `${fillerSkuPrefix}TARGET`,
            batchNumber: null,
            systemQuantitySnapshot: 0,
            countedQuantity: null,
            isStale: false,
          });
          expect(res.details.items[0]?.unitSymbol).toEqual(expect.any(String));
        } else {
          throw new Error('expected stock_count details');
        }
      });

      it('Stock Opname: a product that is not in this session yields no rows (reported as not in the session)', async () => {
        const res = await lookup(`TARGET-${RUN}`, undefined, { kind: 'stock_count', stockCountId });
        expect(res).toMatchObject({ status: 'matched', match: { productId: ids.a } });
        if (res.status === 'matched') {
          expect(res.details).toEqual({ kind: 'stock_count', items: [] });
        }
      });

      it('ambiguous and not_found outcomes carry no product detail', async () => {
        const ambiguous = await lookup(GTIN, undefined, { kind: 'transaction', mode: 'stock_in' });
        expect(ambiguous.status).toBe('ambiguous');
        expect('details' in ambiguous).toBe(false);
        const missing = await lookup(`NOPE2-${RUN}`, undefined, {
          kind: 'stock_count',
          stockCountId,
        });
        expect(missing).toEqual({ status: 'not_found', normalized: `NOPE2-${RUN}` });
      });
    });

    describe('security and gating', () => {
      it('anonymous clients cannot call the lookup function', async () => {
        const anon = createClient(url, publishableKey, {
          auth: { autoRefreshToken: false, persistSession: false },
        });
        const { error } = await anon.rpc('rpc_find_product_barcodes', {
          p_canonical_keys: [`CODE_128:TARGET-${RUN}`],
          p_legacy_raw: [],
        });
        expect(error).not.toBeNull();
      });

      it('lookups fail with FEATURE_DISABLED while barcode_scanner is off', async () => {
        const { error: offError } = await owner.rpc('rpc_set_feature_enabled', {
          p_feature_key: 'barcode_scanner',
          p_enabled: false,
        });
        expect(offError).toBeNull();
        try {
          const result = await lookupBarcodeAction(
            toBarcodeLookupInput(`TARGET-${RUN}`, undefined, PRODUCTS_CTX),
          );
          expect(result.ok).toBe(false);
          if (!result.ok) expect(result.code).toBe('FEATURE_DISABLED');
        } finally {
          await owner.rpc('rpc_set_feature_enabled', {
            p_feature_key: 'barcode_scanner',
            p_enabled: true,
          });
        }
      });

      it('latency: a lookup over a catalog this size stays fast (index use is verified with EXPLAIN in the report)', async () => {
        // EXPLAIN is not reachable through PostgREST, so this only guards against a gross regression;
        // the planner's use of uq_product_barcodes_canonical_key / idx_product_barcodes_barcode was
        // verified separately with EXPLAIN on 50,000 rows.
        const started = Date.now();
        for (let i = 0; i < 10; i += 1) {
          await lookup(`TARGET-${RUN}`);
        }
        expect((Date.now() - started) / 10).toBeLessThan(500);
      });
    });
  },
);
