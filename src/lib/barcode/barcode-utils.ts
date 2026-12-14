import type { BarcodeLookupContext, BarcodeMatchedDetails } from '@/lib/barcode/lookup-details';

/**
 * `EAN_UPC` is the FAMILY-level symbology of an AIM `]E0` packet: a 13-digit GTIN whose original
 * symbol (EAN-13, UPC-A or UPC-E) the identifier does not establish. It is only ever produced from
 * a `]E0` prefix; the specific members come from the camera decoder or an explicit user choice.
 */
export const SUPPORTED_BARCODE_FORMATS = [
  'EAN_13',
  'EAN_8',
  'UPC_A',
  'UPC_E',
  'CODE_128',
  'EAN_UPC',
] as const;

export type SupportedBarcodeFormat = (typeof SUPPORTED_BARCODE_FORMATS)[number];

export type StoredBarcodeSymbology = SupportedBarcodeFormat | 'UNKNOWN';

/** Human-readable symbology names, shared by every barcode surface. */
export const BARCODE_SYMBOLOGY_LABELS: Record<SupportedBarcodeFormat, string> = {
  EAN_13: 'EAN-13',
  EAN_8: 'EAN-8',
  UPC_A: 'UPC-A',
  UPC_E: 'UPC-E',
  CODE_128: 'Code 128',
  EAN_UPC: 'EAN/UPC (13-digit)',
};

export type BarcodeScanSource = 'camera' | 'hid' | 'manual';

export type BarcodeClassification = SupportedBarcodeFormat | 'AMBIGUOUS_EAN8_UPCE';

export interface BarcodeScanMetadata {
  value: string;
  source: BarcodeScanSource;
  format: BarcodeClassification;
  possibleFormats: SupportedBarcodeFormat[];
  ambiguous: boolean;
  aimIdentifier?: string;
  canonicalKey?: string | null;
  /**
   * True ONLY when `format` was established by an authority: a supported AIM identifier or an
   * explicit user choice. A camera scan is always authoritative (decoder-reported). When absent or
   * false, `format` is just the parser's best guess for display and must NEVER be used as identity.
   */
  typed?: boolean;
}

/**
 * The symbology the scanner/user actually established, or `null` when none was (untyped input,
 * or an unresolved 8-digit ambiguity). This is the only sanctioned way to read a symbology from
 * scan metadata for lookup or persistence.
 */
export function getAuthoritativeSymbology(
  metadata: BarcodeScanMetadata | null | undefined,
): SupportedBarcodeFormat | null {
  if (!metadata || metadata.ambiguous || metadata.format === 'AMBIGUOUS_EAN8_UPCE') {
    return null;
  }
  return metadata.source === 'camera' || metadata.typed === true ? metadata.format : null;
}

export interface ParsedAimPrefix {
  value: string;
  aimIdentifier?: string;
  /**
   * Authoritative symbology ONLY when ISO/IEC 15424 & GS1 General Specifications
   * uniquely establish the format from the identifier + payload structure:
   * - `]E4` + 8 digits   -> `EAN_8`
   * - `]E0` + 13 digits  -> `EAN_UPC` (family level: EAN-13, UPC-A and UPC-E all arrive as this one
   *                         13-digit packet, so the AIM prefix cannot say which one it was)
   * - `]C0` + non-empty  -> `CODE_128`
   */
  symbologyHint?: SupportedBarcodeFormat;
  /** True when the prefix is an ISO/IEC 15424 AIM identifier whose semantics are not supported (e.g. `]C1` GS1-128, `]C2`, `]C4` ISBT 128, `]E1`..`]E3` add-ons, 2D/other symbologies). */
  unsupportedAim?: boolean;
  /** True when a supported AIM identifier (`]E0`, `]E4`, `]C0`) carries a payload violating its standard format/length. */
  invalidAimPayload?: boolean;
  /** Machine-readable diagnostic tag when `unsupportedAim` is true. */
  unsupportedReason?: string;
}

export const MAX_BARCODE_LENGTH = 128;
export const DEFAULT_SCAN_COOLDOWN_MS = 1200;

/**
 * Normalizes raw scanner or keyboard-wedge input strictly as a string:
 * - Strips ASCII control characters (0x00–0x1F, 0x7F)
 * - Trims surrounding whitespace
 * - NEVER parses as Number, preserving all leading zeros (e.g. `00123456`, `0899123456784`).
 */
export function normalizeBarcodeInput(raw: string): string {
  return raw.replace(/[\u0000-\u001F\u007F]/g, '').trim();
}

const AIM_PREFIX_REGEX = /^\]([A-Za-z])([0-9A-Za-z])/;

