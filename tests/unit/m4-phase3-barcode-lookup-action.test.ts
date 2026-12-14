import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

vi.mock('@/lib/security/owner', async () => {
  const { fakeBarcodeSupabase } = await import('./helpers/fake-barcode-rpc');
  class AuthenticationRequiredError extends Error {}
  class OwnerAuthorizationError extends Error {}
  return {
    requireAuthenticatedOwner: async () => ({ supabase: fakeBarcodeSupabase }),
    AuthenticationRequiredError,
    OwnerAuthorizationError,
  };
});

vi.mock('@/lib/queries/barcode-product-details', async () => {
  const { fakeBarcodeDetails } = await import('./helpers/fake-barcode-rpc');
  return {
    loadBarcodeMatchedDetails: async (
      _supabase: unknown,
      context: Parameters<typeof fakeBarcodeDetails.handler>[0],
      productId: string,
      matchedBarcode: string,
    ) => {
      fakeBarcodeDetails.calls.push({ context, productId, matchedBarcode });
      return fakeBarcodeDetails.handler(context, productId, matchedBarcode);
    },
  };
});

import { lookupBarcodeAction } from '@/lib/actions/barcode-lookup';
import { type BarcodeLookupResponse, toBarcodeLookupInput } from '@/lib/barcode/barcode-utils';
import type { BarcodeLookupContext } from '@/lib/barcode/lookup-details';
import { fakeBarcodeDb, fakeBarcodeDetails, legacyRow, typedRow } from './helpers/fake-barcode-rpc';

// 4006381333931 is a valid EAN-13 AND a legitimate numeric Code 128 payload.
const GTIN = '4006381333931';
const PRODUCTS: BarcodeLookupContext = { kind: 'products' };

async function lookup(
  raw: string,
  meta?: Parameters<typeof toBarcodeLookupInput>[1],
  context: BarcodeLookupContext = PRODUCTS,
): Promise<BarcodeLookupResponse> {
  const result = await lookupBarcodeAction(toBarcodeLookupInput(raw, meta, context));
  if (!result.ok) {
    throw new Error(`lookup failed: ${result.messageKey}`);
  }
  return result.data;
}

const camera = (value: string, format: 'EAN_13' | 'CODE_128' | 'EAN_8' | 'UPC_E' | 'UPC_A') => ({
  value,
  source: 'camera' as const,
  format,
  possibleFormats: [format],
  ambiguous: false,
});

