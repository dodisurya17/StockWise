// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseEnvFileContent } from '../../scripts/lib/bootstrap-admin.mjs';
import {
  type ProductBarcodeRecord,
  type StoredBarcodeSymbology,
  type SupportedBarcodeFormat,
  computeBarcodeCanonicalKey,
  resolveProductByBarcode,
} from '@/lib/barcode/barcode-utils';

/**
 * Database-backed barcode identity tests.
 *
 * Writes go through the REAL PostgreSQL trigger and constraints on the LOCAL Supabase stack, are read
 * back, and are then fed to the production lookup code. They also prove that the TypeScript identity
 * keys mirror the SQL ones for every symbology.
 *
 * Skipped (not failed) when no local Supabase credentials are configured, e.g. in CI without a
 * database. Provide NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY (see `.env.example`).
 */

function loadConfig() {
  const envPath = resolve(process.cwd(), '.env.local');
  const fileEnv = existsSync(envPath) ? parseEnvFileContent(readFileSync(envPath, 'utf8')) : {};
  return {
    url: process.env.NEXT_PUBLIC_SUPABASE_URL ?? fileEnv.NEXT_PUBLIC_SUPABASE_URL ?? '',
    secretKey: process.env.SUPABASE_SECRET_KEY ?? fileEnv.SUPABASE_SECRET_KEY ?? '',
  };
}

const { url, secretKey } = loadConfig();
const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(url);
const configured = Boolean(url && secretKey && isLocal);

const BASE_UNIT_ID = '00000000-0000-4000-8000-000000000101';
const RUN = randomUUID().slice(0, 8);

type Row = {
  product_id: string;
  barcode: string;
  symbology: string;
  canonical_key: string;
};