/**
 * Parses ISO/IEC 15424 / GS1 General Specifications AIM Symbology Identifiers
 * emitted by configured USB/Bluetooth HID scanners (`]cm` prefix).
 *
 * Standard transmission only; no scanner-specific profile exists. A scanner that emits a
 * non-standard payload needs an explicit, documented profile added later; standard parsing is
 * never weakened globally. Add-on data is NEVER stripped or discarded: any identifier that
 * carries it is rejected whole.
 *
 * | Identifier | Meaning                                            | Handling                         |
 * | ---------- | -------------------------------------------------- | -------------------------------- |
 * | `]E0`      | EAN-13 / UPC-A / UPC-E, 13 digits, no add-on       | supported -> `EAN_UPC` (family)  |
 * | `]E1`      | two-digit EAN/UPC add-on (supplement only)         | rejected `EAN_UPC_ADDON_2`       |
 * | `]E2`      | five-digit EAN/UPC add-on (supplement only)        | rejected `EAN_UPC_ADDON_5`       |
 * | `]E3`      | EAN-13 / UPC-A / UPC-E WITH add-on (15 or 18 digits) | rejected `EAN_UPC_WITH_ADDON`  |
 * | `]E4`      | EAN-8, 8 digits                                    | supported -> `EAN_8`             |
 * | `]C0`      | standard Code 128                                  | supported -> `CODE_128`          |
 * | `]C1`      | GS1-128 (FNC1 in first position)                   | rejected `GS1_128`               |
 * | `]C2`      | Code 128 with FNC1 in second position              | rejected `CODE_128_FNC1_SECOND_POSITION` |
 * | `]C4`      | ISBT-128                                           | rejected `ISBT_128`              |
 *
 * `]E0` + anything other than exactly 13 digits (12, 8, 15, 18, non-digits...) is a malformed
 * payload (`invalidAimPayload`); it is never reinterpreted as UPC-A / UPC-E / EAN-8 / add-on data.
 * `]E4` + anything other than exactly 8 digits is likewise malformed.
 *
 * Sources: the GS1 General Specifications symbology-identifier table (via a GS1 change
 * notification) for `]E0`, `]E3` and `]E4`; vendor AIM identifier tables (Zebra, NCR, Honeywell)
 * for `]E1`, `]E2` and `]C2`; vendor tables and the project owner's specification for `]C4`. The
 * ISO/IEC 15424 text itself was not available to verify `]E1`, `]E2` and `]C4`; because all three
 * are rejected, only their diagnostic label depends on that.
 */
export function parseAimSymbologyPrefix(raw: string): ParsedAimPrefix {
  const cleaned = normalizeBarcodeInput(raw);
  if (!cleaned.startsWith(']')) {
    return { value: cleaned };
  }

  const match = AIM_PREFIX_REGEX.exec(cleaned);
  if (!match) {
    return { value: cleaned };
  }

  const prefix = cleaned.slice(0, 3);
  const payload = cleaned.slice(3);

  if (prefix === ']E4') {
    if (/^\d{8}$/.test(payload)) {
      return { value: payload, aimIdentifier: prefix, symbologyHint: 'EAN_8' };
    }
    return { value: payload, aimIdentifier: prefix, invalidAimPayload: true };
  }

  if (prefix === ']E0') {
    if (/^\d{13}$/.test(payload)) {
      return { value: payload, aimIdentifier: prefix, symbologyHint: 'EAN_UPC' };
    }
    return { value: payload, aimIdentifier: prefix, invalidAimPayload: true };
  }

  if (prefix === ']C0') {
    if (payload.length > 0) {
      return { value: payload, aimIdentifier: prefix, symbologyHint: 'CODE_128' };
    }
    return { value: '', aimIdentifier: prefix, invalidAimPayload: true };
  }

  if (prefix === ']C1') {
    return {
      value: cleaned,
      aimIdentifier: prefix,
      unsupportedAim: true,
      unsupportedReason: 'GS1_128',
    };
  }

  if (prefix === ']C2') {
    return {
      value: cleaned,
      aimIdentifier: prefix,
      unsupportedAim: true,
      unsupportedReason: 'CODE_128_FNC1_SECOND_POSITION',
    };
  }

  if (prefix === ']C4') {
    return {
      value: cleaned,
      aimIdentifier: prefix,
      unsupportedAim: true,
      unsupportedReason: 'ISBT_128',
    };
  }

  // Add-on data is never stripped or dropped: the whole scan is rejected.
  if (prefix === ']E1' || prefix === ']E2' || prefix === ']E3') {
    return {
      value: cleaned,
      aimIdentifier: prefix,
      unsupportedAim: true,
      unsupportedReason:
        prefix === ']E1'
          ? 'EAN_UPC_ADDON_2'
          : prefix === ']E2'
            ? 'EAN_UPC_ADDON_5'
            : 'EAN_UPC_WITH_ADDON',
    };
  }

  return {
    value: cleaned,
    aimIdentifier: prefix,
    unsupportedAim: true,
    unsupportedReason: 'UNSUPPORTED_AIM_SYMBOLOGY',
  };
}

/**
 * Verifies the standard GS1 Modulo-10 check digit for EAN-13, EAN-8, and UPC-A numeric strings.
 */
export function hasValidGs1CheckDigit(digits: string): boolean {
  if (!/^\d+$/.test(digits) || digits.length < 2) {
    return false;
  }
  const body = digits.slice(0, -1);
  const expectedCheck = Number(digits[digits.length - 1]);
  let sum = 0;

  // GS1 weights alternate 3 and 1 starting from the rightmost data digit (index body.length - 1).
  for (let i = 0; i < body.length; i += 1) {
    const digit = Number(body[body.length - 1 - i]);
    sum += i % 2 === 0 ? digit * 3 : digit;
  }

  const computedCheck = (10 - (sum % 10)) % 10;
  return computedCheck === expectedCheck;
}

/**
 * Expands a 6-digit or 8-digit GS1 UPC-E barcode into its equivalent 11-digit GTIN-12/UPC-A
 * data body (excluding check digit) across all four GS1 zero-suppression rules (Section 5.2.2.4.2):
 * - X6 = 0, 1, or 2       -> N + X1 X2 X6 + 0000 + X3 X4 X5
 * - X6 = 3                -> N + X1 X2 X3 + 00000 + X4 X5 (rejects X3 in {0, 1, 2})
 * - X6 = 4                -> N + X1 X2 X3 X4 + 00000 + X5
 * - X6 = 5, 6, 7, 8, or 9 -> N + X1 X2 X3 X4 X5 + 0000 + X6
 *
 * Returns `null` when the number system or GS1 zero-suppression constraints are invalid.
 */
