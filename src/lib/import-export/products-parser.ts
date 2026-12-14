import {
  IMPORT_MAX_DATA_ROWS,
  IMPORT_STAGING_CHUNK_MAX_BYTES,
  IMPORT_STAGING_CHUNK_MAX_ROWS,
  type ImportFileFormat,
} from './limits';

export const PRODUCTS_IMPORT_REQUIRED_COLUMNS = [
  'product_name',
  'sku',
  'base_unit',
  'minimum_stock',
  'tracks_expiry',
] as const;

export const PRODUCTS_IMPORT_OPTIONAL_COLUMNS = [
  'barcode',
  'barcode_symbology',
  'secondary_barcodes',
  // Phase 4E: lossless secondary barcode list (JSON). Blank/absent -> legacy behaviour.
  'secondary_barcodes_json',
  'category',
  'description',
  'purchase_price',
  'selling_price',
  'base_unit_code',
  'base_unit_name',
] as const;

export const PRODUCTS_IMPORT_KNOWN_COLUMNS = new Set<string>([
  ...PRODUCTS_IMPORT_REQUIRED_COLUMNS,
  ...PRODUCTS_IMPORT_OPTIONAL_COLUMNS,
]);

export interface StagedImportRowInput {
  rowNumber: number;
  rawPayload: Record<string, string>;
}

export type ProductsParseFailureReason =
  | 'empty_file'
  | 'missing_headers'
  | 'duplicate_headers'
  | 'missing_required_columns'
  | 'empty_data_rows'
  | 'too_many_rows'
  | 'malformed_csv'
  | 'malformed_xlsx';

export type ProductsParseResult =
  | {
      ok: true;
      headers: string[];
      rows: StagedImportRowInput[];
      rowCount: number;
    }
  | {
      ok: false;
      reason: ProductsParseFailureReason;
      missingColumns?: string[];
      duplicateHeaders?: string[];
      rowCount?: number;
    };

function normalizeHeaderName(raw: unknown): string {
  return String(raw ?? '')
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase();
}

function cellToRawString(cell: unknown): string {
  if (cell === null || cell === undefined) {
    return '';
  }
  if (typeof cell === 'string') {
    return cell;
  }
  if (typeof cell === 'boolean') {
    return cell ? 'true' : 'false';
  }
  if (cell instanceof Date) {
    return cell.toISOString();
  }
  return String(cell);
}

function isBlankRow(cells: readonly string[]): boolean {
  return cells.every((c) => c.trim().length === 0);
}

function mapMatrixToProductsRows(matrix: string[][]): ProductsParseResult {
  // Drop leading completely empty rows before header
  let headerIdx = 0;
  while (headerIdx < matrix.length && isBlankRow(matrix[headerIdx] ?? [])) {
    headerIdx += 1;
  }

  if (headerIdx >= matrix.length) {
    return { ok: false, reason: 'missing_headers' };
  }

  const rawHeaders = matrix[headerIdx] ?? [];
  const normalizedHeaders = rawHeaders.map(normalizeHeaderName);

  // Trim trailing empty header columns
  let lastNonEmptyHeader = normalizedHeaders.length - 1;
  while (lastNonEmptyHeader >= 0 && normalizedHeaders[lastNonEmptyHeader] === '') {
    lastNonEmptyHeader -= 1;
  }
  const activeHeaders = normalizedHeaders.slice(0, lastNonEmptyHeader + 1);
  if (activeHeaders.length === 0) {
    return { ok: false, reason: 'missing_headers' };
  }

  // Detect duplicate non-empty headers
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const h of activeHeaders) {
    if (h === '') continue;
    if (seen.has(h)) {
      if (!duplicates.includes(h)) {
        duplicates.push(h);
      }
    } else {
      seen.add(h);
    }
  }
  if (duplicates.length > 0) {
    return { ok: false, reason: 'duplicate_headers', duplicateHeaders: duplicates };
  }

  // Check required columns: product_name, sku, minimum_stock, tracks_expiry, and unit column
  const missing: string[] = [];
  for (const req of PRODUCTS_IMPORT_REQUIRED_COLUMNS) {
    if (req === 'base_unit') {
      const hasUnit =
        seen.has('base_unit') || seen.has('base_unit_code') || seen.has('base_unit_name');
      if (!hasUnit) {
        missing.push('base_unit');
      }
    } else if (!seen.has(req)) {
      missing.push(req);
    }
  }
  if (missing.length > 0) {
    return { ok: false, reason: 'missing_required_columns', missingColumns: missing };
  }

  const rows: StagedImportRowInput[] = [];
  for (let i = headerIdx + 1; i < matrix.length; i += 1) {
    const rawCells = matrix[i] ?? [];
    if (isBlankRow(rawCells)) {
      continue;
    }

    if (rows.length >= IMPORT_MAX_DATA_ROWS) {
      return {
        ok: false,
        reason: 'too_many_rows',
        rowCount: rows.length + 1,
      };
    }

    const payload: Record<string, string> = {};
    for (let c = 0; c < activeHeaders.length; c += 1) {
      const key = activeHeaders[c];
      if (!key || !PRODUCTS_IMPORT_KNOWN_COLUMNS.has(key)) {
        continue;
      }
      payload[key] = rawCells[c] ?? '';
    }

    rows.push({
      rowNumber: rows.length + 1,
      rawPayload: payload,
    });
  }

  if (rows.length === 0) {
    return { ok: false, reason: 'empty_data_rows' };
  }

  return {
    ok: true,
    headers: activeHeaders.filter((h) => h !== ''),
    rows,
    rowCount: rows.length,
  };
}

