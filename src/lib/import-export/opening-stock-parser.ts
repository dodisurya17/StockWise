import { IMPORT_MAX_DATA_ROWS, type ImportFileFormat } from './limits';
import { chunkStagedImportRows, type StagedImportRowInput } from './products-parser';

export { chunkStagedImportRows };
export type { StagedImportRowInput };

export const OPENING_STOCK_IMPORT_REQUIRED_COLUMNS = [
  'sku',
  'quantity',
  'unit',
  'unit_cost',
] as const;

export const OPENING_STOCK_IMPORT_OPTIONAL_COLUMNS = [
  'unit_code',
  'unit_name',
  'batch_number',
  'expiry_date',
  'manufactured_date',
  'notes',
] as const;

export const OPENING_STOCK_IMPORT_KNOWN_COLUMNS = new Set<string>([
  ...OPENING_STOCK_IMPORT_REQUIRED_COLUMNS,
  ...OPENING_STOCK_IMPORT_OPTIONAL_COLUMNS,
]);

export type OpeningStockParseFailureReason =
  | 'empty_file'
  | 'missing_headers'
  | 'duplicate_headers'
  | 'missing_required_columns'
  | 'empty_data_rows'
  | 'too_many_rows'
  | 'malformed_csv'
  | 'malformed_xlsx';

export type OpeningStockParseResult =
  | {
      ok: true;
      headers: string[];
      rows: StagedImportRowInput[];
      rowCount: number;
    }
  | {
      ok: false;
      reason: OpeningStockParseFailureReason;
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

function formatUtcIsoDate(date: Date): string {
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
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
    return Number.isNaN(cell.getTime()) ? '' : formatUtcIsoDate(cell);
  }
  return String(cell);
}

function isBlankRow(cells: readonly string[]): boolean {
  return cells.every((c) => c.trim().length === 0);
}

function mapMatrixToOpeningStockRows(matrix: string[][]): OpeningStockParseResult {
  let headerIdx = 0;
  while (headerIdx < matrix.length && isBlankRow(matrix[headerIdx] ?? [])) {
    headerIdx += 1;
  }

  if (headerIdx >= matrix.length) {
    return { ok: false, reason: 'missing_headers' };
  }

  const rawHeaders = matrix[headerIdx] ?? [];
  const normalizedHeaders = rawHeaders.map(normalizeHeaderName);

  let lastNonEmptyHeader = normalizedHeaders.length - 1;
  while (lastNonEmptyHeader >= 0 && normalizedHeaders[lastNonEmptyHeader] === '') {
    lastNonEmptyHeader -= 1;
  }
  const activeHeaders = normalizedHeaders.slice(0, lastNonEmptyHeader + 1);
  if (activeHeaders.length === 0) {
    return { ok: false, reason: 'missing_headers' };
  }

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

  const missing: string[] = [];
  for (const req of OPENING_STOCK_IMPORT_REQUIRED_COLUMNS) {
    if (req === 'unit') {
      const hasUnit = seen.has('unit') || seen.has('unit_code') || seen.has('unit_name');
      if (!hasUnit) {
        missing.push('unit');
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
      if (!key || !OPENING_STOCK_IMPORT_KNOWN_COLUMNS.has(key)) {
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
 * Parses a pre-validated CSV or XLSX Opening Stock Import file while strictly preserving
 * exact decimal strings (`trim: false`, `parseNumber: (raw) => raw`), exact SKUs & batch numbers,
 * and strict UTC `YYYY-MM-DD` date strings for Excel Date cells.
 *
 * Client parsing is strictly for structured staging; PostgreSQL `rpc_finalize_import_validation`
 * performs authoritative product resolution, grouping by `target_product_id`, and validation.
 */
export async function parseOpeningStockImportBytes(
  bytes: Uint8Array,
  format: ImportFileFormat,
): Promise<OpeningStockParseResult> {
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
    return mapMatrixToOpeningStockRows(matrix);
  }

  try {
    const { readSheet } = await import('read-excel-file/universal');
    const rawRows = await readSheet<string | Date | boolean | null>(bytes, 1, {
      trim: false,
      parseNumber: (raw) => raw,
    });
    const matrix = rawRows.map((row) => row.map((cell) => cellToRawString(cell)));
    return mapMatrixToOpeningStockRows(matrix);
  } catch {
    return { ok: false, reason: 'malformed_xlsx' };
  }
}

export interface OpeningStockClientGroupSummary {
  skuKey: string;
  displaySku: string;
  firstRowNumber: number;
  rowNumbers: number[];
}

/**
 * Deterministic non-authoritative client preview helper showing how rows cluster by trimmed SKU
 * in source row order. Authoritative grouping is always enforced in PostgreSQL by `target_product_id`.
 */
export function groupOpeningStockRowsBySkuPreview(
  rows: readonly StagedImportRowInput[],
): OpeningStockClientGroupSummary[] {
  const map = new Map<string, OpeningStockClientGroupSummary>();
  for (const row of rows) {
    const displaySku = (row.rawPayload.sku ?? '').trim();
    const skuKey = displaySku.toLowerCase();
    const existing = map.get(skuKey);
    if (existing) {
      existing.rowNumbers.push(row.rowNumber);
    } else {
      map.set(skuKey, {
        skuKey,
        displaySku,
        firstRowNumber: row.rowNumber,
        rowNumbers: [row.rowNumber],
      });
    }
  }
  return Array.from(map.values()).sort((a, b) => a.firstRowNumber - b.firstRowNumber);
}