export function expandUpcEToUpcABody(upcE: string): string | null {
  if (!/^\d+$/.test(upcE)) {
    return null;
  }

  let numberSystem = '0';
  let sixDigits = '';

  if (upcE.length === 8) {
    numberSystem = upcE[0] ?? '0';
    if (numberSystem !== '0' && numberSystem !== '1') {
      return null;
    }
    sixDigits = upcE.slice(1, 7);
  } else if (upcE.length === 6) {
    sixDigits = upcE;
  } else {
    return null;
  }

  const x1 = sixDigits[0];
  const x2 = sixDigits[1];
  const x3 = sixDigits[2];
  const x4 = sixDigits[3];
  const x5 = sixDigits[4];
  const x6 = sixDigits[5];

  if (!x1 || !x2 || !x3 || !x4 || !x5 || !x6) {
    return null;
  }

  if (x6 === '0' || x6 === '1' || x6 === '2') {
    return `${numberSystem}${x1}${x2}${x6}0000${x3}${x4}${x5}`;
  }
  if (x6 === '3') {
    // Per GS1 zero-suppression rules, X3 cannot be 0, 1, or 2 in the X6=3 branch
    if (x3 === '0' || x3 === '1' || x3 === '2') {
      return null;
    }
    return `${numberSystem}${x1}${x2}${x3}00000${x4}${x5}`;
  }
  if (x6 === '4') {
    return `${numberSystem}${x1}${x2}${x3}${x4}00000${x5}`;
  }
  // X6 = 5, 6, 7, 8, or 9
  return `${numberSystem}${x1}${x2}${x3}${x4}${x5}0000${x6}`;
}

/**
 * Validates an 8-digit UPC-E barcode (number system 0 or 1 + 6 suppressed digits + GS1 check digit)
 * by expanding to its equivalent 12-digit UPC-A representation and verifying the Modulo-10 check digit.
 */
export function isValidUpcE8(digits: string): boolean {
  if (!/^\d{8}$/.test(digits)) {
    return false;
  }
  const expandedBody = expandUpcEToUpcABody(digits);
  if (!expandedBody) {
    return false;
  }
  return hasValidGs1CheckDigit(`${expandedBody}${digits[7]}`);
}

/**
 * Computes the authoritative canonical identity key for a `(barcode, symbology)` pair,
 * mirroring PostgreSQL's `private.compute_barcode_canonical_key(TEXT, TEXT)`:
 * - `EAN_13`   -> `GTIN13:<13 digits>`
 * - `UPC_A`    -> `GTIN13:0<12 digits>`
 * - `UPC_E`    -> `GTIN13:0<expanded 12 digits>`
 * - `EAN_8`    -> `EAN_8:<8 digits>`
 * - `CODE_128` -> `CODE_128:<barcode>`
 * - `UNKNOWN`  -> `UNKNOWN:<barcode>`
 *
 * Returns `null` when the barcode does not validly conform to the specified symbology.
 */
export function computeBarcodeCanonicalKey(
  rawBarcode: string,
  symbology: StoredBarcodeSymbology,
): string | null {
  const normalized = normalizeBarcodeInput(rawBarcode);
  if (!normalized || normalized.length > MAX_BARCODE_LENGTH) {
    return null;
  }

  switch (symbology) {
    case 'EAN_13':
      return /^\d{13}$/.test(normalized) && hasValidGs1CheckDigit(normalized)
        ? `GTIN13:${normalized}`
        : null;
    case 'EAN_UPC':
      // Family-level `]E0` payload: the 13-digit GTIN itself, identical to EAN_13/UPC_A/UPC_E.
      return /^\d{13}$/.test(normalized) && hasValidGs1CheckDigit(normalized)
        ? `GTIN13:${normalized}`
        : null;
    case 'UPC_A':
      return /^\d{12}$/.test(normalized) && hasValidGs1CheckDigit(normalized)
        ? `GTIN13:0${normalized}`
        : null;
    case 'UPC_E': {
      if (!isValidUpcE8(normalized)) {
        return null;
      }
      const expandedBody = expandUpcEToUpcABody(normalized);
      if (!expandedBody) {
        return null;
      }
      return `GTIN13:0${expandedBody}${normalized[7]}`;
    }
    case 'EAN_8':
      return /^\d{8}$/.test(normalized) && hasValidGs1CheckDigit(normalized)
        ? `EAN_8:${normalized}`
        : null;
    case 'CODE_128':
      return /^[\x20-\x7E]+$/.test(normalized) ? `CODE_128:${normalized}` : null;
    case 'UNKNOWN':
      return `UNKNOWN:${normalized}`;
  }
}

export interface BarcodeValidationOptions {
  source?: BarcodeScanSource;
  symbologyHint?: SupportedBarcodeFormat | null;
}

export type BarcodeValidationErrorReason =
  | 'empty'
  | 'too_long'
  | 'invalid_characters'
  | 'invalid_length'
  | 'invalid_check_digit'
  | 'invalid_structure'
  | 'symbology_conflict'
  | 'unsupported_aim_identifier'
  | 'invalid_aim_payload';

