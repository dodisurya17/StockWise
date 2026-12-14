/**
 * M4 Phase 4E — Data Export contract, CSV serializer and filename helpers (pure, isomorphic).
 *
 * Authoritative values come from PostgreSQL as exact TEXT (NUMERIC via ::text, DATE as YYYY-MM-DD,
 * timestamps as ISO-8601 with explicit business-timezone offset). Nothing here parses identifiers or
 * decimals into JavaScript numbers; numeric cells are only *validated* by strict regular expressions.
 *
 * CSV formula-injection policy (Owner decision, Phase 4E):
 * - EVERY untrusted text cell (names, SKU, barcodes, notes, references, raw import values, ...) that
 *   begins with a formula trigger is prefixed with an apostrophe. Triggers: `= + - @`, TAB, CR, LF,
 *   their full-width forms `＝ ＋ － ＠`, and any of those preceded by leading spaces.
 * - Strictly validated numeric/date cells produced by the database (e.g. `-0.5000`, `2027-01-31`) are
 *   not text and are emitted verbatim, so negative quantities stay numbers.
 * - The apostrophe is a mitigation that most spreadsheet applications honour; it is NOT universally
 *   safe, and it means a CSV cannot round-trip identifiers that start with a trigger character
 *   (the apostrophe becomes part of the value). XLSX writes exact string cells and is the recommended
 *   format for exact round-trips.
 */

export const EXPORT_MAX_ROWS = 10_000;