/**
 * Parses a pre-validated CSV or XLSX Products Import file strictly preserving text values,
 * leading zeros, exact Code 128 case, and exact numeric decimal strings (zero JS float rounding).
 *
 * Lazy-loads `papaparse` and `read-excel-file/universal` so neither library enters the initial bundle.
 * Client parsing is strictly for structured staging; PostgreSQL `rpc_finalize_import_validation`
 * performs authoritative server-side validation for every single row.
 */
export async function parseProductsImportBytes(
  bytes: Uint8Array,
  format: ImportFileFormat,
): Promise<ProductsParseResult> {
  if (bytes.byteLength === 0) {
    return { ok: false, reason: 'empty_file' };
  }

  if (format === 'csv') {
    const Papa = (await import('papaparse')).default;
    let decoded: string;
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return { ok: false, reason: 'malformed_csv' };
    }

    // Strip optional UTF-8 BOM
    const text = decoded.startsWith('\uFEFF') ? decoded.slice(1) : decoded;
    const parsed = Papa.parse<string[]>(text, {
      header: false,
      delimiter: ',',
      skipEmptyLines: 'greedy',
    });

    const blockingErrors = parsed.errors.filter((err) => err.type === 'Quotes');
    if (blockingErrors.length > 0) {
      return { ok: false, reason: 'malformed_csv' };
    }

    const matrix = parsed.data.map((row) =>
      Array.isArray(row) ? row.map((cell) => cellToRawString(cell)) : [],
    );
    return mapMatrixToProductsRows(matrix);
  }

  try {
    const { readSheet } = await import('read-excel-file/universal');
    // `trim: false` preserves exact source text; `parseNumber: (raw) => raw` avoids IEEE-754 float coercion
    const rawRows = await readSheet<string>(bytes, 1, {
      trim: false,
      parseNumber: (raw) => raw,
    });
    const matrix = rawRows.map((row) => row.map((cell) => cellToRawString(cell)));
    return mapMatrixToProductsRows(matrix);
  } catch {
    return { ok: false, reason: 'malformed_xlsx' };
  }
}

/** Client-side staging chunk bounds (strictly below DB hard caps of 500 rows / 1 MB). */
export const IMPORT_STAGING_CLIENT_MAX_ROWS = 250;
export const IMPORT_STAGING_CLIENT_MAX_BYTES = 850_000;

/**
 * Splits staged rows into bounded chunks guaranteed to fit below BOTH client caps
 * (`250` rows / `850 KB`) AND DB hard caps (`IMPORT_STAGING_CHUNK_MAX_ROWS` = 500,
 * `IMPORT_STAGING_CHUNK_MAX_BYTES` = 1 MB serialized JSON).
 */
export function chunkStagedImportRows(
  rows: readonly StagedImportRowInput[],
  maxRowsPerChunk = IMPORT_STAGING_CLIENT_MAX_ROWS,
  maxBytesPerChunk = IMPORT_STAGING_CLIENT_MAX_BYTES,
): StagedImportRowInput[][] {
  const effectiveMaxRows = Math.max(1, Math.min(maxRowsPerChunk, IMPORT_STAGING_CHUNK_MAX_ROWS));
  const effectiveMaxBytes = Math.max(
    4096,
    Math.min(maxBytesPerChunk, IMPORT_STAGING_CHUNK_MAX_BYTES),
  );
  const encoder = new TextEncoder();

  const chunks: StagedImportRowInput[][] = [];
  let current: StagedImportRowInput[] = [];
  let currentBytes = 2; // "[]"

  for (const row of rows) {
    const serialized = JSON.stringify({
      row_number: row.rowNumber,
      raw_payload: row.rawPayload,
    });
    const rowBytes = encoder.encode(serialized).byteLength + 1;

    if (
      current.length > 0 &&
      (current.length >= effectiveMaxRows || currentBytes + rowBytes > effectiveMaxBytes)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 2;
    }

    current.push(row);
    currentBytes += rowBytes;
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
}