/** Maps a validation failure to its i18n key so every surface reports the same distinct cause. */
export function getBarcodeReasonMessageKey(
  reason: BarcodeValidationErrorReason | null | undefined,
): string {
  switch (reason) {
    case 'unsupported_aim_identifier':
      return 'barcode.errorUnsupportedAim';
    case 'invalid_aim_payload':
      return 'barcode.errorInvalidAimPayload';
    case 'invalid_check_digit':
      return 'barcode.errorInvalidCheckDigit';
    case 'invalid_length':
      return 'barcode.errorInvalidLength';
    case 'invalid_structure':
      return 'barcode.errorInvalidStructure';
    case 'symbology_conflict':
      return 'barcode.errorSymbologyConflict';
    case 'too_long':
      return 'barcode.errorTooLong';
    case 'invalid_characters':
      return 'barcode.errorInvalidChars';
    default:
      return 'barcode.errorEmpty';
  }
}

export interface BarcodeValidationResult {
  valid: boolean;
  normalized: string;
  format: BarcodeClassification | null;
  possibleFormats: SupportedBarcodeFormat[];
  ambiguous: boolean;
  aimIdentifier?: string;
  canonicalKey?: string | null;
  unsupportedReason?: string;
  reason?: BarcodeValidationErrorReason;
}

const GTIN_FORMAT_LENGTH = { EAN_13: 13, EAN_UPC: 13, UPC_A: 12, EAN_8: 8, UPC_E: 8 } as const;

/**
 * Explains why `normalized` is not a valid payload for an explicitly claimed symbology
 * (scanner-reported, AIM-implied or user-selected). Returns `null` when it is valid.
 */
function explicitSymbologyFailure(
  normalized: string,
  format: SupportedBarcodeFormat,
): BarcodeValidationErrorReason | null {
  if (format === 'CODE_128') {
    return normalized.length >= 1 &&
      normalized.length <= MAX_BARCODE_LENGTH &&
      /^[\x20-\x7E]+$/.test(normalized)
      ? null
      : 'invalid_characters';
  }
  if (!/^\d+$/.test(normalized)) {
    return 'invalid_characters';
  }
  if (normalized.length !== GTIN_FORMAT_LENGTH[format]) {
    return 'invalid_length';
  }
  if (format === 'UPC_E') {
    if (!expandUpcEToUpcABody(normalized)) {
      return 'invalid_structure';
    }
    return isValidUpcE8(normalized) ? null : 'invalid_check_digit';
  }
  return hasValidGs1CheckDigit(normalized) ? null : 'invalid_check_digit';
}

/**
 * Every symbology a payload could legitimately be, WITHOUT choosing one. Digit strings that
 * satisfy a GTIN layout are also valid Code 128 payloads, so Code 128 is always a candidate for
 * printable ASCII. Used for explicit-choice prompts and for untyped candidate lookup.
 */
export function getIdentityCandidates(rawNormalized: string): SupportedBarcodeFormat[] {
  const normalized = normalizeBarcodeInput(rawNormalized);
  const candidates: SupportedBarcodeFormat[] = [];
  if (/^\d{13}$/.test(normalized) && hasValidGs1CheckDigit(normalized)) candidates.push('EAN_13');
  if (/^\d{12}$/.test(normalized) && hasValidGs1CheckDigit(normalized)) candidates.push('UPC_A');
  if (/^\d{8}$/.test(normalized)) {
    if (hasValidGs1CheckDigit(normalized)) candidates.push('EAN_8');
    if (isValidUpcE8(normalized)) candidates.push('UPC_E');
  }
  if (
    normalized.length >= 1 &&
    normalized.length <= MAX_BARCODE_LENGTH &&
    /^[\x20-\x7E]+$/.test(normalized)
  ) {
    candidates.push('CODE_128');
  }
  return candidates;
}

/** True when persisting this payload needs the user to state its symbology explicitly. */
export function requiresExplicitSymbologyChoice(rawNormalized: string): boolean {
  return getIdentityCandidates(rawNormalized).length > 1;
}

/**
 * Pure string zero-padding aliases between 12-digit and 13-digit payloads (mirrors
 * `private.barcode_legacy_aliases`). Performs NO symbology or check-digit inference.
 */
export function barcodeLegacyAliases(barcode: string): string[] {
  if (/^\d{12}$/.test(barcode)) return [barcode, `0${barcode}`];
  if (/^0\d{12}$/.test(barcode)) return [barcode, barcode.slice(1)];
  return [barcode];
}

/**
 * Classifies and validates a barcode string against StockWise's 5 supported retail formats:
 * EAN-13, EAN-8, UPC-A, UPC-E, and Code 128 (printable ASCII 0x20..0x7E).
 *
 * Source-aware rules:
 * - Preserves leading zeros strictly as strings.
 * - Parses ISO/IEC 15424 AIM symbology prefixes on `hid` / `manual` inputs and explicitly
 *   rejects unsupported identifiers (`]C1` GS1-128, `]C2`, `]C4`, add-ons) and malformed payloads
 *   (`]E0` must carry exactly 13 digits, `]E4` exactly 8).
 * - Uses authoritative decoder/AIM/user symbology hints when present (`Result.getBarcodeFormat()`,
 *   `]E4`, `]C0`, or explicit UI selection). A user hint that contradicts a scanner-reported
 *   symbology is rejected (`symbology_conflict`), never silently applied.
 * - NEVER infers `UPC_E` merely because an untyped 8-digit string passes a UPC-E check-digit
 *   calculation: `01234565` (valid as both EAN-8 & UPC-E) is flagged `ambiguous: true`.
 * - The returned `format` for untyped digit strings is only the best DISPLAY/PERSISTENCE guess. It
 *   is not an identity: lookup uses `getIdentityCandidates`, and persistence requires an explicit
 *   choice when more than one symbology is possible (`requiresExplicitSymbologyChoice`).
 */
