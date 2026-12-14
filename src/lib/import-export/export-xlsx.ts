/**
 * M4 Phase 4E — XLSX writer for exports (Node runtime only; used by `GET /api/exports/[dataset]`).
 *
 * Cell typing rules:
 * - `text` columns (incl. SKU, barcodes, symbology, names, raw import values) are ALWAYS explicit
 *   shared-string cells (`t="s"`) holding the exact original value. Strings are never written as
 *   formulas, so formula-like values such as `=HYPERLINK(...)` stay inert text and round-trip exactly.
 * - `decimal` columns become numeric cells only when the exact PostgreSQL text is representable as an
 *   IEEE-754 double at its scale (<= 15 significant digits); otherwise the exact text is written as a
 *   string cell. The displayed scale matches the database scale (e.g. `0.0000`).
 * - `integer` columns become numeric cells under the same exactness guard.
 * - `date` columns become real Excel date cells (`yyyy-mm-dd`) built from UTC midnight, so no
 *   timezone shift can move the calendar day.
 */
import writeXlsxFile from 'write-excel-file/node';
import type { Cell, Row } from 'write-excel-file/node';
import {
  type ExportColumnKind,
  type ExportTable,
  decimalScale,
  excelNumberFormatForScale,
  isIsoCalendarDate,
  losslessNumberFromDecimal,
} from '@/lib/import-export/export-format';

const XLSX_DATE_FORMAT = 'yyyy-mm-dd';

export function buildXlsxCell(kind: ExportColumnKind, value: string | null): Cell {
  if (value === null) {
    return null;
  }
  if (kind === 'decimal' || kind === 'integer') {
    const n = losslessNumberFromDecimal(value);
    if (n !== null && (kind === 'decimal' || decimalScale(value) === 0)) {
      return { value: n, type: Number, format: excelNumberFormatForScale(decimalScale(value)) };
    }
    return { value, type: String };
  }
  if (kind === 'date' && isIsoCalendarDate(value)) {
    const [y, m, d] = value.split('-').map((part) => Number.parseInt(part, 10)) as [
      number,
      number,
      number,
    ];
    return { value: new Date(Date.UTC(y, m - 1, d)), type: Date, format: XLSX_DATE_FORMAT };
  }
  return { value, type: String };
}

export function buildXlsxSheetData(table: ExportTable): Row[] {
  const header: Row = table.columns.map((c) => ({
    value: c.key,
    type: String,
    fontWeight: 'bold' as const,
  }));
  const body: Row[] = table.rows.map((row) => {
    if (row.length !== table.columns.length) {
      throw new Error('EXPORT_ROW_WIDTH_MISMATCH');
    }
    return table.columns.map((c, i) => buildXlsxCell(c.kind, row[i] ?? null));
  });
  return [header, ...body];
}

export async function serializeExportXlsx(table: ExportTable): Promise<Uint8Array> {
  const data = buildXlsxSheetData(table);
  const buffer = await writeXlsxFile(data, {
    sheet: table.dataset.slice(0, 31),
    dateFormat: XLSX_DATE_FORMAT,
    stickyRowsCount: 1,
    columns: table.columns.map((c) => ({ width: c.kind === 'text' ? 24 : 16 })),
  }).toBuffer();
  return new Uint8Array(buffer);
}
