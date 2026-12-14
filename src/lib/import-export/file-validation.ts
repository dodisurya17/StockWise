import {
  IMPORT_FILE_FORMATS,
  IMPORT_MAX_FILENAME_LENGTH,
  IMPORT_MAX_FILE_BYTES,
  type ImportFileFormat,
  XLSX_MAX_COMPRESSION_RATIO,
  XLSX_MAX_ENTRY_UNCOMPRESSED_BYTES,
  XLSX_MAX_TOTAL_UNCOMPRESSED_BYTES,
  XLSX_MAX_ZIP_ENTRIES,
  XLSX_RATIO_CHECK_MIN_BYTES,
} from './limits';

/**
 * Independent import-file validation (Master Spec H1/H2, M4 plan 3.3.4).
 *
 * Pure and dependency-free, so the SAME code runs in the browser (fast feedback) and on the server
 * (authoritative). It never trusts the declared MIME type: it checks the file name, the real bytes,
 * strict UTF-8 for CSV, and the ZIP structure of XLSX. It NEVER inflates or parses spreadsheet
 * content; it only reads headers, so a hostile file cannot make the validator itself expensive.
 *
 * Known limit: sizes read from a ZIP header are declarations. They are bounded and sanity-checked
 * here, but only the parser that later inflates the data can observe the true expansion.
 */

export type ImportFileRejection =
  | 'invalid_filename'
  | 'unsupported_extension'
  | 'legacy_xls_extension'
  | 'macro_enabled_extension'
  | 'empty_file'
  | 'file_too_large'
  | 'content_extension_mismatch'
  | 'csv_invalid_utf8'
  | 'csv_utf16_encoding'
  | 'csv_binary_content'
  | 'xlsx_not_zip'
  | 'xlsx_legacy_ole2'
  | 'xlsx_zip_malformed'
  | 'xlsx_zip64_unsupported'
  | 'xlsx_encrypted'
  | 'xlsx_unsupported_compression'
  | 'xlsx_too_many_entries'
  | 'xlsx_bomb'
  | 'xlsx_unsafe_path'
  | 'xlsx_duplicate_entry'
  | 'xlsx_macro_content'
  | 'xlsx_embedded_objects'
  | 'xlsx_missing_parts';

export type ImportFileValidation =
  | {
      ok: true;
      format: ImportFileFormat;
      sizeBytes: number;
      /** CSV only: the file starts with a UTF-8 byte-order mark (accepted, stripped by the parser). */
      hasUtf8Bom?: boolean;
      /** XLSX only: number of entries declared in the ZIP central directory. */
      zipEntryCount?: number;
    }
  | { ok: false; reason: ImportFileRejection; sizeBytes?: number };

export interface ImportFileMetadata {
  filename: string;
  sizeBytes: number;
}

const FILENAME_FORBIDDEN = /[\u0000-\u001f\u007f/\\]/;
const LEGACY_EXCEL_EXTENSIONS = new Set(['xls', 'xlt']);
const MACRO_EXCEL_EXTENSIONS = new Set(['xlsm', 'xltm', 'xlam']);

const ZIP_SIGNATURES: readonly (readonly number[])[] = [
  [0x50, 0x4b, 0x03, 0x04],
  [0x50, 0x4b, 0x05, 0x06],
  [0x50, 0x4b, 0x07, 0x08],
];
const OLE2_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;

const fail = (reason: ImportFileRejection, sizeBytes?: number): ImportFileValidation => ({
  ok: false,
  reason,
  ...(sizeBytes !== undefined ? { sizeBytes } : {}),
});

/** Lower-cased final extension, or `null` when the name has none. */
export function getImportFileExtension(filename: string): string | null {
  const trimmed = filename.trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0 || dot === trimmed.length - 1) {
    return null;
  }
  return trimmed.slice(dot + 1).toLowerCase();
}

/**
 * Checks everything knowable WITHOUT reading the file: name, extension and declared size. Run this
 * first so an oversized file is rejected before a single byte is loaded into memory.
 */