export function validateBarcodeFormat(
  raw: string,
  options: BarcodeValidationOptions = {},
): BarcodeValidationResult {
  const aimParsed: ParsedAimPrefix =
    options.source === 'hid' || options.source === 'manual'
      ? parseAimSymbologyPrefix(raw)
      : { value: normalizeBarcodeInput(raw) };

  if (aimParsed.unsupportedAim) {
    return {
      valid: false,
      normalized: aimParsed.value,
      format: null,
      possibleFormats: [],
      ambiguous: false,
      aimIdentifier: aimParsed.aimIdentifier,
      unsupportedReason: aimParsed.unsupportedReason,
      reason: 'unsupported_aim_identifier',
    };
  }

  if (aimParsed.invalidAimPayload) {
    return {
      valid: false,
      normalized: aimParsed.value,
      format: null,
      possibleFormats: [],
      ambiguous: false,
      aimIdentifier: aimParsed.aimIdentifier,
      reason: 'invalid_aim_payload',
    };
  }

  const normalized = aimParsed.value;
  const effectiveHint = options.symbologyHint ?? aimParsed.symbologyHint ?? null;

  if (!normalized) {
    return {
      valid: false,
      normalized: '',
      format: null,
      possibleFormats: [],
      ambiguous: false,
      reason: 'empty',
    };
  }
  if (normalized.length > MAX_BARCODE_LENGTH) {
    return {
      valid: false,
      normalized,
      format: null,
      possibleFormats: [],
      ambiguous: false,
      reason: 'too_long',
    };
  }
  // Code 128 supports printable ASCII characters (0x20..0x7E)
  if (!/^[\x20-\x7E]+$/.test(normalized)) {
    return {
      valid: false,
      normalized,
      format: null,
      possibleFormats: [],
      ambiguous: false,
      reason: 'invalid_characters',
    };
  }

  // A scanner-provided symbology can never be silently overridden by an incompatible manual choice.
  const scannerClaim = aimParsed.symbologyHint ?? null;
  if (options.symbologyHint && scannerClaim && options.symbologyHint !== scannerClaim) {
    return {
      valid: false,
      normalized,
      format: null,
      possibleFormats: [],
      ambiguous: false,
      ...(aimParsed.aimIdentifier ? { aimIdentifier: aimParsed.aimIdentifier } : {}),
      reason: 'symbology_conflict',
    };
  }

  // Authoritative symbology hint (from ZXing camera decoder, supported AIM prefix, or explicit UI choice)
  if (effectiveHint) {
    const failure = explicitSymbologyFailure(normalized, effectiveHint);
    if (failure) {
      return {
        valid: false,
        normalized,
        format: null,
        possibleFormats: [],
        ambiguous: false,
        ...(aimParsed.aimIdentifier ? { aimIdentifier: aimParsed.aimIdentifier } : {}),
        reason: failure,
      };
    }
    return {
      valid: true,
      normalized,
      format: effectiveHint,
      possibleFormats: [effectiveHint],
      ambiguous: false,
      canonicalKey: computeBarcodeCanonicalKey(normalized, effectiveHint),
      ...(aimParsed.aimIdentifier ? { aimIdentifier: aimParsed.aimIdentifier } : {}),
    };
  }

  if (/^\d{13}$/.test(normalized) && hasValidGs1CheckDigit(normalized)) {
    return {
      valid: true,
      normalized,
      format: 'EAN_13',
      possibleFormats: ['EAN_13'],
      ambiguous: false,
      canonicalKey: computeBarcodeCanonicalKey(normalized, 'EAN_13'),
    };
  }

  if (/^\d{12}$/.test(normalized) && hasValidGs1CheckDigit(normalized)) {
    return {
      valid: true,
      normalized,
      format: 'UPC_A',
      possibleFormats: ['UPC_A'],
      ambiguous: false,
      canonicalKey: computeBarcodeCanonicalKey(normalized, 'UPC_A'),
    };
  }

  if (/^\d{8}$/.test(normalized)) {
    const validEan8 = hasValidGs1CheckDigit(normalized);
    const validUpcE = isValidUpcE8(normalized);

    if (validEan8 && validUpcE) {
      return {
        valid: true,
        normalized,
        format: 'AMBIGUOUS_EAN8_UPCE',
        possibleFormats: ['EAN_8', 'UPC_E'],
        ambiguous: true,
        canonicalKey: null,
      };
    }
    if (validUpcE) {
      // Never infer UPC-E merely because an untyped 8-digit string passes a check-digit calculation;
      // it could be UPC-E or an arbitrary 8-digit Code 128 label.
      return {
        valid: true,
        normalized,
        format: 'AMBIGUOUS_EAN8_UPCE',
        possibleFormats: ['UPC_E', 'CODE_128'],
        ambiguous: true,
        canonicalKey: null,
      };
    }
    if (validEan8) {
      return {
        valid: true,
        normalized,
        format: 'EAN_8',
        possibleFormats: ['EAN_8'],
        ambiguous: false,
        canonicalKey: computeBarcodeCanonicalKey(normalized, 'EAN_8'),
      };
    }
  }

  return {
    valid: true,
    normalized,
    format: 'CODE_128',
    possibleFormats: ['CODE_128'],
    ambiguous: false,
    canonicalKey: computeBarcodeCanonicalKey(normalized, 'CODE_128'),
  };
}

