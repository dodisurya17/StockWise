import { describe, expect, it } from 'vitest';
import {
  type BarcodeScanMetadata,
  type ProductBarcodeRecord,
  barcodeLegacyAliases,
  computeBarcodeCanonicalKey,
  getAuthoritativeSymbology,
  getBarcodeReasonMessageKey,
  getIdentityCandidates,
  requiresExplicitSymbologyChoice,
  resolveProductByBarcode,
  validateBarcodeFormat,
} from '@/lib/barcode/barcode-utils';

// 4006381333931 is a valid EAN-13 AND a legitimate numeric Code 128 payload.
const GTIN13_VALID = '4006381333931';
// 036000291452 is a valid UPC-A AND a legitimate numeric Code 128 payload.
const UPC_A_VALID = '036000291452';

function entry(
  barcode: string,
  symbology: ProductBarcodeRecord['symbology'],
): ProductBarcodeRecord {
  return {
    barcode,
    symbology,
    canonicalKey:
      symbology === 'UNKNOWN'
        ? `UNKNOWN:${barcode}`
        : computeBarcodeCanonicalKey(barcode, symbology ?? 'UNKNOWN'),
  };
}

function product(id: string, ...entries: ProductBarcodeRecord[]) {
  return { id, barcodes: entries.map((e) => e.barcode), barcodeEntries: entries };
}

function camera(value: string, format: BarcodeScanMetadata['format']): BarcodeScanMetadata {
  return { value, source: 'camera', format, possibleFormats: [], ambiguous: false };
}

/** Mirrors what the HID hook emits for a plain, un-prefixed digit burst: a guess, not a fact. */
function untypedHid(value: string, guess: BarcodeScanMetadata['format']): BarcodeScanMetadata {
  return { value, source: 'hid', format: guess, possibleFormats: [], ambiguous: false };
}