export function validateImportFileMetadata(
  meta: ImportFileMetadata,
): { ok: true; format: ImportFileFormat } | { ok: false; reason: ImportFileRejection } {
  const name = typeof meta.filename === 'string' ? meta.filename.trim() : '';
  if (
    name.length === 0 ||
    name.length > IMPORT_MAX_FILENAME_LENGTH ||
    FILENAME_FORBIDDEN.test(name)
  ) {
    return { ok: false, reason: 'invalid_filename' };
  }

  const extension = getImportFileExtension(name);
  if (extension === null) {
    return { ok: false, reason: 'unsupported_extension' };
  }
  if (LEGACY_EXCEL_EXTENSIONS.has(extension)) {
    return { ok: false, reason: 'legacy_xls_extension' };
  }
  if (MACRO_EXCEL_EXTENSIONS.has(extension)) {
    return { ok: false, reason: 'macro_enabled_extension' };
  }
  if (!(IMPORT_FILE_FORMATS as readonly string[]).includes(extension)) {
    return { ok: false, reason: 'unsupported_extension' };
  }

  if (!Number.isFinite(meta.sizeBytes) || meta.sizeBytes <= 0) {
    return { ok: false, reason: 'empty_file' };
  }
  if (meta.sizeBytes > IMPORT_MAX_FILE_BYTES) {
    return { ok: false, reason: 'file_too_large' };
  }

  return { ok: true, format: extension as ImportFileFormat };
}

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.length < signature.length) return false;
  return signature.every((value, index) => bytes[index] === value);
}

const byteAt = (bytes: Uint8Array, offset: number): number => bytes[offset] ?? 0;
const u16 = (bytes: Uint8Array, offset: number): number =>
  byteAt(bytes, offset) | (byteAt(bytes, offset + 1) << 8);
const u32 = (bytes: Uint8Array, offset: number): number =>
  (byteAt(bytes, offset) |
    (byteAt(bytes, offset + 1) << 8) |
    (byteAt(bytes, offset + 2) << 16) |
    (byteAt(bytes, offset + 3) << 24)) >>>
  0;

function looksLikeZip(bytes: Uint8Array): boolean {
  return ZIP_SIGNATURES.some((signature) => startsWith(bytes, signature));
}

// ---------------------------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------------------------

