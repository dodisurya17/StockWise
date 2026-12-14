import { BarcodeFormat } from '@zxing/library';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import idMessages from '../../messages/id.json';

const mockDecodeFromConstraints = vi.fn();
const mockListVideoInputDevices = vi.fn();

vi.mock('@zxing/browser', () => {
  class MockBrowserMultiFormatReader {
    static listVideoInputDevices = (...args: unknown[]) => mockListVideoInputDevices(...args);
    decodeFromConstraints = (...args: unknown[]) => mockDecodeFromConstraints(...args);
  }
  return {
    BrowserMultiFormatReader: MockBrowserMultiFormatReader,
  };
});

import { BarcodeScannerDialog } from '@/components/barcode/BarcodeScannerDialog';
import CameraBarcodeReader, {
  findLabeledRearCameraId,
  mapZxingFormatToSupported,
} from '@/components/barcode/CameraBarcodeReader';
import {
  type BarcodeScanMetadata,
  type BarcodeValidationResult,
  classifyCameraError,
  computeBarcodeCanonicalKey,
  createScanDeduplicator,
  expandUpcEToUpcABody,
  isCameraSecureContext,
  isValidUpcE8,
  normalizeBarcodeInput,
  resolveProductByBarcode,
  validateBarcodeFormat,
} from '@/lib/barcode/barcode-utils';
import { parseAimSymbologyPrefix, useKeyboardWedge } from '@/lib/barcode/use-keyboard-wedge';

function renderWithIntl(ui: React.ReactNode) {
  return render(
    <NextIntlClientProvider locale="id" messages={idMessages}>
      {ui}
    </NextIntlClientProvider>,
  );
}

function KeyboardWedgeHarness({
  enabled,
  onScan,
  onRejected,
}: {
  enabled: boolean;
  onScan: (code: string, meta?: BarcodeScanMetadata) => void;
  onRejected?: (validation: BarcodeValidationResult) => void;
}) {
  useKeyboardWedge({ enabled, onScan, onRejected, maxInterKeyMs: 60, minLength: 4 });
  return (
    <div>
      <button type="button" data-testid="neutral-btn">
        Focus Target
      </button>
      <input type="text" data-testid="normal-text-input" aria-label="Normal input" />
    </div>
  );
}

