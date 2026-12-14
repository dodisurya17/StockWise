import {
  type BarcodeLookupRow,
  type SupportedBarcodeFormat,
  computeBarcodeCanonicalKey,
} from '@/lib/barcode/barcode-utils';
import type { BarcodeLookupContext, BarcodeMatchedDetails } from '@/lib/barcode/lookup-details';

/**
 * In-memory stand-in for `public.rpc_find_product_barcodes`, used to exercise the REAL
 * `lookupBarcodeAction` (planning, RPC arguments, response building) without a database.
 * It reproduces the SQL semantics exactly:
 *   canonical_key = ANY(keys) OR (symbology = 'UNKNOWN' AND barcode = ANY(legacy_raw))
 * Matching is exact and case-sensitive (like the function). Results keep insertion order and are
 * capped at 100 rows.
 */
export interface FakeRpcCall {
  name: string;
  args: { p_canonical_keys: string[]; p_legacy_raw: string[] };
}

export const fakeBarcodeDb = {
  rows: [] as BarcodeLookupRow[],
  calls: [] as FakeRpcCall[],
  /** When set, every RPC call fails with this PostgreSQL-style error. */
  error: null as { code: string; message: string } | null,
  reset(rows: BarcodeLookupRow[] = []) {
    this.rows = rows;
    this.calls = [];
    this.error = null;
  },
};

export const fakeBarcodeSupabase = {
  rpc: async (name: string, args: FakeRpcCall['args']) => {
    fakeBarcodeDb.calls.push({ name, args });
    if (fakeBarcodeDb.error) {
      return { data: null, error: fakeBarcodeDb.error };
    }
    const keys = new Set(args.p_canonical_keys ?? []);
    const legacy = new Set(args.p_legacy_raw ?? []);
    const data = fakeBarcodeDb.rows
      .filter(
        (row) =>
          keys.has(row.canonical_key) || (row.symbology === 'UNKNOWN' && legacy.has(row.barcode)),
      )
      .slice(0, 100);
    return { data, error: null };
  },
};

/**
 * Seam for `loadBarcodeMatchedDetails` (the server-side, by-id product detail lookup). Workflow
 * tests install a handler that answers from fixtures that are deliberately NOT part of the props
 * the component was rendered with.
 */
export interface DetailsCall {
  context: BarcodeLookupContext;
  productId: string;
  matchedBarcode: string;
}

export const fakeBarcodeDetails = {
  calls: [] as DetailsCall[],
  handler: ((context) =>
    context.kind === 'products'
      ? { kind: 'products', product: null }
      : context.kind === 'transaction'
        ? { kind: 'transaction', product: null, unavailable: 'missing' }
        : { kind: 'stock_count', items: [] }) as (
    context: BarcodeLookupContext,
    productId: string,
    matchedBarcode: string,
  ) => BarcodeMatchedDetails,
  reset() {
    this.calls = [];
    this.handler = ((context) =>
      context.kind === 'products'
        ? { kind: 'products', product: null }
        : context.kind === 'transaction'
          ? { kind: 'transaction', product: null, unavailable: 'missing' }
          : { kind: 'stock_count', items: [] }) as typeof this.handler;
  },
};

/** A pre-migration / untyped row: symbology UNKNOWN, identity = raw payload. */
export function legacyRow(
  productId: string,
  sku: string,
  name: string,
  barcode: string,
): BarcodeLookupRow {
  return {
    product_id: productId,
    sku,
    name,
    barcode,
    symbology: 'UNKNOWN',
    canonical_key: `UNKNOWN:${barcode}`,
  };
}

/** A typed row, keyed exactly like the PostgreSQL trigger would key it. */
export function typedRow(
  productId: string,
  sku: string,
  name: string,
  barcode: string,
  symbology: SupportedBarcodeFormat,
): BarcodeLookupRow {
  const key = computeBarcodeCanonicalKey(barcode, symbology);
  if (!key) {
    throw new Error(`Invalid fixture: ${barcode} is not a valid ${symbology}`);
  }
  return {
    product_id: productId,
    sku,
    name,
    barcode,
    symbology,
    canonical_key: key,
  };
}