describe.skipIf(!configured)('M4 Phase 3 — barcode identity against the real database', () => {
  let admin: SupabaseClient;
  const productIds: Record<'a' | 'b' | 'c' | 'd', string> = { a: '', b: '', c: '', d: '' };

  async function insertBarcode(
    productId: string,
    barcode: string,
    symbology?: SupportedBarcodeFormat,
  ) {
    return admin
      .from('product_barcodes')
      .insert({
        product_id: productId,
        barcode,
        ...(symbology ? { symbology } : {}),
        is_primary: false,
      })
      .select('id, barcode, symbology, canonical_key')
      .single();
  }

  async function loadCatalog() {
    const { data: products, error } = await admin
      .from('products')
      .select('id, sku')
      .in('id', Object.values(productIds));
    expect(error).toBeNull();
    const { data: rows, error: rowsError } = await admin
      .from('product_barcodes')
      .select('product_id, barcode, symbology, canonical_key')
      .in('product_id', Object.values(productIds));
    expect(rowsError).toBeNull();

    return (products ?? []).map((p) => {
      const entries: ProductBarcodeRecord[] = ((rows ?? []) as Row[])
        .filter((r) => r.product_id === p.id)
        .map((r) => ({
          barcode: r.barcode,
          symbology: r.symbology as StoredBarcodeSymbology,
          canonicalKey: r.canonical_key,
        }));
      return {
        id: p.id,
        sku: p.sku,
        barcodes: entries.map((e) => e.barcode),
        barcodeEntries: entries,
      };
    });
  }

  beforeAll(async () => {
    admin = createClient(url, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    for (const key of ['a', 'b', 'c', 'd'] as const) {
      const { data, error } = await admin
        .from('products')
        .insert({
          sku: `IT-BC-${RUN}-${key.toUpperCase()}`,
          name: `Integration barcode ${key}`,
          base_unit_id: BASE_UNIT_ID,
        })
        .select('id')
        .single();
      if (error || !data) {
        throw new Error(`Cannot create fixture product: ${error?.message ?? 'unknown'}`);
      }
      productIds[key] = data.id;
    }
  });

  afterAll(async () => {
    if (!admin) return;
    // Barcode rows are removed by ON DELETE CASCADE.
    await admin.from('products').delete().in('id', Object.values(productIds));
  });

  it('TypeScript identity keys mirror the PostgreSQL trigger for every symbology', async () => {
    const vectors: Array<[string, SupportedBarcodeFormat]> = [
      ['4006381333931', 'EAN_13'],
      ['036000291452', 'UPC_A'],
      ['01234565', 'UPC_E'],
      ['04252614', 'UPC_E'],
      ['01234531', 'UPC_E'],
      ['01234543', 'UPC_E'],
      ['01234505', 'UPC_E'],
      ['96385074', 'EAN_8'],
      ['01234565', 'EAN_8'],
      ['ABC-123', 'CODE_128'],
      ['00123456', 'CODE_128'],
    ];
    for (const [barcode, symbology] of vectors) {
      const { data, error } = await insertBarcode(productIds.a, barcode, symbology);
      expect(error, `${symbology} ${barcode}`).toBeNull();
      expect(data?.symbology).toBe(symbology);
      expect(data?.barcode).toBe(barcode);
      expect(data?.canonical_key, `${symbology} ${barcode}`).toBe(
        computeBarcodeCanonicalKey(barcode, symbology),
      );
    }
  });

  it('rejects duplicate and GTIN-equivalent identities with 23505 and leaves no partial row', async () => {
    // Product A already holds EAN_8 01234565 and UPC_E 01234565 (-> GTIN13:0012345000065)
    for (const [barcode, symbology] of [
      ['01234565', 'EAN_8'],
      ['01234565', 'UPC_E'],
      ['012345000065', 'UPC_A'],
      ['0012345000065', 'EAN_13'],
    ] as const) {
      const { error } = await insertBarcode(productIds.b, barcode, symbology);
      expect(error?.code, `${symbology} ${barcode}`).toBe('23505');
    }
    const { data } = await admin
      .from('product_barcodes')
      .select('id')
      .eq('product_id', productIds.b);
    expect(data).toHaveLength(0);
  });

  it('classifies invalid input with distinct database errors', async () => {
    const invalid: Array<[string, SupportedBarcodeFormat, string]> = [
      ['12345', 'EAN_13', 'EAN-13 code (13 digits required)'],
      ['4006381333932', 'EAN_13', 'invalid EAN-13 check digit'],
      ['04252619', 'UPC_E', 'invalid UPC-E check digit'],
      ['01204530', 'UPC_E', 'not a valid UPC-E code'],
    ];
    for (const [barcode, symbology, fragment] of invalid) {
      const { error } = await insertBarcode(productIds.b, barcode, symbology);
      expect(error?.code, `${symbology} ${barcode}`).toBe('23514');
      expect(error?.message).toContain(fragment);
    }
  });

  it('finds a numeric Code 128 that is also a valid GTIN through persisted rows', async () => {
    const { error } = await insertBarcode(productIds.c, '5012345678900', 'CODE_128');
    expect(error).toBeNull();

    const catalog = await loadCatalog();
    const expected = catalog.find((p) => p.id === productIds.c);

    // Untyped HID scan, no metadata
    expect(resolveProductByBarcode(catalog, '5012345678900')).toMatchObject({
      status: 'matched',
      matchedSymbology: 'CODE_128',
      product: { id: expected?.id },
    });
    // HID burst carrying only the parser's GTIN guess
    expect(
      resolveProductByBarcode(catalog, '5012345678900', {
        value: '5012345678900',
        source: 'hid',
        format: 'EAN_13',
        possibleFormats: ['EAN_13'],
        ambiguous: false,
      }),
    ).toMatchObject({ status: 'matched', product: { id: expected?.id } });
    // Camera reporting Code 128 matches; camera reporting EAN-13 does not
    expect(
      resolveProductByBarcode(catalog, '5012345678900', {
        value: '5012345678900',
        source: 'camera',
        format: 'CODE_128',
        possibleFormats: ['CODE_128'],
        ambiguous: false,
      }),
    ).toMatchObject({ status: 'matched', product: { id: expected?.id } });
    expect(
      resolveProductByBarcode(catalog, '5012345678900', {
        value: '5012345678900',
        source: 'camera',
        format: 'EAN_13',
        possibleFormats: ['EAN_13'],
        ambiguous: false,
      }),
    ).toEqual({ status: 'not_found', normalized: '5012345678900' });
  });

  it('resolves equivalent GTIN representations of a persisted UPC-E to the same product', async () => {
    const catalog = await loadCatalog();
    for (const raw of ['012345000065', '0012345000065', ']E00012345000065']) {
      const res = resolveProductByBarcode(catalog, raw);
      expect(res, raw).toMatchObject({ status: 'matched', product: { id: productIds.a } });
    }
  });

  it('preserves legacy UNKNOWN rows (no symbology supplied) and never infers one', async () => {
    // Inserted exactly like a pre-migration client: no symbology column.
    const legacy = await insertBarcode(productIds.d, '00899588853');
    expect(legacy.error).toBeNull();
    expect(legacy.data).toMatchObject({
      barcode: '00899588853',
      symbology: 'UNKNOWN',
      canonical_key: 'UNKNOWN:00899588853',
    });
    // Product A holds 4006381333931 as a typed EAN_13, so an untyped (UNKNOWN) row with the same
    // payload on product D must be refused instead of silently coexisting.
    const validLooking = await insertBarcode(productIds.d, '4006381333931');
    expect(validLooking.error?.code).toBe('23505');
    expect(validLooking.error?.message).toContain('barcode identity conflicts');

    const catalog = await loadCatalog();
    expect(resolveProductByBarcode(catalog, '00899588853')).toMatchObject({
      status: 'matched',
      matchedSymbology: 'UNKNOWN',
      product: { id: productIds.d },
    });
    // Leading zeros are significant
    expect(resolveProductByBarcode(catalog, '899588853')).toMatchObject({ status: 'not_found' });
  });

  it("refuses a typed identity that would shadow another product's legacy UNKNOWN row", async () => {
    const { error } = await insertBarcode(productIds.b, '00899588853', 'CODE_128');
    expect(error?.code).toBe('23505');
    expect(error?.message).toContain('legacy untyped barcode of another product');
  });

  it('classifies a legacy row explicitly and re-keys it without touching the payload', async () => {
    const { data: row } = await admin
      .from('product_barcodes')
      .select('id')
      .eq('product_id', productIds.d)
      .eq('barcode', '00899588853')
      .single();
    expect(row?.id).toBeTruthy();

    const { error } = await admin
      .from('product_barcodes')
      .update({ symbology: 'CODE_128' })
      .eq('id', row?.id ?? '');
    expect(error).toBeNull();

    const { data: after } = await admin
      .from('product_barcodes')
      .select('barcode, symbology, canonical_key')
      .eq('id', row?.id ?? '')
      .single();
    expect(after).toEqual({
      barcode: '00899588853',
      symbology: 'CODE_128',
      canonical_key: 'CODE_128:00899588853',
    });

    const bad = await admin
      .from('product_barcodes')
      .update({ symbology: 'EAN_13' })
      .eq('id', row?.id ?? '');
    expect(bad.error?.code).toBe('23514');
  });
});