export interface ProductBarcodeRecord {
  barcode: string;
  symbology?: StoredBarcodeSymbology | null;
  canonicalKey?: string | null;
}

export interface BarcodeSearchableProduct {
  id: string;
  barcodes: readonly string[];
  barcodeEntries?: readonly ProductBarcodeRecord[];
}

export type BarcodeLookupResult<T extends BarcodeSearchableProduct> =
  | {
      status: 'invalid';
      normalized: string;
      reason?: BarcodeValidationErrorReason;
      aimIdentifier?: string;
    }
  | {
      /** Untyped input matched products under DIFFERENT identities; the user must choose. */
      status: 'ambiguous';
      normalized: string;
      possibleFormats: SupportedBarcodeFormat[];
      matches: T[];
      aimIdentifier?: string;
    }
  | { status: 'not_found'; normalized: string }
  /** The same identity is held by several products; the user must choose. Never auto-selected. */
  | { status: 'duplicate'; normalized: string; matches: T[] }
  | {
      status: 'matched';
      normalized: string;
      product: T;
      matchedBarcode: string;
      matchedSymbology?: StoredBarcodeSymbology;
    };

interface StoredEntry {
  barcode: string;
  symbology: StoredBarcodeSymbology;
  canonicalKey: string;
}

function resolveStoredEntries(product: BarcodeSearchableProduct): StoredEntry[] {
  if (product.barcodeEntries && product.barcodeEntries.length > 0) {
    return product.barcodeEntries
      .map((entry) => {
        const normalized = normalizeBarcodeInput(entry.barcode);
        const symbology: StoredBarcodeSymbology = entry.symbology ?? 'UNKNOWN';
        const canonicalKey =
          entry.canonicalKey ??
          computeBarcodeCanonicalKey(normalized, symbology) ??
          `UNKNOWN:${normalized}`;
        return { barcode: normalized, symbology, canonicalKey };
      })
      .filter((entry) => entry.barcode.length > 0);
  }

  // Callers that only supply raw strings carry NO symbology information. They are legacy
  // `UNKNOWN` entries: symbology is never inferred from digit count or check digit.
  return product.barcodes
    .map((bc) => normalizeBarcodeInput(bc))
    .filter((barcode) => barcode.length > 0)
    .map((barcode) => ({
      barcode,
      symbology: 'UNKNOWN' as const,
      canonicalKey: `UNKNOWN:${barcode}`,
    }));
}

/** Raw payload forms an untyped legacy (`UNKNOWN`) row may legitimately share with this scan. */
function legacyRawForms(target: string, identityKeys: readonly string[]): Set<string> {
  const forms = new Set<string>(barcodeLegacyAliases(target));
  for (const key of identityKeys) {
    if (key.startsWith('GTIN13:')) {
      for (const form of barcodeLegacyAliases(key.slice('GTIN13:'.length))) forms.add(form);
    }
  }
  return forms;
}

/**
 * What a scan needs from the database: the identity keys and legacy raw payloads it could match.
 * Computed purely from the scan, so the same plan drives the server-side indexed query and the
 * local matching below.
 */
export interface BarcodeLookupPlan {
  normalized: string;
  /** True when a camera decoder, supported AIM prefix or explicit user choice fixed the symbology. */
  typed: boolean;
  possibleFormats: SupportedBarcodeFormat[];
  aimIdentifier?: string;
  /** `canonical_key` values to match (one when typed; every legitimate identity when untyped). */
  identityKeys: string[];
  /** Raw payloads a legacy `UNKNOWN` row may share with this scan (exact + 12/13-digit aliases). */
  legacyRawForms: string[];
}

export type BarcodeLookupPlanResult =
  | {
      status: 'invalid';
      normalized: string;
      reason?: BarcodeValidationErrorReason;
      aimIdentifier?: string;
    }
  | { status: 'plan'; plan: BarcodeLookupPlan };

/**
 * Candidate policy:
 * - Typed input (camera decoder format, supported AIM prefix, or explicit user choice) is looked up
 *   by exactly ONE identity key. `]E0` + 13 digits is `EAN_UPC` and resolves by its GTIN-13.
 * - Untyped input evaluates EVERY legitimate identity (`getIdentityCandidates`), including Code 128
 *   for digit strings, so a numeric Code 128 payload that also happens to pass a GTIN check digit
 *   is still found.
 * - Persisted `UNKNOWN` (legacy) rows match only by exact raw payload or pure 12/13-digit
 *   zero-padding aliases. They are never promoted to a symbology and never outrank a typed match.
 * - Matching is EXACT and CASE-SENSITIVE for every symbology: Code 128 distinguishes `StockWise01`
 *   from `stockwise01`, so there is no case-folding fallback anywhere.
 */