describe('M4 Phase 3 — AIM Symbology, GS1 UPC-E/EAN-8, Canonical Identity, HID Wedge & Camera Lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. GS1 UPC-E four-branch expansion, check digits & anti-inference rules', () => {
    it('validates all four GS1 UPC-E zero-suppression branches with authoritative symbology and rejects invalid check digits', () => {
      // Branch 1 (X6 = 0, 1, 2): N + X1 X2 X6 + 0000 + X3 X4 X5
      expect(expandUpcEToUpcABody('01234505')).toBe('01200000345');
      expect(isValidUpcE8('01234505')).toBe(true);
      expect(
        validateBarcodeFormat('01234505', { source: 'camera', symbologyHint: 'UPC_E' }),
      ).toMatchObject({
        valid: true,
        format: 'UPC_E',
        ambiguous: false,
        canonicalKey: 'GTIN13:0012000003455',
      });

      expect(expandUpcEToUpcABody('04252614')).toBe('04210000526');
      expect(isValidUpcE8('04252614')).toBe(true);
      expect(
        validateBarcodeFormat('04252614', { source: 'camera', symbologyHint: 'UPC_E' }),
      ).toMatchObject({
        valid: true,
        format: 'UPC_E',
        ambiguous: false,
        canonicalKey: 'GTIN13:0042100005264',
      });

      // Branch 2 (X6 = 3): N + X1 X2 X3 + 00000 + X4 X5 (rejects X3 in {0, 1, 2})
      expect(expandUpcEToUpcABody('01234531')).toBe('01230000045');
      expect(isValidUpcE8('01234531')).toBe(true);
      expect(
        validateBarcodeFormat('01234531', { source: 'camera', symbologyHint: 'UPC_E' }),
      ).toMatchObject({
        valid: true,
        format: 'UPC_E',
        ambiguous: false,
        canonicalKey: 'GTIN13:0012300000451',
      });
      expect(expandUpcEToUpcABody('01204530')).toBeNull();
      expect(isValidUpcE8('01204530')).toBe(false);

      // Branch 3 (X6 = 4): N + X1 X2 X3 X4 + 00000 + X5
      expect(expandUpcEToUpcABody('01234543')).toBe('01234000005');
      expect(isValidUpcE8('01234543')).toBe(true);
      expect(
        validateBarcodeFormat('01234543', { source: 'camera', symbologyHint: 'UPC_E' }),
      ).toMatchObject({
        valid: true,
        format: 'UPC_E',
        ambiguous: false,
        canonicalKey: 'GTIN13:0012340000053',
      });

      // Branch 4 (X6 = 5..9): N + X1 X2 X3 X4 X5 + 0000 + X6
      // Valid as BOTH UPC-E (01234500006 -> check 5) and EAN-8 (0123456 -> check 5)
      expect(expandUpcEToUpcABody('01234565')).toBe('01234500006');
      expect(isValidUpcE8('01234565')).toBe(true);
      expect(
        validateBarcodeFormat('01234565', { source: 'camera', symbologyHint: 'UPC_E' }),
      ).toMatchObject({
        valid: true,
        format: 'UPC_E',
        ambiguous: false,
        canonicalKey: 'GTIN13:0012345000065',
      });
      expect(
        validateBarcodeFormat('01234565', { source: 'camera', symbologyHint: 'EAN_8' }),
      ).toMatchObject({
        valid: true,
        format: 'EAN_8',
        ambiguous: false,
        canonicalKey: 'EAN_8:01234565',
      });

      // NEVER infer UPC-E merely because an untyped 8-digit string passes UPC-E check digit
      expect(validateBarcodeFormat('01234565', { source: 'manual' })).toEqual({
        valid: true,
        normalized: '01234565',
        format: 'AMBIGUOUS_EAN8_UPCE',
        possibleFormats: ['EAN_8', 'UPC_E'],
        ambiguous: true,
        canonicalKey: null,
      });
      expect(validateBarcodeFormat('04252614', { source: 'manual' })).toEqual({
        valid: true,
        normalized: '04252614',
        format: 'AMBIGUOUS_EAN8_UPCE',
        possibleFormats: ['UPC_E', 'CODE_128'],
        ambiguous: true,
        canonicalKey: null,
      });

      // Invalid check digits are rejected across all four branches
      expect(isValidUpcE8('04252619')).toBe(false);
      expect(isValidUpcE8('01234539')).toBe(false);
      expect(isValidUpcE8('01234549')).toBe(false);
      expect(isValidUpcE8('01234569')).toBe(false);
      expect(
        validateBarcodeFormat('04252619', { source: 'camera', symbologyHint: 'UPC_E' }),
      ).toMatchObject({ valid: false, reason: 'invalid_check_digit' });
    });
  });

  describe('2. ISO/IEC 15424 & GS1 General Specifications 26.0.0 AIM Symbology Identifiers', () => {
    it('interprets ]E4, ]E0, and ]C0 strictly per standard and rejects ]C1 (GS1-128), ]C2, ]C4 (ISBT 128), and unsupported AIM identifiers', () => {
      // ]E4 = EAN-8 (8 digits)
      expect(parseAimSymbologyPrefix(']E401234565')).toEqual({
        value: '01234565',
        aimIdentifier: ']E4',
        symbologyHint: 'EAN_8',
      });
      expect(validateBarcodeFormat(']E401234565', { source: 'hid' })).toMatchObject({
        valid: true,
        normalized: '01234565',
        format: 'EAN_8',
        ambiguous: false,
        aimIdentifier: ']E4',
        canonicalKey: 'EAN_8:01234565',
      });
      // ]E4 with wrong length MUST be rejected (not silently treated as Code 128)
      expect(validateBarcodeFormat(']E412345', { source: 'hid' })).toMatchObject({
        valid: false,
        reason: 'invalid_aim_payload',
        aimIdentifier: ']E4',
      });

      // ]E0 = EAN-13 / UPC-A / UPC-E family, ALWAYS transmitted as 13 digits (GS1 format).
      // It identifies the GTIN-13 only; it never distinguishes the three family members.
      // It is therefore represented at FAMILY level (EAN_UPC), never as a specific member.
      expect(parseAimSymbologyPrefix(']E00899123456784')).toEqual({
        value: '0899123456784',
        aimIdentifier: ']E0',
        symbologyHint: 'EAN_UPC',
      });
      expect(validateBarcodeFormat(']E00899123456784', { source: 'hid' })).toMatchObject({
        valid: true,
        normalized: '0899123456784',
        format: 'EAN_UPC',
        possibleFormats: ['EAN_UPC'],
        ambiguous: false,
        aimIdentifier: ']E0',
        canonicalKey: 'GTIN13:0899123456784',
      });
      // Never falsely labelled as EAN-13, UPC-A or UPC-E
      for (const payload of [']E00899123456784', ']E00036000291452', ']E00012345000065']) {
        const result = validateBarcodeFormat(payload, { source: 'hid' });
        expect(result.valid).toBe(true);
        expect(result.format).toBe('EAN_UPC');
        expect(['EAN_13', 'UPC_A', 'UPC_E']).not.toContain(result.format);
        expect(result.possibleFormats).toEqual(['EAN_UPC']);
      }
      // UPC-A 036000291452 arrives as 13 digits with a leading zero -> same GTIN identity
      expect(validateBarcodeFormat(']E00036000291452', { source: 'hid' })).toMatchObject({
        valid: true,
        normalized: '0036000291452',
        format: 'EAN_UPC',
        possibleFormats: ['EAN_UPC'],
        ambiguous: false,
        aimIdentifier: ']E0',
        canonicalKey: 'GTIN13:0036000291452',
      });
      // UPC-E 01234565 arrives expanded to its 13-digit GTIN -> identified by GTIN, not by family member
      expect(validateBarcodeFormat(']E00012345000065', { source: 'hid' })).toMatchObject({
        valid: true,
        normalized: '0012345000065',
        format: 'EAN_UPC',
        canonicalKey: computeBarcodeCanonicalKey('01234565', 'UPC_E'),
      });
      // The family identity equals the GTIN identity of every member, so collisions stay consistent
      expect(computeBarcodeCanonicalKey('0012345000065', 'EAN_UPC')).toBe(
        computeBarcodeCanonicalKey('0012345000065', 'EAN_13'),
      );
      expect(computeBarcodeCanonicalKey('0012345000065', 'EAN_UPC')).toBe(
        computeBarcodeCanonicalKey('012345000065', 'UPC_A'),
      );
      expect(computeBarcodeCanonicalKey('0012345000065', 'EAN_UPC')).toBe(
        computeBarcodeCanonicalKey('01234565', 'UPC_E'),
      );
      // The full 13-digit transmitted payload is preserved (leading zeros included)
      expect(validateBarcodeFormat(']E00012345000065', { source: 'hid' }).normalized).toBe(
        '0012345000065',
      );
      // 13-digit ]E0 payload with a bad check digit is rejected
      expect(validateBarcodeFormat(']E00899123456785', { source: 'hid' })).toMatchObject({
        valid: false,
        reason: 'invalid_check_digit',
        aimIdentifier: ']E0',
      });

      // MALFORMED: a standard-compliant scanner never emits ]E0 with 12 or 8 digits. These are
      // rejected explicitly and never reinterpreted as UPC-A / UPC-E / EAN-8.
      expect(parseAimSymbologyPrefix(']E0036000291452')).toEqual({
        value: '036000291452',
        aimIdentifier: ']E0',
        invalidAimPayload: true,
      });
      for (const malformed of [
        ']E0036000291452',
        ']E001234565',
        ']E004252614',
        ']E004252619',
        // ]E0 never carries add-on data: 13 digits + 2-digit / 5-digit supplement is malformed
        ']E0089912345678412',
        ']E0089912345678412345',
        ']E0',
        ']E0089912345678A',
      ]) {
        expect(validateBarcodeFormat(malformed, { source: 'hid' })).toMatchObject({
          valid: false,
          format: null,
          reason: 'invalid_aim_payload',
          aimIdentifier: ']E0',
        });
      }
      // The payload is preserved untouched in the diagnostic (nothing is silently truncated)
      expect(parseAimSymbologyPrefix(']E0089912345678412345')).toEqual({
        value: '089912345678412345',
        aimIdentifier: ']E0',
        invalidAimPayload: true,
      });

      // ]E4 is exactly 8 digits; ]C0 needs a payload
      for (const malformed of [']E41234567', ']E4123456789', ']E4ABCDEFGH', ']E4']) {
        expect(validateBarcodeFormat(malformed, { source: 'hid' })).toMatchObject({
          valid: false,
          reason: 'invalid_aim_payload',
          aimIdentifier: ']E4',
        });
      }
      expect(validateBarcodeFormat(']C0', { source: 'hid' })).toMatchObject({
        valid: false,
        reason: 'invalid_aim_payload',
        aimIdentifier: ']C0',
      });

      // A user's manual choice can never override the symbology a scanner reported
      expect(
        validateBarcodeFormat(']E401234565', { source: 'hid', symbologyHint: 'UPC_E' }),
      ).toMatchObject({ valid: false, reason: 'symbology_conflict', aimIdentifier: ']E4' });
      expect(
        validateBarcodeFormat(']C000123456', { source: 'hid', symbologyHint: 'EAN_8' }),
      ).toMatchObject({ valid: false, reason: 'symbology_conflict', aimIdentifier: ']C0' });
      expect(
        validateBarcodeFormat(']E00899123456784', { source: 'hid', symbologyHint: 'CODE_128' }),
      ).toMatchObject({ valid: false, reason: 'symbology_conflict', aimIdentifier: ']E0' });
      // ]E0 cannot establish EAN-13, so a manual EAN-13 claim does not override the family either
      expect(
        validateBarcodeFormat(']E00899123456784', { source: 'hid', symbologyHint: 'EAN_13' }),
      ).toMatchObject({ valid: false, reason: 'symbology_conflict', aimIdentifier: ']E0' });
      expect(
        validateBarcodeFormat(']E00899123456784', { source: 'hid', symbologyHint: 'EAN_UPC' }),
      ).toMatchObject({ valid: true, format: 'EAN_UPC' });
      // ...while a compatible choice is accepted
      expect(
        validateBarcodeFormat(']E401234565', { source: 'hid', symbologyHint: 'EAN_8' }),
      ).toMatchObject({ valid: true, format: 'EAN_8', canonicalKey: 'EAN_8:01234565' });

      // ]C0 = Standard Code 128 (no FNC1 in pos 1 or 2)
      expect(validateBarcodeFormat(']C000123456', { source: 'hid' })).toMatchObject({
        valid: true,
        normalized: '00123456',
        format: 'CODE_128',
        ambiguous: false,
        aimIdentifier: ']C0',
        canonicalKey: 'CODE_128:00123456',
      });

      // CRITICAL: ]C1 (GS1-128) MUST NOT be treated as ordinary Code 128!
      expect(validateBarcodeFormat(']C101089912345678417270101', { source: 'hid' })).toMatchObject({
        valid: false,
        format: null,
        aimIdentifier: ']C1',
        unsupportedReason: 'GS1_128',
        reason: 'unsupported_aim_identifier',
      });

      // ]C2 (Code 128, FNC1 in second position) and ]C4 (ISBT-128) are different data formats that
      // are not implemented -> explicitly rejected, never stripped, never treated as ordinary Code 128
      expect(validateBarcodeFormat(']C2ABC12345', { source: 'hid' })).toMatchObject({
        valid: false,
        normalized: ']C2ABC12345',
        aimIdentifier: ']C2',
        unsupportedReason: 'CODE_128_FNC1_SECOND_POSITION',
        reason: 'unsupported_aim_identifier',
      });
      expect(validateBarcodeFormat(']C4=W000012345678', { source: 'hid' })).toMatchObject({
        valid: false,
        normalized: ']C4=W000012345678',
        aimIdentifier: ']C4',
        unsupportedReason: 'ISBT_128',
        reason: 'unsupported_aim_identifier',
      });

      // EAN/UPC add-ons are never stripped or discarded: the WHOLE scan (prefix + payload, add-on
      // digits included) is rejected, and the diagnostic preserves it verbatim.
      const addOnCases: Array<[string, string, string]> = [
        [']E112', ']E1', 'EAN_UPC_ADDON_2'],
        [']E212345', ']E2', 'EAN_UPC_ADDON_5'],
        [']E3089912345678412', ']E3', 'EAN_UPC_WITH_ADDON'], // 13 + 2 digits
        [']E3089912345678412345', ']E3', 'EAN_UPC_WITH_ADDON'], // 13 + 5 digits
      ];
      for (const [scan, identifier, reason] of addOnCases) {
        expect(validateBarcodeFormat(scan, { source: 'hid' })).toMatchObject({
          valid: false,
          normalized: scan,
          format: null,
          aimIdentifier: identifier,
          unsupportedReason: reason,
          reason: 'unsupported_aim_identifier',
        });
        // ...and is never resolved to a product (the base GTIN is NOT looked up behind the scenes)
        expect(
          resolveProductByBarcode([{ id: 'p', barcodes: ['0899123456784'] }], scan),
        ).toMatchObject({ status: 'invalid', reason: 'unsupported_aim_identifier' });
      }
      // GS1-128 and other AIM symbologies (]d2 DataMatrix) -> rejected
      expect(validateBarcodeFormat(']C101089912345678417270101', { source: 'hid' })).toMatchObject({
        valid: false,
        normalized: ']C101089912345678417270101',
        unsupportedReason: 'GS1_128',
      });
      expect(validateBarcodeFormat(']d2010899123456784', { source: 'hid' })).toMatchObject({
        valid: false,
        aimIdentifier: ']d2',
        reason: 'unsupported_aim_identifier',
      });

      // Non-ambiguous formats & leading-zero preservation
      expect(validateBarcodeFormat('0899123456784')).toMatchObject({
        valid: true,
        normalized: '0899123456784',
        format: 'EAN_13',
      });
      expect(validateBarcodeFormat('96385074')).toMatchObject({
        valid: true,
        normalized: '96385074',
        format: 'EAN_8',
      });
      expect(normalizeBarcodeInput('\u000200001234\r\n')).toBe('00001234');
      expect(validateBarcodeFormat('   ').valid).toBe(false);
      expect(validateBarcodeFormat('A'.repeat(129))).toMatchObject({
        valid: false,
        reason: 'too_long',
      });
      expect(validateBarcodeFormat('0899-🚀')).toMatchObject({
        valid: false,
        reason: 'invalid_characters',
      });
    });
  });

  describe('3. Barcode canonical identity & cross-symbology lookup safety', () => {
    it('prevents different symbologies with identical digits (01234565) from misidentifying products while unifying GS1 GTIN equivalents', () => {
      const catalog = [
        {
          id: 'prod-ean8',
          name: 'Produk EAN-8',
          barcodes: ['01234565'],
          barcodeEntries: [
            {
              barcode: '01234565',
              symbology: 'EAN_8' as const,
              canonicalKey: computeBarcodeCanonicalKey('01234565', 'EAN_8'),
            },
          ],
        },
        {
          id: 'prod-upce',
          name: 'Produk UPC-E',
          barcodes: ['01234565'],
          barcodeEntries: [
            {
              barcode: '01234565',
              symbology: 'UPC_E' as const,
              canonicalKey: computeBarcodeCanonicalKey('01234565', 'UPC_E'),
            },
          ],
        },
        {
          id: 'prod-c128',
          name: 'Produk Code 128',
          barcodes: ['01234565'],
          barcodeEntries: [
            {
              barcode: '01234565',
              symbology: 'CODE_128' as const,
              canonicalKey: computeBarcodeCanonicalKey('01234565', 'CODE_128'),
            },
          ],
        },
      ];

      // Camera EAN_8 -> matches ONLY Produk EAN-8
      expect(
        resolveProductByBarcode(catalog, '01234565', {
          value: '01234565',
          source: 'camera',
          format: 'EAN_8',
          possibleFormats: ['EAN_8'],
          ambiguous: false,
        }),
      ).toMatchObject({ status: 'matched', product: catalog[0], matchedSymbology: 'EAN_8' });

      // HID ]E4 -> matches ONLY Produk EAN-8
      expect(resolveProductByBarcode(catalog, ']E401234565')).toMatchObject({
        status: 'matched',
        product: catalog[0],
        matchedSymbology: 'EAN_8',
      });

      // Camera UPC_E -> matches ONLY Produk UPC-E
      expect(
        resolveProductByBarcode(catalog, '01234565', {
          value: '01234565',
          source: 'camera',
          format: 'UPC_E',
          possibleFormats: ['UPC_E'],
          ambiguous: false,
        }),
      ).toMatchObject({ status: 'matched', product: catalog[1], matchedSymbology: 'UPC_E' });

      // HID ]E0 carries the 13-digit GTIN (UPC-E 01234565 expanded) -> matches ONLY Produk UPC-E!
      // A non-standard 12-digit ]E0 payload is malformed and is rejected, never reinterpreted.
      expect(resolveProductByBarcode(catalog, ']E0012345000065')).toMatchObject({
        status: 'invalid',
        reason: 'invalid_aim_payload',
        aimIdentifier: ']E0',
      });
      expect(resolveProductByBarcode(catalog, ']E00012345000065')).toMatchObject({
        status: 'matched',
        product: catalog[1],
        matchedBarcode: '01234565',
        matchedSymbology: 'UPC_E',
      });

      // HID ]C0 -> matches ONLY Produk Code 128
      expect(resolveProductByBarcode(catalog, ']C001234565')).toMatchObject({
        status: 'matched',
        product: catalog[2],
        matchedSymbology: 'CODE_128',
      });

      // Untyped 01234565 and ]E001234565 -> AMBIGUOUS (never guesses a product!)
      expect(resolveProductByBarcode(catalog, '01234565')).toMatchObject({
        status: 'ambiguous',
        normalized: '01234565',
        possibleFormats: ['EAN_8', 'UPC_E'],
      });
      expect(resolveProductByBarcode(catalog, ']E001234565')).toMatchObject({
        status: 'invalid',
        normalized: '01234565',
        reason: 'invalid_aim_payload',
        aimIdentifier: ']E0',
      });

      // Single-product catalog with ONLY EAN-8 01234565 MUST NOT match a Camera UPC-E 01234565 scan!
      expect(
        resolveProductByBarcode([catalog[0]!], '01234565', {
          value: '01234565',
          source: 'camera',
          format: 'UPC_E',
          possibleFormats: ['UPC_E'],
          ambiguous: false,
        }),
      ).toEqual({ status: 'not_found', normalized: '01234565' });

      // GS1-128 ]C1 -> invalid (never silently looked up as Code 128)
      expect(resolveProductByBarcode(catalog, ']C101234565')).toMatchObject({
        status: 'invalid',
        reason: 'unsupported_aim_identifier',
        aimIdentifier: ']C1',
      });
    });

    it('protects leading zeros and detects unknown & duplicate barcodes', () => {
      const catalog = [
        { id: 'p1', name: 'Kopi Sachet', barcodes: ['00123456', '0899123456784'] },
        { id: 'p2', name: 'Teh Celup', barcodes: ['123456', 'DUP-CODE-99'] },
        { id: 'p3', name: 'Gula Pasir', barcodes: ['DUP-CODE-99'] },
      ];

      expect(resolveProductByBarcode(catalog, '00123456')).toMatchObject({
        status: 'matched',
        normalized: '00123456',
        product: catalog[0],
        matchedBarcode: '00123456',
      });
      expect(resolveProductByBarcode(catalog, '123456')).toMatchObject({
        status: 'matched',
        product: catalog[1],
      });
      expect(resolveProductByBarcode(catalog, '9999999999999')).toEqual({
        status: 'not_found',
        normalized: '9999999999999',
      });

      const dupMatch = resolveProductByBarcode(catalog, 'DUP-CODE-99');
      expect(dupMatch.status).toBe('duplicate');
      if (dupMatch.status === 'duplicate') {
        expect(dupMatch.matches.map((m) => m.id)).toEqual(['p2', 'p3']);
      }

      const dedup = createScanDeduplicator(1000);
      expect(dedup.shouldAccept('00123456', 1000)).toBe(true);
      expect(dedup.shouldAccept('00123456', 1500)).toBe(false);
      expect(dedup.shouldAccept('00123456', 2001)).toBe(true);
    });
  });

  describe('4. Software-level HID keyboard-wedge simulation (10 scenarios)', () => {
    it('handles rapid Enter & Tab bursts, AIM ]E4/]E0/]C0, ambiguous 8-digit, cooldown suppression, and rejects ]C1 GS1-128 without calling onScan', () => {
      const onScan = vi.fn();
      const onRejected = vi.fn();
      render(<KeyboardWedgeHarness enabled onScan={onScan} onRejected={onRejected} />);

      let fakeNow = 10_000;
      vi.spyOn(Date, 'now').mockImplementation(() => {
        fakeNow += 12;
        return fakeNow;
      });

      // 1. Plain ambiguous 8-digit burst ending in Enter -> ambiguous=true, leading zero preserved
      for (const ch of '01234565') fireEvent.keyDown(window, { key: ch });
      fireEvent.keyDown(window, { key: 'Enter' });
      expect(onScan).toHaveBeenCalledTimes(1);
      expect(onScan).toHaveBeenLastCalledWith(
        '01234565',
        expect.objectContaining({
          source: 'hid',
          format: 'AMBIGUOUS_EAN8_UPCE',
          ambiguous: true,
        }),
      );

      // 2. Duplicate scan suppression within cooldown window
      for (const ch of '01234565') fireEvent.keyDown(window, { key: ch });
      fireEvent.keyDown(window, { key: 'Enter' });
      expect(onScan).toHaveBeenCalledTimes(1);

      // 3. ]E0 + 8 digits is a malformed payload (]E0 is always 13 digits) -> rejected, never
      //    auto-classified as UPC-E or EAN-8, and never passed to onScan
      fakeNow += 2000;
      for (const ch of ']E001234565') fireEvent.keyDown(window, { key: ch });
      fireEvent.keyDown(window, { key: 'Enter' });
      expect(onScan).toHaveBeenCalledTimes(1);
      expect(onRejected).toHaveBeenCalledTimes(1);
      expect(onRejected).toHaveBeenLastCalledWith(
        expect.objectContaining({
          valid: false,
          aimIdentifier: ']E0',
          reason: 'invalid_aim_payload',
        }),
      );

      // 3b. ]E0 + 13 digits (EAN-13 / UPC-A / UPC-E family) -> accepted, identified by GTIN-13
      fakeNow += 2000;
      for (const ch of ']E00012345000065') fireEvent.keyDown(window, { key: ch });
      fireEvent.keyDown(window, { key: 'Enter' });
      expect(onScan).toHaveBeenCalledTimes(2);
      expect(onScan).toHaveBeenLastCalledWith(
        '0012345000065',
        expect.objectContaining({
          source: 'hid',
          ambiguous: false,
          typed: true,
          aimIdentifier: ']E0',
          canonicalKey: 'GTIN13:0012345000065',
        }),
      );

      // 4. ]E4 EAN-8 burst ending in Tab terminator -> unambiguously EAN_8
      fakeNow += 2000;
      for (const ch of ']E401234565') fireEvent.keyDown(window, { key: ch });
      fireEvent.keyDown(window, { key: 'Tab' });
      expect(onScan).toHaveBeenCalledTimes(3);
      expect(onScan).toHaveBeenLastCalledWith(
        '01234565',
        expect.objectContaining({
          source: 'hid',
          format: 'EAN_8',
          ambiguous: false,
          typed: true,
          aimIdentifier: ']E4',
          canonicalKey: 'EAN_8:01234565',
        }),
      );

      // 5. ]C0 standard Code 128 with leading zeros -> CODE_128
      fakeNow += 2000;
      for (const ch of ']C000998877') fireEvent.keyDown(window, { key: ch });
      fireEvent.keyDown(window, { key: 'Enter' });
      expect(onScan).toHaveBeenCalledTimes(4);
      expect(onScan).toHaveBeenLastCalledWith(
        '00998877',
        expect.objectContaining({
          source: 'hid',
          format: 'CODE_128',
          ambiguous: false,
          aimIdentifier: ']C0',
        }),
      );

      // 6. ]C1 GS1-128 burst -> rejected via onRejected, NEVER passed to onScan
      fakeNow += 2000;
      for (const ch of ']C1010899123456784') fireEvent.keyDown(window, { key: ch });
      fireEvent.keyDown(window, { key: 'Enter' });
      expect(onScan).toHaveBeenCalledTimes(4);
      expect(onRejected).toHaveBeenCalledTimes(2);
      expect(onRejected).toHaveBeenLastCalledWith(
        expect.objectContaining({
          valid: false,
          aimIdentifier: ']C1',
          reason: 'unsupported_aim_identifier',
        }),
      );
    });

    it('ignores slow human typing, burst timeouts, normal Tab navigation, editable inputs, and all bursts when disabled', () => {
      const onScan = vi.fn();
      const { rerender } = render(<KeyboardWedgeHarness enabled onScan={onScan} />);

      let fakeNow = 20_000;
      vi.spyOn(Date, 'now').mockImplementation(() => {
        fakeNow += 10;
        return fakeNow;
      });

      // Typing inside text input is ignored
      const input = screen.getByTestId('normal-text-input');
      input.focus();
      for (const ch of '00123456') fireEvent.keyDown(input, { key: ch });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onScan).not.toHaveBeenCalled();

      // Normal Tab navigation is never swallowed
      const btn = screen.getByTestId('neutral-btn');
      btn.focus();
      const tabEvent = new KeyboardEvent('keydown', {
        key: 'Tab',
        cancelable: true,
        bubbles: true,
      });
      btn.dispatchEvent(tabEvent);
      expect(tabEvent.defaultPrevented).toBe(false);

      // Slow human typing (> maxInterKeyMs) is ignored
      let slowNow = 30_000;
      vi.spyOn(Date, 'now').mockImplementation(() => {
        slowNow += 120;
        return slowNow;
      });
      for (const ch of '00123456') fireEvent.keyDown(window, { key: ch });
      fireEvent.keyDown(window, { key: 'Enter' });
      expect(onScan).not.toHaveBeenCalled();

      // Fast burst followed by pause > maxInterKeyMs * 2 before Enter times out cleanly
      let pauseNow = 40_000;
      vi.spyOn(Date, 'now').mockImplementation(() => pauseNow);
      for (const ch of '00123456') {
        pauseNow += 10;
        fireEvent.keyDown(window, { key: ch });
      }
      pauseNow += 250; // exceeds 120ms terminator window
      fireEvent.keyDown(window, { key: 'Enter' });
      expect(onScan).not.toHaveBeenCalled();

      // Disabled feature flag ignores rapid HID burst completely
      rerender(<KeyboardWedgeHarness enabled={false} onScan={onScan} />);
      let disabledNow = 50_000;
      vi.spyOn(Date, 'now').mockImplementation(() => {
        disabledNow += 10;
        return disabledNow;
      });
      for (const ch of '00123456') fireEvent.keyDown(window, { key: ch });
      fireEvent.keyDown(window, { key: 'Enter' });
      expect(onScan).not.toHaveBeenCalled();
    });
  });

  describe('5. Automated CameraBarcodeReader tests (ZXing symbology, rear preference, errors & cleanup)', () => {
    it('classifies camera errors, enforces secure context, and maps ZXing symbology formats', () => {
      expect(isCameraSecureContext({ isSecureContext: true })).toBe(true);
      expect(
        isCameraSecureContext({
          isSecureContext: false,
          location: { protocol: 'http:', hostname: '192.168.1.25' },
        }),
      ).toBe(false);
      expect(
        isCameraSecureContext({
          isSecureContext: false,
          location: { protocol: 'http:', hostname: 'localhost' },
        }),
      ).toBe(true);

      expect(classifyCameraError({ name: 'NotAllowedError' })).toBe('permission_denied');
      expect(classifyCameraError({ name: 'NotFoundError' })).toBe('not_found');
      expect(classifyCameraError({ name: 'NotReadableError' })).toBe('not_readable');

      expect(mapZxingFormatToSupported(BarcodeFormat.EAN_13)).toBe('EAN_13');
      expect(mapZxingFormatToSupported(BarcodeFormat.EAN_8)).toBe('EAN_8');
      expect(mapZxingFormatToSupported(BarcodeFormat.UPC_A)).toBe('UPC_A');
      expect(mapZxingFormatToSupported(BarcodeFormat.UPC_E)).toBe('UPC_E');
      expect(mapZxingFormatToSupported(BarcodeFormat.CODE_128)).toBe('CODE_128');

      expect(
        findLabeledRearCameraId([
          { deviceId: 'cam-0', label: '' } as MediaDeviceInfo,
          { deviceId: 'cam-1', label: '' } as MediaDeviceInfo,
        ]),
      ).toBeUndefined();
      expect(
        findLabeledRearCameraId([
          { deviceId: 'cam-front', label: 'Front FaceTime Camera' } as MediaDeviceInfo,
          { deviceId: 'cam-rear', label: 'Back Triple Camera (environment)' } as MediaDeviceInfo,
        ]),
      ).toBe('cam-rear');
    });

    it('uses facingMode: environment before permission, switches cleanly to rear camera, and preserves both UPC_E and EAN_8 from ZXing Result.getBarcodeFormat()', async () => {
      const onDetected = vi.fn();
      const firstControlStop = vi.fn();
      const secondControlStop = vi.fn();
      const firstTrackStop = vi.fn();
      const secondTrackStop = vi.fn();

      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
      Object.defineProperty(navigator, 'mediaDevices', {
        value: { getUserMedia: vi.fn() },
        configurable: true,
      });

      mockListVideoInputDevices
        .mockResolvedValueOnce([
          { deviceId: 'cam-front', label: '' },
          { deviceId: 'cam-rear', label: '' },
        ])
        .mockResolvedValueOnce([
          { deviceId: 'cam-front', label: 'Front Camera' },
          { deviceId: 'cam-rear', label: 'Rear Back Camera' },
        ])
        .mockResolvedValueOnce([
          { deviceId: 'cam-front', label: 'Front Camera' },
          { deviceId: 'cam-rear', label: 'Rear Back Camera' },
        ]);

      let rearCallback:
        | ((
            result: { getText: () => string; getBarcodeFormat: () => BarcodeFormat } | undefined,
            err: unknown,
            controls: { stop: () => void },
          ) => void)
        | null = null;

      mockDecodeFromConstraints
        .mockImplementationOnce(
          async (_constraints: MediaStreamConstraints, videoEl: HTMLVideoElement) => {
            Object.defineProperty(videoEl, 'srcObject', {
              value: {
                getTracks: () => [{ stop: firstTrackStop }],
                getVideoTracks: () => [
                  { stop: firstTrackStop, getSettings: () => ({ deviceId: 'cam-front' }) },
                ],
              },
              writable: true,
              configurable: true,
            });
            return { stop: firstControlStop };
          },
        )
        .mockImplementationOnce(
          async (
            _constraints: MediaStreamConstraints,
            videoEl: HTMLVideoElement,
            cb: typeof rearCallback,
          ) => {
            rearCallback = cb;
            Object.defineProperty(videoEl, 'srcObject', {
              value: {
                getTracks: () => [{ stop: secondTrackStop }],
                getVideoTracks: () => [
                  { stop: secondTrackStop, getSettings: () => ({ deviceId: 'cam-rear' }) },
                ],
              },
              writable: true,
              configurable: true,
            });
            return { stop: secondControlStop };
          },
        );

      const { unmount } = renderWithIntl(
        <CameraBarcodeReader active onDetected={onDetected} stopOnDetect={false} />,
      );

      fireEvent.click(screen.getByTestId('camera-start-button'));

      await waitFor(() => {
        expect(mockDecodeFromConstraints).toHaveBeenCalledTimes(2);
      });

      expect(mockDecodeFromConstraints.mock.calls[0]?.[0]).toEqual({
        audio: false,
        video: { facingMode: { ideal: 'environment' } },
      });
      expect(firstControlStop).toHaveBeenCalled();
      expect(firstTrackStop).toHaveBeenCalled();
      expect(mockDecodeFromConstraints.mock.calls[1]?.[0]).toEqual({
        audio: false,
        video: { deviceId: { exact: 'cam-rear' } },
      });

      // ZXing decodes 01234565 as UPC_E (deduplicated)
      act(() => {
        rearCallback?.(
          { getText: () => '01234565', getBarcodeFormat: () => BarcodeFormat.UPC_E },
          null,
          { stop: secondControlStop },
        );
        rearCallback?.(
          { getText: () => '01234565', getBarcodeFormat: () => BarcodeFormat.UPC_E },
          null,
          { stop: secondControlStop },
        );
      });
      expect(onDetected).toHaveBeenCalledTimes(1);
      expect(onDetected).toHaveBeenLastCalledWith('01234565', 'UPC_E');

      // Advance past cooldown and decode 01234565 as EAN_8 via ZXing Result.getBarcodeFormat()
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
      act(() => {
        rearCallback?.(
          { getText: () => '01234565', getBarcodeFormat: () => BarcodeFormat.EAN_8 },
          null,
          { stop: secondControlStop },
        );
      });
      nowSpy.mockRestore();

      expect(onDetected).toHaveBeenCalledTimes(2);
      expect(onDetected).toHaveBeenLastCalledWith('01234565', 'EAN_8');

      unmount();
      expect(secondControlStop).toHaveBeenCalled();
      expect(secondTrackStop).toHaveBeenCalled();
    });

    it('handles camera permission denial and unsupported mediaDevices gracefully', async () => {
      const onFallback = vi.fn();
      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
      Object.defineProperty(navigator, 'mediaDevices', {
        value: { getUserMedia: vi.fn() },
        configurable: true,
      });
      mockListVideoInputDevices.mockResolvedValueOnce([]);
      mockDecodeFromConstraints.mockRejectedValueOnce(
        Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }),
      );

      const { unmount } = renderWithIntl(
        <CameraBarcodeReader active onDetected={vi.fn()} onFallbackToManual={onFallback} />,
      );

      fireEvent.click(screen.getByTestId('camera-start-button'));

      await waitFor(() => {
        expect(screen.getByTestId('camera-barcode-error')).toHaveTextContent(
          /Izin kamera ditolak/i,
        );
      });

      fireEvent.click(screen.getByTestId('camera-fallback-manual'));
      expect(onFallback).toHaveBeenCalledTimes(1);
      unmount();

      // Unsupported device (no mediaDevices.getUserMedia)
      Object.defineProperty(navigator, 'mediaDevices', {
        value: undefined,
        configurable: true,
      });
      renderWithIntl(
        <CameraBarcodeReader active onDetected={vi.fn()} onFallbackToManual={onFallback} />,
      );
      fireEvent.click(screen.getByTestId('camera-start-button'));
      await waitFor(() => {
        expect(screen.getByTestId('camera-barcode-error')).toHaveTextContent(/tidak mendukung/i);
      });
    });
  });

  describe('6. BarcodeScannerDialog explicit disambiguation, unsupported AIM rejection & form safety', () => {
    it('requires explicit format selection for ambiguous 8-digit inputs and preserves canonical metadata', () => {
      const onScan = vi.fn();
      const onOpenChange = vi.fn();

      renderWithIntl(<BarcodeScannerDialog open onOpenChange={onOpenChange} onScan={onScan} />);

      const input = screen.getByTestId('barcode-scanner-input');
      const applyBtn = screen.getByTestId('barcode-scanner-apply');

      fireEvent.change(input, { target: { value: '01234565' } });
      expect(screen.getByTestId('barcode-ambiguous-format-box')).toBeInTheDocument();
      expect(applyBtn).toBeDisabled();

      fireEvent.change(screen.getByTestId('barcode-ambiguous-format-select'), {
        target: { value: 'UPC_E' },
      });
      expect(applyBtn).not.toBeDisabled();
      fireEvent.click(applyBtn);

      expect(onScan).toHaveBeenCalledWith(
        '01234565',
        expect.objectContaining({
          value: '01234565',
          source: 'manual',
          format: 'UPC_E',
          ambiguous: false,
          canonicalKey: 'GTIN13:0012345000065',
        }),
      );
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });

    it('rejects unsupported AIM identifiers (e.g. ]C1 GS1-128) cleanly inside the dialog', () => {
      const onScan = vi.fn();
      renderWithIntl(<BarcodeScannerDialog open onOpenChange={vi.fn()} onScan={onScan} />);

      fireEvent.change(screen.getByTestId('barcode-scanner-input'), {
        target: { value: ']C1010899123456784' },
      });
      fireEvent.click(screen.getByTestId('barcode-scanner-apply'));

      expect(onScan).not.toHaveBeenCalled();
      expect(screen.getByRole('alert')).toHaveTextContent(/\]C1/);
    });

    it('preserves leading zeros and never propagates submit to parent forms', () => {
      const onParentSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
      const onScan = vi.fn();
      const onOpenChange = vi.fn();

      renderWithIntl(
        <form onSubmit={onParentSubmit}>
          <BarcodeScannerDialog open onOpenChange={onOpenChange} onScan={onScan} />
        </form>,
      );

      fireEvent.change(screen.getByTestId('barcode-scanner-input'), {
        target: { value: '000998877' },
      });
      fireEvent.click(screen.getByTestId('barcode-scanner-apply'));

      expect(onScan).toHaveBeenCalledWith(
        '000998877',
        expect.objectContaining({
          value: '000998877',
          format: 'CODE_128',
          ambiguous: false,
          canonicalKey: 'CODE_128:000998877',
        }),
      );
      expect(onParentSubmit).not.toHaveBeenCalled();
    });

    it('persisting contexts require an explicit symbology for a numeric payload valid under several symbologies', () => {
      const onScan = vi.fn();
      renderWithIntl(
        <BarcodeScannerDialog open onOpenChange={vi.fn()} onScan={onScan} requireSymbologyChoice />,
      );

      // 4006381333931 is a valid EAN-13 AND a legitimate numeric Code 128 payload
      fireEvent.change(screen.getByTestId('barcode-scanner-input'), {
        target: { value: '4006381333931' },
      });
      expect(screen.getByTestId('barcode-ambiguous-format-box')).toBeInTheDocument();
      expect(screen.getByTestId('barcode-scanner-apply')).toBeDisabled();

      const options = Array.from(
        screen.getByTestId('barcode-ambiguous-format-select').querySelectorAll('option'),
      ).map((o) => o.getAttribute('value'));
      expect(options).toEqual(['', 'EAN_13', 'CODE_128']);

      fireEvent.change(screen.getByTestId('barcode-ambiguous-format-select'), {
        target: { value: 'CODE_128' },
      });
      fireEvent.click(screen.getByTestId('barcode-scanner-apply'));

      expect(onScan).toHaveBeenCalledWith(
        '4006381333931',
        expect.objectContaining({
          format: 'CODE_128',
          typed: true,
          ambiguous: false,
          canonicalKey: 'CODE_128:4006381333931',
        }),
      );
    });

    it('lookup contexts do not force a choice and mark the guessed format as untyped', () => {
      const onScan = vi.fn();
      renderWithIntl(<BarcodeScannerDialog open onOpenChange={vi.fn()} onScan={onScan} />);

      fireEvent.change(screen.getByTestId('barcode-scanner-input'), {
        target: { value: '4006381333931' },
      });
      expect(screen.queryByTestId('barcode-ambiguous-format-box')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('barcode-scanner-apply'));

      // `format` is only a display guess; `typed: false` stops it being used as an identity
      expect(onScan).toHaveBeenCalledWith(
        '4006381333931',
        expect.objectContaining({ format: 'EAN_13', typed: false }),
      );
    });

    it('does not ask for a choice when a supported AIM prefix already states the symbology', () => {
      const onScan = vi.fn();
      renderWithIntl(
        <BarcodeScannerDialog open onOpenChange={vi.fn()} onScan={onScan} requireSymbologyChoice />,
      );

      fireEvent.change(screen.getByTestId('barcode-scanner-input'), {
        target: { value: ']C04006381333931' },
      });
      expect(screen.queryByTestId('barcode-ambiguous-format-box')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('barcode-scanner-apply'));

      expect(onScan).toHaveBeenCalledWith(
        '4006381333931',
        expect.objectContaining({ format: 'CODE_128', typed: true, aimIdentifier: ']C0' }),
      );
    });

    it('shows a distinct message for each failure class instead of a generic one', () => {
      renderWithIntl(<BarcodeScannerDialog open onOpenChange={vi.fn()} onScan={vi.fn()} />);
      const input = screen.getByTestId('barcode-scanner-input');

      // ]E0 must carry 13 digits
      fireEvent.change(input, { target: { value: ']E001234565' } });
      fireEvent.click(screen.getByTestId('barcode-scanner-apply'));
      const aimPayloadMessage = screen.getByRole('alert').textContent;
      expect(aimPayloadMessage).toMatch(/\]E0/);

      // Unsupported identifier produces a different message
      fireEvent.change(input, { target: { value: ']C2ABC123' } });
      fireEvent.click(screen.getByTestId('barcode-scanner-apply'));
      const unsupportedMessage = screen.getByRole('alert').textContent;
      expect(unsupportedMessage).toMatch(/\]C2/);
      expect(unsupportedMessage).not.toBe(aimPayloadMessage);
    });
  });
});