describe('M4 Phase 3 — barcode identity, numeric Code 128 lookup and legacy UNKNOWN safety', () => {
  describe('identity candidates and explicit-choice rules', () => {
    it('lists every legitimate symbology without choosing one', () => {
      expect(getIdentityCandidates(GTIN13_VALID)).toEqual(['EAN_13', 'CODE_128']);
      expect(getIdentityCandidates(UPC_A_VALID)).toEqual(['UPC_A', 'CODE_128']);
      expect(getIdentityCandidates('01234565')).toEqual(['EAN_8', 'UPC_E', 'CODE_128']);
      expect(getIdentityCandidates('04252614')).toEqual(['UPC_E', 'CODE_128']);
      expect(getIdentityCandidates('ABC-123')).toEqual(['CODE_128']);
      expect(getIdentityCandidates('12345')).toEqual(['CODE_128']);
      // A digit string with a failing check digit is still a legitimate Code 128 payload
      expect(getIdentityCandidates('4006381333932')).toEqual(['CODE_128']);
      expect(getIdentityCandidates('')).toEqual([]);
    });

    it('requires an explicit choice only when more than one symbology is possible', () => {
      expect(requiresExplicitSymbologyChoice(GTIN13_VALID)).toBe(true);
      expect(requiresExplicitSymbologyChoice('01234565')).toBe(true);
      expect(requiresExplicitSymbologyChoice('ABC-123')).toBe(false);
      expect(requiresExplicitSymbologyChoice('12345')).toBe(false);
    });

    it('preserves leading zeros and never parses payloads as numbers', () => {
      expect(computeBarcodeCanonicalKey('00123456', 'CODE_128')).toBe('CODE_128:00123456');
      expect(computeBarcodeCanonicalKey('00123456', 'CODE_128')).not.toBe(
        computeBarcodeCanonicalKey('123456', 'CODE_128'),
      );
      expect(computeBarcodeCanonicalKey('00899588853', 'UNKNOWN')).toBe('UNKNOWN:00899588853');
    });

    it('zero-padding aliases are pure string relations with no check-digit inference', () => {
      expect(barcodeLegacyAliases('012345000065')).toEqual(['012345000065', '0012345000065']);
      expect(barcodeLegacyAliases('0012345000065')).toEqual(['0012345000065', '012345000065']);
      expect(barcodeLegacyAliases('4006381333931')).toEqual(['4006381333931']);
      expect(barcodeLegacyAliases('00077588853')).toEqual(['00077588853']);
      expect(barcodeLegacyAliases('ABC-123')).toEqual(['ABC-123']);
    });
  });

  describe('scan metadata: a guess is never an authority', () => {
    it('exposes a symbology only when the scanner or user established it', () => {
      expect(getAuthoritativeSymbology(null)).toBeNull();
      expect(getAuthoritativeSymbology(untypedHid(GTIN13_VALID, 'EAN_13'))).toBeNull();
      expect(getAuthoritativeSymbology(camera(GTIN13_VALID, 'CODE_128'))).toBe('CODE_128');
      expect(
        getAuthoritativeSymbology({
          ...untypedHid('01234565', 'EAN_8'),
          typed: true,
          aimIdentifier: ']E4',
        }),
      ).toBe('EAN_8');
      expect(
        getAuthoritativeSymbology({
          ...untypedHid('01234565', 'AMBIGUOUS_EAN8_UPCE'),
          ambiguous: true,
          typed: true,
        }),
      ).toBeNull();
    });
  });

  describe('numeric Code 128 that also passes a GTIN check digit (regression)', () => {
    const codeProduct = product('p-c128-13', entry(GTIN13_VALID, 'CODE_128'));
    const upcProduct = product('p-c128-12', entry(UPC_A_VALID, 'CODE_128'));
    const eightProduct = product('p-c128-8', entry('96385074', 'CODE_128'));
    const catalog = [codeProduct, upcProduct, eightProduct];

    it('is found by an untyped scan with no metadata', () => {
      for (const [value, expected] of [
        [GTIN13_VALID, codeProduct],
        [UPC_A_VALID, upcProduct],
        ['96385074', eightProduct],
      ] as const) {
        expect(resolveProductByBarcode(catalog, value)).toMatchObject({
          status: 'matched',
          product: expected,
          matchedSymbology: 'CODE_128',
        });
      }
    });

    it('is found when an HID burst carried only the parser guess (EAN_13), not a real symbology', () => {
      expect(
        resolveProductByBarcode(catalog, GTIN13_VALID, untypedHid(GTIN13_VALID, 'EAN_13')),
      ).toMatchObject({ status: 'matched', product: codeProduct, matchedSymbology: 'CODE_128' });
    });

    it('is found by a camera scan that reports Code 128, and NOT by one that reports EAN-13', () => {
      expect(
        resolveProductByBarcode(catalog, GTIN13_VALID, camera(GTIN13_VALID, 'CODE_128')),
      ).toMatchObject({ status: 'matched', product: codeProduct });
      expect(
        resolveProductByBarcode(catalog, GTIN13_VALID, camera(GTIN13_VALID, 'EAN_13')),
      ).toEqual({ status: 'not_found', normalized: GTIN13_VALID });
    });

    it('is found with an explicit ]C0 prefix', () => {
      expect(resolveProductByBarcode(catalog, `]C0${GTIN13_VALID}`)).toMatchObject({
        status: 'matched',
        product: codeProduct,
      });
    });
  });

  describe('same digits under different symbologies', () => {
    const ean13 = product('p-ean13', entry(GTIN13_VALID, 'EAN_13'));
    const c128 = product('p-c128', entry(GTIN13_VALID, 'CODE_128'));
    const ean8 = product('p-ean8', entry('01234565', 'EAN_8'));
    const upce = product('p-upce', entry('01234565', 'UPC_E'));

    it('untyped input matching different identities on different products requires selection', () => {
      const res = resolveProductByBarcode([ean13, c128], GTIN13_VALID);
      expect(res.status).toBe('ambiguous');
      if (res.status === 'ambiguous') {
        expect(res.matches.map((m) => m.id)).toEqual(['p-ean13', 'p-c128']);
      }
    });

    it('typed input resolves exactly one identity', () => {
      expect(
        resolveProductByBarcode([ean13, c128], GTIN13_VALID, camera(GTIN13_VALID, 'EAN_13')),
      ).toMatchObject({ status: 'matched', product: ean13 });
      expect(
        resolveProductByBarcode([ean13, c128], GTIN13_VALID, camera(GTIN13_VALID, 'CODE_128')),
      ).toMatchObject({ status: 'matched', product: c128 });
    });

    it('EAN-8 and UPC-E with identical digits never collide', () => {
      expect(
        resolveProductByBarcode([ean8, upce], '01234565', camera('01234565', 'EAN_8')),
      ).toMatchObject({
        status: 'matched',
        product: ean8,
      });
      expect(
        resolveProductByBarcode([ean8, upce], '01234565', camera('01234565', 'UPC_E')),
      ).toMatchObject({
        status: 'matched',
        product: upce,
      });
      expect(resolveProductByBarcode([ean8, upce], '01234565')).toMatchObject({
        status: 'ambiguous',
        possibleFormats: ['EAN_8', 'UPC_E'],
      });
    });
  });

  describe('ambiguous untyped input', () => {
    it('returns the single safe match when only one identity exists in the catalog', () => {
      const ean8 = product('only-ean8', entry('01234565', 'EAN_8'));
      expect(resolveProductByBarcode([ean8], '01234565')).toMatchObject({
        status: 'matched',
        product: ean8,
        matchedSymbology: 'EAN_8',
      });
    });

    it('returns not_found (never an invented match) when nothing matches', () => {
      expect(
        resolveProductByBarcode([product('p', entry('96385074', 'EAN_8'))], '01234565'),
      ).toEqual({
        status: 'not_found',
        normalized: '01234565',
      });
    });
  });

  describe('equivalent GTIN representations resolve to one product identity', () => {
    const upce = product('p-upce', entry('01234565', 'UPC_E'));

    it('UPC-E, UPC-A, EAN-13 and ]E0 all find the same product', () => {
      expect(
        resolveProductByBarcode([upce], '012345000065', camera('012345000065', 'UPC_A')),
      ).toMatchObject({ status: 'matched', product: upce, matchedBarcode: '01234565' });
      expect(
        resolveProductByBarcode([upce], '0012345000065', camera('0012345000065', 'EAN_13')),
      ).toMatchObject({ status: 'matched', product: upce });
      expect(resolveProductByBarcode([upce], ']E00012345000065')).toMatchObject({
        status: 'matched',
        product: upce,
      });
      // Untyped GTIN-shaped input evaluates the GTIN identity as one of its candidates
      expect(resolveProductByBarcode([upce], '012345000065')).toMatchObject({
        status: 'matched',
        product: upce,
      });
    });
  });

  describe('legacy UNKNOWN rows are preserved, never inferred and never override a typed identity', () => {
    it('matches by exact raw payload without assigning a symbology', () => {
      const legacy = product('legacy', entry(GTIN13_VALID, 'UNKNOWN'));
      for (const meta of [
        undefined,
        camera(GTIN13_VALID, 'EAN_13'),
        camera(GTIN13_VALID, 'CODE_128'),
      ]) {
        expect(resolveProductByBarcode([legacy], GTIN13_VALID, meta)).toMatchObject({
          status: 'matched',
          product: legacy,
          matchedSymbology: 'UNKNOWN',
        });
      }
    });

    it('keeps leading zeros significant', () => {
      const legacy = product('legacy', entry('00123456', 'UNKNOWN'));
      expect(resolveProductByBarcode([legacy], '00123456')).toMatchObject({ status: 'matched' });
      expect(resolveProductByBarcode([legacy], '123456')).toEqual({
        status: 'not_found',
        normalized: '123456',
      });
    });

    it('matches 12/13-digit zero-padding aliases of a legacy row', () => {
      const legacy = product('legacy', entry('012345000065', 'UNKNOWN'));
      expect(
        resolveProductByBarcode([legacy], '0012345000065', camera('0012345000065', 'EAN_13')),
      ).toMatchObject({ status: 'matched', product: legacy, matchedSymbology: 'UNKNOWN' });
    });

    it('a legacy row on another product can never silently win over a typed match', () => {
      const typed = product('typed', entry(GTIN13_VALID, 'EAN_13'));
      const legacy = product('legacy', entry(GTIN13_VALID, 'UNKNOWN'));
      const res = resolveProductByBarcode(
        [typed, legacy],
        GTIN13_VALID,
        camera(GTIN13_VALID, 'EAN_13'),
      );
      expect(res.status).toBe('duplicate');
      if (res.status === 'duplicate') {
        expect(res.matches.map((m) => m.id)).toEqual(['typed', 'legacy']);
      }
    });

    it('prefers the typed entry when the same product holds both', () => {
      const both = product('both', entry(GTIN13_VALID, 'UNKNOWN'), entry(GTIN13_VALID, 'EAN_13'));
      expect(
        resolveProductByBarcode([both], GTIN13_VALID, camera(GTIN13_VALID, 'EAN_13')),
      ).toMatchObject({
        status: 'matched',
        product: both,
        matchedSymbology: 'EAN_13',
      });
    });

    it('treats string-only catalogs as UNKNOWN instead of inferring symbology from digits', () => {
      const legacyOnly = { id: 'strings', barcodes: [GTIN13_VALID] };
      expect(resolveProductByBarcode([legacyOnly], GTIN13_VALID)).toMatchObject({
        status: 'matched',
        matchedSymbology: 'UNKNOWN',
      });
    });

    it('legacy rows with different payloads on two products give an explicit selection result', () => {
      const a = product('a', entry('012345000065', 'UNKNOWN'));
      const b = product('b', entry('0012345000065', 'UNKNOWN'));
      const res = resolveProductByBarcode([a, b], '012345000065');
      expect(res.status).toBe('ambiguous');
      if (res.status === 'ambiguous') {
        expect(res.matches.map((m) => m.id)).toEqual(['a', 'b']);
      }
    });
  });

  describe('distinct error reasons', () => {
    it('separates invalid length, check digit, structure, characters and conflict', () => {
      const reason = (raw: string, hint: Parameters<typeof validateBarcodeFormat>[1]) =>
        validateBarcodeFormat(raw, hint).reason;
      expect(reason('12345', { source: 'camera', symbologyHint: 'EAN_13' })).toBe('invalid_length');
      expect(reason('4006381333932', { source: 'camera', symbologyHint: 'EAN_13' })).toBe(
        'invalid_check_digit',
      );
      expect(reason('40063813339AB', { source: 'camera', symbologyHint: 'EAN_13' })).toBe(
        'invalid_characters',
      );
      expect(reason('01204530', { source: 'camera', symbologyHint: 'UPC_E' })).toBe(
        'invalid_structure',
      );
      expect(reason('04252619', { source: 'camera', symbologyHint: 'UPC_E' })).toBe(
        'invalid_check_digit',
      );
      expect(reason(']E401234565', { source: 'hid', symbologyHint: 'UPC_E' })).toBe(
        'symbology_conflict',
      );
    });

    it('maps every reason to its own message key', () => {
      const keys = (
        [
          'empty',
          'too_long',
          'invalid_characters',
          'invalid_length',
          'invalid_check_digit',
          'invalid_structure',
          'symbology_conflict',
          'unsupported_aim_identifier',
          'invalid_aim_payload',
        ] as const
      ).map((r) => getBarcodeReasonMessageKey(r));
      expect(new Set(keys).size).toBe(keys.length);
    });
  });
});