describe('M4 Phase 3 — server-side barcode lookup (lookupBarcodeAction)', () => {
  beforeEach(() => {
    fakeBarcodeDb.reset();
    fakeBarcodeDetails.reset();
  });

  describe('never retrieves the barcode catalog', () => {
    it('sends only the scan-derived identity keys, whatever the catalog size', async () => {
      fakeBarcodeDb.reset(
        Array.from({ length: 1500 }, (_, i) =>
          typedRow(
            `p-${i}`,
            `SKU-${i}`,
            `P${i}`,
            `SCALE-${String(i).padStart(4, '0')}`,
            'CODE_128',
          ),
        ),
      );
      await lookup('SCALE-0042');

      expect(fakeBarcodeDb.calls).toHaveLength(1);
      const args = fakeBarcodeDb.calls[0]?.args;
      expect(args?.p_canonical_keys).toEqual(['CODE_128:SCALE-0042']);
      expect(args?.p_legacy_raw).toEqual(['SCALE-0042']);
    });

    it('finds a barcode that sits beyond the first 1,000 rows of a 1,500-row catalog', async () => {
      const rows = Array.from({ length: 1500 }, (_, i) =>
        typedRow(
          `p-${i}`,
          `SKU-${i}`,
          `Produk ${i}`,
          `SCALE-${String(i).padStart(4, '0')}`,
          'CODE_128',
        ),
      );
      fakeBarcodeDb.reset(rows);

      // Premise of the regression: a response capped at 1,000 rows does NOT contain the target.
      const target = rows[1200];
      expect(rows.slice(0, 1000).some((r) => r.barcode === target?.barcode)).toBe(false);

      const res = await lookup(target?.barcode ?? '');
      expect(res).toMatchObject({
        status: 'matched',
        match: { productId: 'p-1200', sku: 'SKU-1200', symbology: 'CODE_128' },
      });
      expect(await lookup('SCALE-9999')).toEqual({ status: 'not_found', normalized: 'SCALE-9999' });
    });
  });

  describe('product detail is fetched by the RESOLVED id, only for a unique match', () => {
    it('loads detail once, by product id, with the scanning workflow as context', async () => {
      fakeBarcodeDb.reset([typedRow('p-77', 'SKU-77', 'Produk 77', GTIN, 'CODE_128')]);
      fakeBarcodeDetails.handler = (context) =>
        context.kind === 'transaction'
          ? { kind: 'transaction', product: null, unavailable: 'archived' }
          : { kind: 'products', product: null };

      const contexts: BarcodeLookupContext[] = [
        { kind: 'products' },
        { kind: 'transaction', mode: 'stock_in' },
        { kind: 'transaction', mode: 'stock_out' },
        { kind: 'transaction', mode: 'adjustment' },
        { kind: 'stock_count', stockCountId: '00000000-0000-4000-8000-0000000000aa' },
      ];
      for (const context of contexts) {
        fakeBarcodeDetails.calls = [];
        const res = await lookup(GTIN, undefined, context);
        expect(res.status).toBe('matched');
        expect(fakeBarcodeDetails.calls).toEqual([
          { context, productId: 'p-77', matchedBarcode: GTIN },
        ]);
      }
    });

    it('returns exactly what the server loaded, nothing more', async () => {
      fakeBarcodeDb.reset([typedRow('p1', 'S1', 'P1', GTIN, 'CODE_128')]);
      fakeBarcodeDetails.handler = () => ({ kind: 'stock_count', items: [] });
      const res = await lookup(GTIN, undefined, {
        kind: 'stock_count',
        stockCountId: '00000000-0000-4000-8000-0000000000aa',
      });
      expect(res).toMatchObject({ status: 'matched', details: { kind: 'stock_count', items: [] } });
      expect(Object.keys(res).sort()).toEqual(['details', 'match', 'normalized', 'status']);
    });

    it('loads NO detail for ambiguous, duplicate, not_found or invalid outcomes', async () => {
      // ambiguous: same digits, different identities, different products
      fakeBarcodeDb.reset([
        typedRow('ean', 'S1', 'EAN', GTIN, 'EAN_13'),
        typedRow('c128', 'S2', 'C128', GTIN, 'CODE_128'),
      ]);
      expect((await lookup(GTIN)).status).toBe('ambiguous');

      // duplicate: typed + legacy alias on different products
      fakeBarcodeDb.reset([
        typedRow('typed', 'S1', 'Typed', GTIN, 'EAN_13'),
        legacyRow('legacy', 'S2', 'Legacy', GTIN),
      ]);
      expect((await lookup(GTIN, camera(GTIN, 'EAN_13'))).status).toBe('duplicate');

      // not found / invalid
      fakeBarcodeDb.reset([]);
      expect((await lookup('NOPE-1')).status).toBe('not_found');
      expect((await lookup(']E3089912345678412')).status).toBe('invalid');

      expect(fakeBarcodeDetails.calls).toHaveLength(0);
    });

    it('a failure while loading detail is reported, never returned as a half result', async () => {
      fakeBarcodeDb.reset([typedRow('p1', 'S1', 'P1', GTIN, 'CODE_128')]);
      fakeBarcodeDetails.handler = () => {
        throw new Error('boom: secret internal detail');
      };
      const res = await lookupBarcodeAction(toBarcodeLookupInput(GTIN, undefined, PRODUCTS));
      expect(res.ok).toBe(false);
      expect(JSON.stringify(res)).not.toContain('secret internal detail');
    });
  });

  describe('outcomes with several candidate identities', () => {
    it('matched: numeric Code 128 that also passes a GTIN check digit is found by an untyped scan', async () => {
      fakeBarcodeDb.reset([typedRow('p1', 'S1', 'Code128 produk', GTIN, 'CODE_128')]);
      expect(await lookup(GTIN)).toMatchObject({
        status: 'matched',
        match: { productId: 'p1', symbology: 'CODE_128' },
      });
      // HID burst that carried only the parser's EAN-13 guess (untyped)
      expect(
        await lookup(GTIN, {
          value: GTIN,
          source: 'hid',
          format: 'EAN_13',
          possibleFormats: ['EAN_13'],
          ambiguous: false,
        }),
      ).toMatchObject({ status: 'matched', match: { productId: 'p1' } });
    });

    it('typed camera scans resolve exactly one identity', async () => {
      fakeBarcodeDb.reset([
        typedRow('ean', 'S1', 'EAN produk', GTIN, 'EAN_13'),
        typedRow('c128', 'S2', 'Code128 produk', GTIN, 'CODE_128'),
      ]);
      expect(await lookup(GTIN, camera(GTIN, 'EAN_13'))).toMatchObject({
        status: 'matched',
        match: { productId: 'ean' },
      });
      expect(await lookup(GTIN, camera(GTIN, 'CODE_128'))).toMatchObject({
        status: 'matched',
        match: { productId: 'c128' },
      });
    });

    it('ambiguous: untyped input matching different identities on different products', async () => {
      fakeBarcodeDb.reset([
        typedRow('ean', 'S1', 'EAN produk', GTIN, 'EAN_13'),
        typedRow('c128', 'S2', 'Code128 produk', GTIN, 'CODE_128'),
      ]);
      const res = await lookup(GTIN);
      expect(res.status).toBe('ambiguous');
      if (res.status === 'ambiguous') {
        expect(res.matches.map((m) => m.productId)).toEqual(['ean', 'c128']);
      }
    });

    it('ambiguous: EAN-8 and UPC-E with identical digits on different products', async () => {
      fakeBarcodeDb.reset([
        typedRow('e8', 'S1', 'EAN-8', '01234565', 'EAN_8'),
        typedRow('ue', 'S2', 'UPC-E', '01234565', 'UPC_E'),
      ]);
      expect(await lookup('01234565')).toMatchObject({
        status: 'ambiguous',
        possibleFormats: ['EAN_8', 'UPC_E'],
      });
      expect(await lookup('01234565', camera('01234565', 'EAN_8'))).toMatchObject({
        status: 'matched',
        match: { productId: 'e8' },
      });
    });

    it('duplicate: a typed scan matching a legacy UNKNOWN row of another product is never auto-selected', async () => {
      fakeBarcodeDb.reset([
        typedRow('typed', 'S1', 'Typed', GTIN, 'EAN_13'),
        legacyRow('legacy', 'S2', 'Legacy', GTIN),
      ]);
      const res = await lookup(GTIN, camera(GTIN, 'EAN_13'));
      expect(res.status).toBe('duplicate');
      if (res.status === 'duplicate') {
        expect(res.matches.map((m) => m.productId)).toEqual(['typed', 'legacy']);
      }
    });

    it('not_found: nothing matches, and unrelated rows are never invented as matches', async () => {
      fakeBarcodeDb.reset([typedRow('p1', 'S1', 'P1', '96385074', 'EAN_8')]);
      expect(await lookup('01234565')).toEqual({ status: 'not_found', normalized: '01234565' });
    });
  });

  describe('legacy UNKNOWN rows', () => {
    it('match by exact raw payload without being assigned a symbology; leading zeros are significant', async () => {
      fakeBarcodeDb.reset([legacyRow('legacy', 'S1', 'Legacy', '00123456')]);
      expect(await lookup('00123456')).toMatchObject({
        status: 'matched',
        match: { productId: 'legacy', symbology: 'UNKNOWN', barcode: '00123456' },
      });
      expect(await lookup('123456')).toEqual({ status: 'not_found', normalized: '123456' });
    });

    it('match 12/13-digit zero-padding aliases', async () => {
      fakeBarcodeDb.reset([legacyRow('legacy', 'S1', 'Legacy', '012345000065')]);
      expect(await lookup('0012345000065', camera('0012345000065', 'EAN_13'))).toMatchObject({
        status: 'matched',
        match: { productId: 'legacy' },
      });
    });
  });

  describe('exact, CASE-SENSITIVE matching (Code 128 distinguishes upper and lower case)', () => {
    const UPPER = 'StockWise01';
    const LOWER = 'stockwise01';

    it('1. a stored Code 128 matches exactly the same case', async () => {
      fakeBarcodeDb.reset([typedRow('p-upper', 'S1', 'Upper', UPPER, 'CODE_128')]);
      expect(await lookup(UPPER)).toMatchObject({
        status: 'matched',
        match: { productId: 'p-upper', barcode: UPPER, symbology: 'CODE_128' },
      });
      expect(await lookup(UPPER, camera(UPPER, 'CODE_128'))).toMatchObject({
        status: 'matched',
        match: { productId: 'p-upper' },
      });
    });

    it('2. a scan in different case does NOT match, and nothing is retried', async () => {
      fakeBarcodeDb.reset([typedRow('p-upper', 'S1', 'Upper', UPPER, 'CODE_128')]);
      for (const scan of [LOWER, 'STOCKWISE01', 'stockWise01']) {
        fakeBarcodeDb.calls = [];
        expect(await lookup(scan)).toEqual({ status: 'not_found', normalized: scan });
        expect(await lookup(scan, camera(scan, 'CODE_128'))).toEqual({
          status: 'not_found',
          normalized: scan,
        });
        // 6. one exact query per scan: no case-folding retry after the exact miss
        expect(fakeBarcodeDb.calls).toHaveLength(2);
        for (const call of fakeBarcodeDb.calls) {
          expect(Object.keys(call.args).sort()).toEqual(['p_canonical_keys', 'p_legacy_raw']);
          expect(call.args.p_canonical_keys).toContain(`CODE_128:${scan}`);
        }
      }
      expect(fakeBarcodeDetails.calls).toHaveLength(0);
    });

    it('3-4. both cases coexist as distinct identities and each scan resolves its own product', async () => {
      fakeBarcodeDb.reset([
        typedRow('p-upper', 'S1', 'Upper', UPPER, 'CODE_128'),
        typedRow('p-lower', 'S2', 'Lower', LOWER, 'CODE_128'),
      ]);
      expect(await lookup(UPPER)).toMatchObject({
        status: 'matched',
        match: { productId: 'p-upper' },
      });
      expect(await lookup(LOWER)).toMatchObject({
        status: 'matched',
        match: { productId: 'p-lower' },
      });
      expect(await lookup(LOWER, camera(LOWER, 'CODE_128'))).toMatchObject({
        status: 'matched',
        match: { productId: 'p-lower', barcode: LOWER },
      });
      expect(await lookup('STOCKWISE01')).toEqual({
        status: 'not_found',
        normalized: 'STOCKWISE01',
      });
    });

    it('5. legacy UNKNOWN rows keep their exact case and never match another case', async () => {
      fakeBarcodeDb.reset([
        legacyRow('legacy-upper', 'S1', 'Legacy upper', UPPER),
        legacyRow('legacy-lower', 'S2', 'Legacy lower', LOWER),
      ]);
      expect(await lookup(UPPER)).toMatchObject({
        status: 'matched',
        match: { productId: 'legacy-upper', symbology: 'UNKNOWN', barcode: UPPER },
      });
      expect(await lookup(LOWER)).toMatchObject({
        status: 'matched',
        match: { productId: 'legacy-lower', symbology: 'UNKNOWN', barcode: LOWER },
      });
      expect(await lookup('STOCKWISE01')).toEqual({
        status: 'not_found',
        normalized: 'STOCKWISE01',
      });

      fakeBarcodeDb.reset([legacyRow('legacy-upper', 'S1', 'Legacy upper', UPPER)]);
      expect(await lookup(LOWER)).toEqual({ status: 'not_found', normalized: LOWER });
    });

    it('a typed Code 128 and a legacy row that differ only by case are NOT treated as duplicates', async () => {
      fakeBarcodeDb.reset([
        typedRow('typed', 'S1', 'Typed', UPPER, 'CODE_128'),
        legacyRow('legacy', 'S2', 'Legacy', LOWER),
      ]);
      expect(await lookup(UPPER, camera(UPPER, 'CODE_128'))).toMatchObject({
        status: 'matched',
        match: { productId: 'typed' },
      });
    });
  });

  describe('AIM identifiers', () => {
    it(']E0 resolves by GTIN-13 regardless of how the product was originally encoded', async () => {
      fakeBarcodeDb.reset([typedRow('upce', 'S1', 'UPC-E', '01234565', 'UPC_E')]);
      expect(await lookup(']E00012345000065')).toMatchObject({
        status: 'matched',
        match: { productId: 'upce', symbology: 'UPC_E' },
      });
    });

    it('rejects add-on and unsupported identifiers without querying the database', async () => {
      fakeBarcodeDb.reset([typedRow('p', 'S', 'P', '0899123456784', 'EAN_13')]);
      for (const scan of [
        ']E112',
        ']E212345',
        ']E3089912345678412',
        ']C2ABC',
        ']C4=W1',
        ']C1010899',
      ]) {
        expect(await lookup(scan)).toMatchObject({
          status: 'invalid',
          reason: 'unsupported_aim_identifier',
        });
      }
      for (const scan of [']E0089912345678412', ']E001234565', ']E41234567']) {
        expect(await lookup(scan)).toMatchObject({
          status: 'invalid',
          reason: 'invalid_aim_payload',
        });
      }
      expect(fakeBarcodeDb.calls).toHaveLength(0);
    });
  });

  describe('input validation and errors', () => {
    it('rejects empty, oversized and badly-scoped input before touching the database', async () => {
      const bad: unknown[] = [
        { raw: '', context: PRODUCTS },
        { raw: 'X'.repeat(500), context: PRODUCTS },
        { raw: GTIN },
        { raw: GTIN, context: { kind: 'transaction', mode: 'refund' } },
        { raw: GTIN, context: { kind: 'stock_count', stockCountId: 'not-a-uuid' } },
        { raw: GTIN, context: { kind: 'everything' } },
      ];
      for (const input of bad) {
        const res = await lookupBarcodeAction(input as Parameters<typeof lookupBarcodeAction>[0]);
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.code).toBe('VALIDATION_ERROR');
      }
      expect(fakeBarcodeDb.calls).toHaveLength(0);
    });

    it('reports a disabled scanner feature as FEATURE_DISABLED', async () => {
      fakeBarcodeDb.error = {
        code: '23514',
        message: 'Feature barcode_scanner must be enabled before looking up barcodes.',
      };
      const res = await lookupBarcodeAction(toBarcodeLookupInput(GTIN, undefined, PRODUCTS));
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('FEATURE_DISABLED');
        expect(res.messageKey).toBe('errors.barcodeScannerDisabled');
      }
    });

    it('maps an unexpected database failure to a sanitized error', async () => {
      fakeBarcodeDb.error = { code: 'XX000', message: 'boom: secret internal detail' };
      const res = await lookupBarcodeAction(toBarcodeLookupInput(GTIN, undefined, PRODUCTS));
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(JSON.stringify(res)).not.toContain('secret internal detail');
      }
    });
  });
});