export function planBarcodeLookup(
  rawBarcode: string,
  metadata?: BarcodeScanMetadata | null,
): BarcodeLookupPlanResult {
  const explicitHint = getAuthoritativeSymbology(metadata);

  const validation = validateBarcodeFormat(rawBarcode, {
    source: metadata?.source ?? 'hid',
    symbologyHint: explicitHint,
  });

  if (!validation.valid || !validation.format) {
    return {
      status: 'invalid',
      normalized: validation.normalized,
      reason: validation.reason,
      ...(validation.aimIdentifier ? { aimIdentifier: validation.aimIdentifier } : {}),
    };
  }

  const target = validation.normalized;
  const typed = Boolean(explicitHint) || Boolean(validation.aimIdentifier);

  const identityKeys: string[] = [];
  if (typed && validation.format !== 'AMBIGUOUS_EAN8_UPCE') {
    const key = validation.canonicalKey ?? computeBarcodeCanonicalKey(target, validation.format);
    if (key) identityKeys.push(key);
  } else {
    for (const candidate of getIdentityCandidates(target)) {
      const key = computeBarcodeCanonicalKey(target, candidate);
      if (key && !identityKeys.includes(key)) identityKeys.push(key);
    }
  }

  return {
    status: 'plan',
    plan: {
      normalized: target,
      typed,
      possibleFormats: validation.possibleFormats,
      ...(validation.aimIdentifier ? { aimIdentifier: validation.aimIdentifier } : {}),
      identityKeys,
      legacyRawForms: [...legacyRawForms(target, identityKeys)],
    },
  };
}

/**
 * Outcome policy for a planned lookup against the products/barcodes it was matched with:
 * - exactly one product -> `matched` (typed entry preferred when a product has both);
 * - several products sharing one identity -> `duplicate`;
 * - several products under different identities -> `ambiguous` when the input was untyped,
 *   otherwise `duplicate`. Both require explicit user selection; nothing is auto-chosen;
 * - none -> `not_found`.
 */
export function resolveBarcodeLookupPlan<T extends BarcodeSearchableProduct>(
  products: readonly T[],
  plan: BarcodeLookupPlan,
): BarcodeLookupResult<T> {
  const target = plan.normalized;
  const identityKeySet = new Set(plan.identityKeys);
  const legacyForms = new Set(plan.legacyRawForms);

  const matches: Array<{ product: T; entry: StoredEntry }> = [];
  for (const product of products) {
    const entries = resolveStoredEntries(product);
    const typedHit = entries.find(
      (entry) => entry.symbology !== 'UNKNOWN' && identityKeySet.has(entry.canonicalKey),
    );
    const legacyHit = entries.find(
      (entry) => entry.symbology === 'UNKNOWN' && legacyForms.has(entry.barcode),
    );
    const hit = typedHit ?? legacyHit;
    if (hit) matches.push({ product, entry: hit });
  }

  if (matches.length === 0) {
    return { status: 'not_found', normalized: target };
  }

  const first = matches[0];
  if (matches.length === 1 && first) {
    return {
      status: 'matched',
      normalized: target,
      product: first.product,
      matchedBarcode: first.entry.barcode,
      matchedSymbology: first.entry.symbology,
    };
  }

  const matchedProducts = matches.map((m) => m.product);
  const distinctIdentities = new Set(matches.map((m) => m.entry.canonicalKey));
  if (!plan.typed && distinctIdentities.size > 1) {
    return {
      status: 'ambiguous',
      normalized: target,
      possibleFormats: plan.possibleFormats,
      matches: matchedProducts,
      ...(plan.aimIdentifier ? { aimIdentifier: plan.aimIdentifier } : {}),
    };
  }
  return { status: 'duplicate', normalized: target, matches: matchedProducts };
}

/** Resolves a scan against an in-memory product list (plan + resolve). */
export function resolveProductByBarcode<T extends BarcodeSearchableProduct>(
  products: readonly T[],
  rawBarcode: string,
  metadata?: BarcodeScanMetadata | null,
): BarcodeLookupResult<T> {
  const planned = planBarcodeLookup(rawBarcode, metadata);
  if (planned.status === 'invalid') {
    return planned;
  }
  return resolveBarcodeLookupPlan(products, planned.plan);
}

// ---------------------------------------------------------------------------------------------
// Server-side lookup contract (shared by the server action, its tests and the client components)
// ---------------------------------------------------------------------------------------------

/** One barcode row returned by `public.rpc_find_product_barcodes`, joined with its product. */
export interface BarcodeLookupRow {
  product_id: string;
  sku: string;
  name: string;
  barcode: string;
  symbology: string;
  canonical_key: string;
}

export interface BarcodeLookupMatch {
  productId: string;
  sku: string;
  name: string;
  barcode: string;
  symbology: StoredBarcodeSymbology;
}

/** Serializable result of resolving ONE scan in PostgreSQL. Products are referenced by id. */
export type BarcodeLookupResponse =
  | {
      status: 'invalid';
      normalized: string;
      reason?: BarcodeValidationErrorReason;
      aimIdentifier?: string;
    }
  | { status: 'not_found'; normalized: string }
  | {
      status: 'matched';
      normalized: string;
      match: BarcodeLookupMatch;
      /** Workflow-specific detail fetched server-side by the resolved product id. */
      details?: BarcodeMatchedDetails | null;
    }
  | { status: 'duplicate'; normalized: string; matches: BarcodeLookupMatch[] }
  | {
      status: 'ambiguous';
      normalized: string;
      possibleFormats: SupportedBarcodeFormat[];
      matches: BarcodeLookupMatch[];
      aimIdentifier?: string;
    };

/** Scan metadata as sent to the server; only the fields that influence identity. */
export interface BarcodeLookupInput {
  raw: string;
  /** The scanning workflow; selects the minimum product detail returned for a unique match. */
  context: BarcodeLookupContext;
  metadata?: {
    source: BarcodeScanSource;
    format: BarcodeClassification;
    ambiguous: boolean;
    typed?: boolean;
    aimIdentifier?: string;
  };
}