function validateCsvContent(bytes: Uint8Array): ImportFileValidation {
  if (looksLikeZip(bytes) || startsWith(bytes, OLE2_SIGNATURE)) {
    return fail('content_extension_mismatch', bytes.length);
  }
  // UTF-16 / UTF-32 text starts with a byte-order mark; the product accepts UTF-8 only.
  if (
    (byteAt(bytes, 0) === 0xff && byteAt(bytes, 1) === 0xfe) ||
    (byteAt(bytes, 0) === 0xfe && byteAt(bytes, 1) === 0xff)
  ) {
    return fail('csv_utf16_encoding', bytes.length);
  }

  const hasUtf8Bom =
    byteAt(bytes, 0) === 0xef && byteAt(bytes, 1) === 0xbb && byteAt(bytes, 2) === 0xbf;
  const start = hasUtf8Bom ? 3 : 0;
  if (bytes.length - start === 0) {
    return fail('empty_file', bytes.length);
  }

  // Text never contains NUL or control characters other than TAB, LF and CR.
  for (let i = start; i < bytes.length; i += 1) {
    const value = byteAt(bytes, i);
    if (value === 0 || (value < 0x20 && value !== 0x09 && value !== 0x0a && value !== 0x0d)) {
      return fail('csv_binary_content', bytes.length);
    }
  }

  try {
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(start));
  } catch {
    return fail('csv_invalid_utf8', bytes.length);
  }

  return {
    ok: true,
    format: 'csv',
    sizeBytes: bytes.length,
    ...(hasUtf8Bom ? { hasUtf8Bom } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// XLSX (ZIP container)
// ---------------------------------------------------------------------------------------------

interface ZipEntry {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  method: number;
}

type ZipRead = { ok: true; entries: ZipEntry[] } | { ok: false; reason: ImportFileRejection };

const EOCD_SIZE = 22;
const CD_HEADER_SIZE = 46;
const LOCAL_HEADER_SIZE = 30;

function isUnsafeEntryName(name: string): boolean {
  if (name.length === 0 || name.length > 512) return true;
  if (/[\u0000-\u001f\u007f\\]/.test(name)) return true;
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return true;
  return name.split('/').some((segment) => segment === '..' || segment === '.');
}

function readZipDirectory(bytes: Uint8Array): ZipRead {
  const malformed: ZipRead = { ok: false, reason: 'xlsx_zip_malformed' };
  if (bytes.length < EOCD_SIZE) return malformed;

  // Locate the End Of Central Directory record (scanning back over a possible archive comment).
  let eocd = -1;
  const lowest = Math.max(0, bytes.length - EOCD_SIZE - 0xffff);
  for (let i = bytes.length - EOCD_SIZE; i >= lowest; i -= 1) {
    if (
      byteAt(bytes, i) === 0x50 &&
      byteAt(bytes, i + 1) === 0x4b &&
      byteAt(bytes, i + 2) === 0x05 &&
      byteAt(bytes, i + 3) === 0x06 &&
      i + EOCD_SIZE + u16(bytes, i + 20) === bytes.length
    ) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return malformed;

  const diskNumber = u16(bytes, eocd + 4);
  const cdDisk = u16(bytes, eocd + 6);
  const entriesOnDisk = u16(bytes, eocd + 8);
  const totalEntries = u16(bytes, eocd + 10);
  const cdSize = u32(bytes, eocd + 12);
  const cdOffset = u32(bytes, eocd + 16);

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    return { ok: false, reason: 'xlsx_zip64_unsupported' };
  }
  if (diskNumber !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries || totalEntries === 0) {
    return malformed;
  }
  if (totalEntries > XLSX_MAX_ZIP_ENTRIES) {
    return { ok: false, reason: 'xlsx_too_many_entries' };
  }
  if (cdOffset + cdSize > eocd) return malformed;

  const entries: ZipEntry[] = [];
  const seen = new Set<string>();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let position = cdOffset;
  let totalUncompressed = 0;

  for (let index = 0; index < totalEntries; index += 1) {
    if (position + CD_HEADER_SIZE > cdOffset + cdSize) return malformed;
    if (u32(bytes, position) !== 0x02014b50) return malformed;

    const flags = u16(bytes, position + 8);
    const method = u16(bytes, position + 10);
    const compressedSize = u32(bytes, position + 20);
    const uncompressedSize = u32(bytes, position + 24);
    const nameLength = u16(bytes, position + 28);
    const extraLength = u16(bytes, position + 30);
    const commentLength = u16(bytes, position + 32);
    const localOffset = u32(bytes, position + 42);
    const nameStart = position + CD_HEADER_SIZE;
    const next = nameStart + nameLength + extraLength + commentLength;
    if (next > cdOffset + cdSize) return malformed;

    // bit 0 = encrypted, bit 6 = strong encryption, bit 13 = masked local headers
    if ((flags & 0x1) !== 0 || (flags & 0x40) !== 0 || (flags & 0x2000) !== 0) {
      return { ok: false, reason: 'xlsx_encrypted' };
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      return { ok: false, reason: 'xlsx_zip64_unsupported' };
    }
    if (method !== 0 && method !== 8) {
      return { ok: false, reason: 'xlsx_unsupported_compression' };
    }

    let name: string;
    try {
      name = decoder.decode(bytes.subarray(nameStart, nameStart + nameLength));
    } catch {
      return malformed;
    }
    if (isUnsafeEntryName(name)) {
      return { ok: false, reason: 'xlsx_unsafe_path' };
    }
    if (seen.has(name)) {
      return { ok: false, reason: 'xlsx_duplicate_entry' };
    }
    seen.add(name);

    // The entry's local header and data must sit inside the archive, before the central directory.
    if (localOffset + LOCAL_HEADER_SIZE > cdOffset || u32(bytes, localOffset) !== 0x04034b50) {
      return malformed;
    }
    const dataStart =
      localOffset + LOCAL_HEADER_SIZE + u16(bytes, localOffset + 26) + u16(bytes, localOffset + 28);
    if (dataStart + compressedSize > cdOffset) return malformed;
    if (method === 0 && compressedSize !== uncompressedSize) return malformed;

    if (uncompressedSize > XLSX_MAX_ENTRY_UNCOMPRESSED_BYTES) {
      return { ok: false, reason: 'xlsx_bomb' };
    }
    if (
      uncompressedSize > XLSX_RATIO_CHECK_MIN_BYTES &&
      uncompressedSize / Math.max(compressedSize, 1) > XLSX_MAX_COMPRESSION_RATIO
    ) {
      return { ok: false, reason: 'xlsx_bomb' };
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > XLSX_MAX_TOTAL_UNCOMPRESSED_BYTES) {
      return { ok: false, reason: 'xlsx_bomb' };
    }

    entries.push({ name, compressedSize, uncompressedSize, method });
    position = next;
  }

  return { ok: true, entries };
}

/** Part names that mean macros, ActiveX or embedded OLE objects (compared lower-cased). */
function dangerousPart(name: string): 'xlsx_macro_content' | 'xlsx_embedded_objects' | null {
  const lower = name.toLowerCase();
  if (
    /(^|\/)vbaproject[^/]*$/.test(lower) ||
    lower.startsWith('xl/macrosheets/') ||
    lower.startsWith('xl/activex/')
  ) {
    return 'xlsx_macro_content';
  }
  if (lower.startsWith('xl/embeddings/') || lower.startsWith('xl/oleobjects/')) {
    return 'xlsx_embedded_objects';
  }
  return null;
}

function validateXlsxContent(bytes: Uint8Array): ImportFileValidation {
  if (startsWith(bytes, OLE2_SIGNATURE)) {
    // Legacy `.xls`, or an Office-encrypted workbook (which is also an OLE2 container).
    return fail('xlsx_legacy_ole2', bytes.length);
  }
  if (!looksLikeZip(bytes)) {
    return fail('xlsx_not_zip', bytes.length);
  }

  const archive = readZipDirectory(bytes);
  if (!archive.ok) {
    return fail(archive.reason, bytes.length);
  }

  const lowerNames = new Set<string>();
  for (const entry of archive.entries) {
    const danger = dangerousPart(entry.name);
    if (danger) {
      return fail(danger, bytes.length);
    }
    lowerNames.add(entry.name.toLowerCase());
  }

  const hasWorksheet = [...lowerNames].some((name) => /^xl\/worksheets\/[^/]+\.xml$/.test(name));
  if (
    !lowerNames.has('[content_types].xml') ||
    !lowerNames.has('xl/workbook.xml') ||
    !lowerNames.has('xl/_rels/workbook.xml.rels') ||
    !hasWorksheet
  ) {
    return fail('xlsx_missing_parts', bytes.length);
  }

  return {
    ok: true,
    format: 'xlsx',
    sizeBytes: bytes.length,
    zipEntryCount: archive.entries.length,
  };
}

/**
 * Full validation of an import file: metadata first (cheap), then the real bytes. The declared
 * MIME type is intentionally NOT an input.
 */
export function validateImportFile(
  meta: ImportFileMetadata,
  bytes: Uint8Array,
): ImportFileValidation {
  const metaResult = validateImportFileMetadata({ ...meta, sizeBytes: bytes.length });
  if (!metaResult.ok) {
    return fail(metaResult.reason, bytes.length);
  }
  return metaResult.format === 'csv' ? validateCsvContent(bytes) : validateXlsxContent(bytes);
}