export const EXPORT_FORMATS = ['csv', 'xlsx'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** Datasets backed by `public.rpc_export_dataset` (single consistent snapshot). */
export const EXPORT_SNAPSHOT_DATASETS = [
  'products',
  'current_stock',
  'stock_movements',
  'stock_in',
  'stock_out',
  'expiry',
  'stock_opname',
] as const;
export type ExportSnapshotDataset = (typeof EXPORT_SNAPSHOT_DATASETS)[number];

/** All export datasets. `import_errors` is per import job (exported from Import History). */
export const EXPORT_DATASETS = [...EXPORT_SNAPSHOT_DATASETS, 'import_errors'] as const;
export type ExportDataset = (typeof EXPORT_DATASETS)[number];

/** Datasets that accept a business-local date range. */
export const EXPORT_DATE_RANGE_DATASETS: readonly ExportDataset[] = [
  'stock_movements',
  'stock_in',
  'stock_out',
  'stock_opname',
];

/** Datasets that accept the "include archived products" filter. */
export const EXPORT_ARCHIVED_FILTER_DATASETS: readonly ExportDataset[] = [
  'products',
  'current_stock',
  'expiry',
];

/**
 * Column kinds:
 * - `text`: untrusted text, always a string cell; CSV formula-protected.
 * - `decimal`: exact PostgreSQL NUMERIC text.
 * - `integer`: exact integer text.
 * - `date`: calendar date `YYYY-MM-DD` (no time, no timezone).
 */
export type ExportColumnKind = 'text' | 'decimal' | 'integer' | 'date';

export interface ExportColumn {
  key: string;
  kind: ExportColumnKind;
}

function cols(spec: Array<[string, ExportColumnKind]>): readonly ExportColumn[] {
  return spec.map(([key, kind]) => ({ key, kind }));
}

const MOVEMENT_COLUMNS = cols([
  ['occurred_at', 'text'],
  ['transaction_number', 'text'],
  ['transaction_type', 'text'],
  ['reference_number', 'text'],
  ['supplier', 'text'],
  ['reason_code', 'text'],
  ['sku', 'text'],
  ['product_name', 'text'],
  ['base_unit', 'text'],
  ['batch_number', 'text'],
  ['expiry_date', 'date'],
  ['quantity_delta', 'decimal'],
  ['unit_cost', 'decimal'],
  ['value_delta', 'decimal'],
]);

/**
 * Column contract per dataset. MUST match `public.rpc_export_dataset` exactly; the route verifies the
 * database's `columns` array against this list and refuses to serialize on any mismatch.
 * `products` columns are the Products Import contract (+ informational `status`).
 */
export const EXPORT_COLUMNS: Record<ExportDataset, readonly ExportColumn[]> = {
  products: cols([
    ['product_name', 'text'],
    ['sku', 'text'],
    ['base_unit', 'text'],
    ['minimum_stock', 'decimal'],
    ['tracks_expiry', 'text'],
    ['barcode', 'text'],
    ['barcode_symbology', 'text'],
    ['secondary_barcodes', 'text'],
    ['category', 'text'],
    ['description', 'text'],
    ['purchase_price', 'decimal'],
    ['selling_price', 'decimal'],
    ['status', 'text'],
    ['secondary_barcodes_json', 'text'],
  ]),
  current_stock: cols([
    ['sku', 'text'],
    ['product_name', 'text'],
    ['category', 'text'],
    ['base_unit', 'text'],
    ['status', 'text'],
    ['quantity_on_hand', 'decimal'],
    ['average_unit_cost', 'decimal'],
    ['total_value', 'decimal'],
    ['minimum_stock', 'decimal'],
    ['stock_status', 'text'],
  ]),
  stock_movements: MOVEMENT_COLUMNS,
  stock_in: MOVEMENT_COLUMNS,
  stock_out: MOVEMENT_COLUMNS,
  expiry: cols([
    ['sku', 'text'],
    ['product_name', 'text'],
    ['batch_number', 'text'],
    ['expiry_date', 'date'],
    ['manufactured_date', 'date'],
    ['days_until_expiry', 'integer'],
    ['expiry_bucket', 'text'],
    ['quantity_on_hand', 'decimal'],
    ['base_unit', 'text'],
    ['product_status', 'text'],
  ]),
  stock_opname: cols([
    ['count_number', 'text'],
    ['count_status', 'text'],
    ['started_at', 'text'],
    ['completed_at', 'text'],
    ['sku', 'text'],
    ['product_name', 'text'],
    ['batch_number', 'text'],
    ['base_unit', 'text'],
    ['system_quantity', 'decimal'],
    ['counted_quantity', 'decimal'],
    ['variance_quantity', 'decimal'],
    ['counted_at', 'text'],
    ['notes', 'text'],
  ]),
  import_errors: cols([
    ['row_number', 'integer'],
    ['validation_status', 'text'],
    ['sku', 'text'],
    ['error_codes', 'text'],
    ['error_fields', 'text'],
    ['error_messages', 'text'],
    ['raw_data', 'text'],
  ]),
};

/** A serialized export table: exact text cells, `null` for SQL NULL. */
export interface ExportTable {
  dataset: ExportDataset;
  columns: readonly ExportColumn[];
  rows: ReadonlyArray<ReadonlyArray<string | null>>;
}

export function isExportDataset(value: string): value is ExportDataset {
  return (EXPORT_DATASETS as readonly string[]).includes(value);
}

export function isExportSnapshotDataset(value: string): value is ExportSnapshotDataset {
  return (EXPORT_SNAPSHOT_DATASETS as readonly string[]).includes(value);
}

export function isExportFormat(value: string): value is ExportFormat {
  return (EXPORT_FORMATS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------------------------------
// Value validation (no float conversion)
// ---------------------------------------------------------------------------------------------------

const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const INTEGER_RE = /^-?\d+$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isExactDecimalText(value: string): boolean {
  return DECIMAL_RE.test(value);
}

export function isExactIntegerText(value: string): boolean {
  return INTEGER_RE.test(value);
}

/** Strict calendar-date check for `YYYY-MM-DD` (rejects 2027-02-30). */
export function isIsoCalendarDate(value: string): boolean {
  const m = DATE_RE.exec(value);
  if (!m) {
    return false;
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1) {
    return false;
  }
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** True when the cell carries a valid value of its declared non-text kind. */
export function isTypedCellValue(kind: ExportColumnKind, value: string): boolean {
  switch (kind) {
    case 'decimal':
      return isExactDecimalText(value);
    case 'integer':
      return isExactIntegerText(value);
    case 'date':
      return isIsoCalendarDate(value);
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------------------------------

/** Formula triggers: ASCII `= + - @`, TAB/CR/LF, and full-width `＝ ＋ － ＠`. */
const FORMULA_TRIGGER_RE = /^[=+\-@\t\r\n＝＋－＠]/;
/** Leading spaces (incl. NBSP / ideographic space) followed by a formula trigger. */
const SPACED_FORMULA_TRIGGER_RE = /^[  　]+[=+\-@\t\r\n＝＋－＠]/;

export function isFormulaLikeText(value: string): boolean {
  return FORMULA_TRIGGER_RE.test(value) || SPACED_FORMULA_TRIGGER_RE.test(value);
}

/** Apostrophe-prefix formula-like untrusted text (mitigation; see module comment). */
export function neutralizeCsvFormula(value: string): string {
  return isFormulaLikeText(value) ? `'${value}` : value;
}

/** RFC 4180 quoting: wrap in quotes when the cell contains a delimiter, quote, CR/LF or edge spaces. */
export function quoteCsvField(value: string): string {
  if (/[",\r\n]/.test(value) || /^\s|\s$/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function serializeCsvCell(kind: ExportColumnKind, value: string | null): string {
  if (value === null) {
    return '';
  }
  if (kind !== 'text' && isTypedCellValue(kind, value)) {
    return value;
  }
  return quoteCsvField(neutralizeCsvFormula(value));
}

export const CSV_BOM = '﻿';
export const CSV_EOL = '\r\n';

/** UTF-8 CSV text with BOM (Excel compatibility), header row of column keys, CRLF line endings. */
export function serializeExportCsv(table: ExportTable): string {
  const lines: string[] = [table.columns.map((c) => quoteCsvField(c.key)).join(',')];
  for (const row of table.rows) {
    if (row.length !== table.columns.length) {
      throw new Error('EXPORT_ROW_WIDTH_MISMATCH');
    }
    lines.push(table.columns.map((c, i) => serializeCsvCell(c.kind, row[i] ?? null)).join(','));
  }
  return CSV_BOM + lines.join(CSV_EOL) + CSV_EOL;
}

// ---------------------------------------------------------------------------------------------------
// XLSX number helpers (exactness guard; the writer itself lives in export-xlsx.ts)
// ---------------------------------------------------------------------------------------------------

/** Significant digits of an exact decimal string (`0012.3400` -> `12.3400` -> 6). */
export function countSignificantDigits(value: string): number {
  const digits = value.replace(/^-/, '').replace('.', '').replace(/^0+/, '');
  return digits.length === 0 ? 1 : digits.length;
}

export function decimalScale(value: string): number {
  const dot = value.indexOf('.');
  return dot === -1 ? 0 : value.length - dot - 1;
}

/**
 * Returns the IEEE-754 number for an exact decimal string ONLY when it represents the same decimal
 * exactly at the declared scale (<= 15 significant digits and `toFixed(scale)` reproduces the text).
 * Otherwise returns `null` and the caller must write the exact text instead.
 */
export function losslessNumberFromDecimal(value: string): number | null {
  if (!isExactDecimalText(value) || countSignificantDigits(value) > 15) {
    return null;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return null;
  }
  return n.toFixed(decimalScale(value)) === value ? n : null;
}

/** Excel number format that displays exactly `scale` decimals (`0`, `0.00`, `0.0000`). */
export function excelNumberFormatForScale(scale: number): string {
  return scale <= 0 ? '0' : `0.${'0'.repeat(scale)}`;
}

// ---------------------------------------------------------------------------------------------------
// Filenames & headers
// ---------------------------------------------------------------------------------------------------

const MAX_FILENAME_LENGTH = 120;

/**
 * Restricts a filename to `[A-Za-z0-9._-]`, strips path segments, leading dots and control
 * characters, and bounds the length. The extension is always re-applied from the format.
 */
export function sanitizeExportFilename(base: string, format: ExportFormat): string {
  const lastSegment = base.split(/[\\/]/).pop() ?? '';
  let stem = lastSegment
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^[._-]+/, '')
    .replace(/[._-]+$/, '');
  stem = stem.replace(new RegExp(`\\.${format}$`, 'i'), '');
  if (stem.length === 0) {
    stem = 'stockwise_export';
  }
  stem = stem.slice(0, MAX_FILENAME_LENGTH - format.length - 1).replace(/[._-]+$/, '');
  return `${stem}.${format}`;
}

/** `2026-12-14T21:05:09+07:00` -> `20261214_210509`; falls back to `export` on unexpected input. */
export function compactTimestampForFilename(isoWithOffset: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(isoWithOffset);
  return m ? `${m[1]}${m[2]}${m[3]}_${m[4]}${m[5]}${m[6]}` : 'export';
}

export function buildExportFilename(params: {
  dataset: ExportDataset;
  format: ExportFormat;
  generatedAt: string;
  from?: string | null;
  to?: string | null;
  jobId?: string | null;
}): string {
  const parts = ['stockwise', params.dataset];
  if (params.jobId) {
    parts.push(params.jobId.slice(0, 8));
  }
  if (params.from || params.to) {
    parts.push(`${params.from ?? 'start'}_to_${params.to ?? 'now'}`);
  }
  parts.push(compactTimestampForFilename(params.generatedAt));
  return sanitizeExportFilename(parts.join('_'), params.format);
}

/** RFC 6266 / RFC 5987 attachment header. Input is sanitized first, so both forms are identical. */
export function buildContentDisposition(filename: string, format: ExportFormat): string {
  const safe = sanitizeExportFilename(filename, format);
  const encoded = encodeURIComponent(safe).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${safe}"; filename*=UTF-8''${encoded}`;
}

export const EXPORT_CONTENT_TYPES: Record<ExportFormat, string> = {
  csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/** Response metadata headers (same-origin fetch; read by the export UI). */
export const EXPORT_HEADER_ROW_COUNT = 'X-Export-Row-Count';
export const EXPORT_HEADER_TRUNCATED = 'X-Export-Truncated';
export const EXPORT_HEADER_LIMIT = 'X-Export-Limit';
export const EXPORT_HEADER_DATASET = 'X-Export-Dataset';
export const EXPORT_HEADER_JSON_ONLY_BARCODES = 'X-Export-Json-Only-Barcodes';
/** Uncompressed body size, so the browser can prove it received the complete file. */
export const EXPORT_HEADER_BYTE_LENGTH = 'X-Export-Byte-Length';

/** Parses `X-Export-Truncated` / `X-Export-Row-Count` without trusting anything else. */
export function readExportResponseMeta(headers: Headers): {
  rowCount: number | null;
  truncated: boolean;
  limit: number | null;
  jsonOnlyBarcodes: number;
} {
  const toInt = (raw: string | null): number | null =>
    raw !== null && /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : null;
  return {
    rowCount: toInt(headers.get(EXPORT_HEADER_ROW_COUNT)),
    truncated: headers.get(EXPORT_HEADER_TRUNCATED) === 'true',
    limit: toInt(headers.get(EXPORT_HEADER_LIMIT)),
    jsonOnlyBarcodes: toInt(headers.get(EXPORT_HEADER_JSON_ONLY_BARCODES)) ?? 0,
  };
}

/** Extracts the filename from a Content-Disposition header produced by `buildContentDisposition`. */
export function filenameFromContentDisposition(header: string | null): string | null {
  if (!header) {
    return null;
  }
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      // fall through to the plain form
    }
  }
  const plain = /filename="([^"]+)"/i.exec(header);
  return plain?.[1] ?? null;
}