export function toBarcodeLookupInput(
  raw: string,
  metadata: BarcodeScanMetadata | null | undefined,
  context: BarcodeLookupContext,
): BarcodeLookupInput {
  return {
    raw,
    context,
    ...(metadata
      ? {
          metadata: {
            source: metadata.source,
            format: metadata.format,
            ambiguous: metadata.ambiguous,
            ...(metadata.typed !== undefined ? { typed: metadata.typed } : {}),
            ...(metadata.aimIdentifier ? { aimIdentifier: metadata.aimIdentifier } : {}),
          },
        }
      : {}),
  };
}

/**
 * Turns the rows PostgreSQL found for a plan into a lookup response using the SAME matching rules
 * as local resolution. Only rows that already matched the plan are present, so the outcome is
 * identical to resolving against the full catalog.
 */
export function buildBarcodeLookupResponse(
  plan: BarcodeLookupPlan,
  rows: readonly BarcodeLookupRow[],
): BarcodeLookupResponse {
  const byProduct = new Map<
    string,
    { id: string; sku: string; name: string; barcodes: string[]; entries: ProductBarcodeRecord[] }
  >();
  for (const row of rows) {
    const item = byProduct.get(row.product_id) ?? {
      id: row.product_id,
      sku: row.sku,
      name: row.name,
      barcodes: [],
      entries: [],
    };
    item.barcodes.push(row.barcode);
    item.entries.push({
      barcode: row.barcode,
      symbology: row.symbology as StoredBarcodeSymbology,
      canonicalKey: row.canonical_key,
    });
    byProduct.set(row.product_id, item);
  }

  const catalog = [...byProduct.values()].map((item) => ({
    id: item.id,
    sku: item.sku,
    name: item.name,
    barcodes: item.barcodes,
    barcodeEntries: item.entries,
  }));

  const toMatch = (product: (typeof catalog)[number], barcode?: string): BarcodeLookupMatch => {
    const entry =
      product.barcodeEntries.find((e) => e.barcode === barcode) ?? product.barcodeEntries[0];
    return {
      productId: product.id,
      sku: product.sku,
      name: product.name,
      barcode: entry?.barcode ?? barcode ?? '',
      symbology: entry?.symbology ?? 'UNKNOWN',
    };
  };

  const result = resolveBarcodeLookupPlan(catalog, plan);
  switch (result.status) {
    case 'invalid':
    case 'not_found':
      return result;
    case 'matched':
      return {
        status: 'matched',
        normalized: result.normalized,
        match: toMatch(result.product, result.matchedBarcode),
      };
    case 'duplicate':
      return {
        status: 'duplicate',
        normalized: result.normalized,
        matches: result.matches.map((m) => toMatch(m)),
      };
    case 'ambiguous':
      return {
        status: 'ambiguous',
        normalized: result.normalized,
        possibleFormats: result.possibleFormats,
        matches: result.matches.map((m) => toMatch(m)),
        ...(result.aimIdentifier ? { aimIdentifier: result.aimIdentifier } : {}),
      };
  }
}

/**
 * Prevents duplicate rapid scan bounce within a cooldown window.
 */
export function createScanDeduplicator(cooldownMs = DEFAULT_SCAN_COOLDOWN_MS) {
  let lastValue = '';
  let lastTimestamp = 0;

  return {
    shouldAccept(barcode: string, now = Date.now()): boolean {
      const normalized = normalizeBarcodeInput(barcode);
      if (!normalized) {
        return false;
      }
      if (normalized === lastValue && now - lastTimestamp < cooldownMs) {
        return false;
      }
      lastValue = normalized;
      lastTimestamp = now;
      return true;
    },
    reset() {
      lastValue = '';
      lastTimestamp = 0;
    },
  };
}

export type CameraErrorKind =
  | 'permission_denied'
  | 'not_found'
  | 'not_readable'
  | 'insecure_context'
  | 'unsupported'
  | 'unknown';

export function isCameraSecureContext(win?: {
  isSecureContext?: boolean;
  location?: { protocol?: string; hostname?: string };
}): boolean {
  const target = win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!target) {
    return false;
  }
  if (target.isSecureContext === true) {
    return true;
  }
  const protocol = target.location?.protocol ?? '';
  const hostname = (target.location?.hostname ?? '').toLowerCase();
  return (
    protocol === 'https:' ||
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]'
  );
}

export function classifyCameraError(error: unknown): CameraErrorKind {
  if (typeof error === 'object' && error !== null) {
    const record = error as { name?: unknown; message?: unknown };
    const name = typeof record.name === 'string' ? record.name : '';
    const message = typeof record.message === 'string' ? record.message.toLowerCase() : '';

    if (
      name === 'NotAllowedError' ||
      name === 'PermissionDeniedError' ||
      name === 'SecurityError' ||
      message.includes('permission') ||
      message.includes('denied')
    ) {
      return 'permission_denied';
    }
    if (
      name === 'NotFoundError' ||
      name === 'DevicesNotFoundError' ||
      message.includes('no camera') ||
      message.includes('requested device not found')
    ) {
      return 'not_found';
    }
    if (
      name === 'NotReadableError' ||
      name === 'TrackStartError' ||
      message.includes('in use') ||
      message.includes('could not start video source')
    ) {
      return 'not_readable';
    }
  }
  return 'unknown';
}
