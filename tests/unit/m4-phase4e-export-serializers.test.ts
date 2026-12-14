// @vitest-environment node
import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import {
  CSV_BOM,
  EXPORT_COLUMNS,
  EXPORT_MAX_ROWS,
  type ExportTable,
  buildContentDisposition,
  buildExportFilename,
  countSignificantDigits,
  filenameFromContentDisposition,
  isFormulaLikeText,
  isIsoCalendarDate,
  losslessNumberFromDecimal,
  neutralizeCsvFormula,
  readExportResponseMeta,
  sanitizeExportFilename,
  serializeCsvCell,
  serializeExportCsv,
} from '@/lib/import-export/export-format';
import {
  loadImportErrorsExport,
  loadSnapshotExport,
  mapExportError,
} from '@/lib/import-export/export-server';
import { buildXlsxCell, serializeExportXlsx } from '@/lib/import-export/export-xlsx';
import {
  PRODUCTS_IMPORT_KNOWN_COLUMNS,
  parseProductsImportBytes,
} from '@/lib/import-export/products-parser';

const PRODUCT_ROW = [
  '=HYPERLINK("http://evil","x")',
  '-SKU-001',
  'pcs',
  '2.5000',
  'false',
  '0012345678905',
  'EAN_13',
  'CODE_128:AbC-12x;UNKNOWN:000777',
  'Minuman, "Dingin"',
  'Baris 1\nBaris 2 — ünïcödé 日本語 🍵',
  '99999999999999.9999',
  '0.0000',
  'active',
  '[{"symbology":"CODE_128","barcode":"AbC-12x"},{"symbology":"UNKNOWN","barcode":"000777"}]',
] as const;

function productsTable(rows: ReadonlyArray<ReadonlyArray<string | null>>): ExportTable {
  return { dataset: 'products', columns: EXPORT_COLUMNS.products, rows };
}

/** Minimal RFC 4180 reader used only to verify the writer (handles quotes, CRLF, embedded LF). */
function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(cell);
      out.push(row);
      row = [];
      cell = '';
      i += 1;
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    out.push(row);
  }
  return out;
}

async function unzipSheetXml(bytes: Uint8Array): Promise<{ sheet: string; shared: string }> {
  const files = unzipSync(bytes);
  return {
    sheet: strFromU8(files['xl/worksheets/sheet1.xml'] ?? new Uint8Array()),
    shared: strFromU8(files['xl/sharedStrings.xml'] ?? new Uint8Array()),
  };
}

describe('Phase 4E CSV formula-injection protection', () => {
  it.each([
    ['=1+1', "'=1+1"],
    ['+1', "'+1"],
    ['-1', "'-1"],
    ['@SUM(A1)', "'@SUM(A1)"],
    ['\tTAB', "'\tTAB"],
    ['\rCR', "'\rCR"],
    ['\nLF', "'\nLF"],
    ['＝1+1', "'＝1+1"],
    ['＋1', "'＋1"],
    ['－1', "'－1"],
    ['＠x', "'＠x"],
    ['  =1', "'  =1"],
    ['　=1', "'　=1"],
  ])('prefixes formula-like text %j', (input, expected) => {
    expect(isFormulaLikeText(input)).toBe(true);
    expect(neutralizeCsvFormula(input)).toBe(expected);
  });

  it.each(['SKU-1', 'a=b', '0012', 'Kopi', '', ' plain'])('leaves safe text %j unchanged', (v) => {
    expect(neutralizeCsvFormula(v)).toBe(v);
  });

  it('protects SKU and barcode text columns too, but never validated numeric cells', () => {
    expect(serializeCsvCell('text', '-SKU-001')).toBe("'-SKU-001");
    expect(serializeCsvCell('text', '+62812')).toBe("'+62812");
    expect(serializeCsvCell('decimal', '-0.5000')).toBe('-0.5000');
    expect(serializeCsvCell('integer', '-3')).toBe('-3');
    // A non-numeric value in a numeric column is treated as untrusted text.
    expect(serializeCsvCell('decimal', '=1+1')).toBe("'=1+1");
  });

  it('prevents delimiter, quote and newline breakout', () => {
    const csv = serializeExportCsv(
      productsTable([
        [
          'a,b',
          'q"uote',
          'line\r\nbreak',
          '1.0000',
          'x',
          '",=cmd',
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
        ],
      ]),
    );
    const parsed = parseCsv(csv.slice(CSV_BOM.length));
    expect(parsed).toHaveLength(2);
    expect(parsed[1]).toHaveLength(14);
    expect(parsed[1]?.slice(0, 6)).toEqual([
      'a,b',
      'q"uote',
      'line\r\nbreak',
      '1.0000',
      'x',
      '",=cmd',
    ]);
  });

  it('quote breakout attempt cannot inject a formula cell', () => {
    const csv = serializeExportCsv(
      productsTable([
        [
          'x",=HYPERLINK("a")',
          '=cmd|" /C calc"!A0',
          'u',
          '0',
          'false',
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
        ],
      ]),
    );
    const parsed = parseCsv(csv.slice(CSV_BOM.length));
    expect(parsed[1]?.[0]).toBe('x",=HYPERLINK("a")');
    expect(parsed[1]?.[1]).toBe('\'=cmd|" /C calc"!A0');
    for (const cell of parsed[1] ?? []) {
      expect(/^[=+\-@]/.test(cell)).toBe(false);
    }
  });
});

describe('Phase 4E CSV serialization', () => {
  it('writes UTF-8 BOM, the exact column header contract and CRLF endings', () => {
    const csv = serializeExportCsv(productsTable([PRODUCT_ROW]));
    expect(csv.startsWith(CSV_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const parsed = parseCsv(csv.slice(1));
    expect(parsed[0]).toEqual(EXPORT_COLUMNS.products.map((c) => c.key));
  });

  it('preserves leading zeros, Code 128 case, secondary barcodes, NUMERIC scale and Unicode', () => {
    const parsed = parseCsv(serializeExportCsv(productsTable([PRODUCT_ROW])).slice(1));
    const row = parsed[1] ?? [];
    expect(row[5]).toBe('0012345678905');
    expect(row[6]).toBe('EAN_13');
    expect(row[7]).toBe('CODE_128:AbC-12x;UNKNOWN:000777');
    expect(row[3]).toBe('2.5000');
    expect(row[10]).toBe('99999999999999.9999');
    expect(row[11]).toBe('0.0000');
    expect(row[9]).toBe('Baris 1\nBaris 2 — ünïcödé 日本語 🍵');
    expect(row[8]).toBe('Minuman, "Dingin"');
    expect(row[1]).toBe("'-SKU-001");
    expect(row[0]).toBe('\'=HYPERLINK("http://evil","x")');
  });

  it('round-trips through the real Products Import parser (CSV) — documented apostrophe limitation', async () => {
    const bytes = new TextEncoder().encode(serializeExportCsv(productsTable([PRODUCT_ROW])));
    const parsed = await parseProductsImportBytes(bytes, 'csv');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const payload = parsed.rows[0]?.rawPayload ?? {};
    expect(payload.barcode).toBe('0012345678905');
    expect(payload.secondary_barcodes).toBe('CODE_128:AbC-12x;UNKNOWN:000777');
    expect(payload.purchase_price).toBe('99999999999999.9999');
    // Formula-like identifiers keep the protective apostrophe in CSV (not an exact round-trip).
    expect(payload.sku).toBe("'-SKU-001");
  });

  it('serializes empty results as header-only and NULL as empty cells', () => {
    const csv = serializeExportCsv(productsTable([]));
    expect(parseCsv(csv.slice(1))).toHaveLength(1);
    const withNull = serializeExportCsv(
      productsTable([
        ['n', 's', 'u', '0', 'false', null, null, null, null, null, null, null, 'active', '[]'],
      ]),
    );
    expect(parseCsv(withNull.slice(1))[1]?.[5]).toBe('');
  });

  it('rejects rows whose width does not match the column contract', () => {
    expect(() => serializeExportCsv(productsTable([['only-one']]))).toThrow(
      'EXPORT_ROW_WIDTH_MISMATCH',
    );
  });

  it('handles exactly 10,000 rows', () => {
    const rows = Array.from({ length: EXPORT_MAX_ROWS }, (_, i) => [
      `P${i}`,
      `SKU-${String(i).padStart(5, '0')}`,
      'pcs',
      '0.0000',
      'false',
      null,
      null,
      null,
      null,
      null,
      '1.0000',
      '2.0000',
      'active',
      '[]',
    ]);
    const csv = serializeExportCsv(productsTable(rows));
    const lines = csv.split('\r\n');
    expect(lines).toHaveLength(EXPORT_MAX_ROWS + 2); // header + rows + trailing ''
    expect(lines[1]).toContain('SKU-00000');
    expect(lines[EXPORT_MAX_ROWS]).toContain('SKU-09999');
  });
});

describe('Phase 4E XLSX cell typing', () => {
  it('writes every text column (incl. SKU and barcodes) as an explicit string cell', () => {
    expect(buildXlsxCell('text', '0012345678905')).toEqual({
      value: '0012345678905',
      type: String,
    });
    expect(buildXlsxCell('text', '=1+1')).toEqual({ value: '=1+1', type: String });
    expect(buildXlsxCell('text', null)).toBeNull();
  });

  it('types decimals as numbers only when exactly representable; otherwise exact text', () => {
    expect(buildXlsxCell('decimal', '1234.5678')).toEqual({
      value: 1234.5678,
      type: Number,
      format: '0.0000',
    });
    expect(buildXlsxCell('decimal', '0.0000')).toEqual({
      value: 0,
      type: Number,
      format: '0.0000',
    });
    expect(buildXlsxCell('decimal', '-0.5000')).toEqual({
      value: -0.5,
      type: Number,
      format: '0.0000',
    });
    expect(buildXlsxCell('decimal', '99999999999999.9999')).toEqual({
      value: '99999999999999.9999',
      type: String,
    });
    expect(buildXlsxCell('integer', '-12')).toEqual({ value: -12, type: Number, format: '0' });
  });

  it('writes dates as real date cells at UTC midnight (no timezone shift)', () => {
    const cell = buildXlsxCell('date', '2027-01-31') as {
      value: Date;
      type: unknown;
      format: string;
    };
    expect(cell.type).toBe(Date);
    expect(cell.format).toBe('yyyy-mm-dd');
    expect(cell.value.toISOString()).toBe('2027-01-31T00:00:00.000Z');
    expect(buildXlsxCell('date', '2027-02-30')).toEqual({ value: '2027-02-30', type: String });
  });

  it('produces a workbook with shared-string cells and NO formula elements', async () => {
    const bytes = await serializeExportXlsx(productsTable([PRODUCT_ROW]));
    const { sheet, shared } = await unzipSheetXml(bytes);
    expect(sheet).not.toMatch(/<f[ >]/);
    expect(shared).toContain('<t>=HYPERLINK("http://evil","x")</t>');
    expect(shared).toContain('0012345678905');
    expect(shared).toContain('AbC-12x');
    expect(shared).toContain('日本語 🍵');
    // B2 (SKU) and F2 (barcode) are string cells.
    expect(sheet).toMatch(/<c r="B2"[^>]*t="s"/);
    expect(sheet).toMatch(/<c r="F2"[^>]*t="s"/);
  });

  it('round-trips EXACT values through the real Products Import parser (XLSX)', async () => {
    const bytes = await serializeExportXlsx(productsTable([PRODUCT_ROW]));
    const parsed = await parseProductsImportBytes(bytes, 'xlsx');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const payload = parsed.rows[0]?.rawPayload ?? {};
    expect(payload.sku).toBe('-SKU-001');
    expect(payload.product_name).toBe('=HYPERLINK("http://evil","x")');
    expect(payload.barcode).toBe('0012345678905');
    expect(payload.barcode_symbology).toBe('EAN_13');
    expect(payload.secondary_barcodes).toBe('CODE_128:AbC-12x;UNKNOWN:000777');
    expect(payload.purchase_price).toBe('99999999999999.9999');
    // Exactly representable decimals are typed numeric cells (displayed with the DB scale): the value is
    // exact, the trailing-zero text is a display format. Non-representable values stay exact text.
    expect(payload.selling_price).toBe('0');
    expect(payload.minimum_stock).toBe('2.5');
    expect(payload.description).toBe('Baris 1\nBaris 2 — ünïcödé 日本語 🍵');
  });
});

describe('Phase 4E exact-number guard', () => {
  it('counts significant digits and refuses lossy conversions', () => {
    expect(countSignificantDigits('0012.3400')).toBe(6);
    expect(losslessNumberFromDecimal('123456789012345')).toBe(123456789012345);
    expect(losslessNumberFromDecimal('1234567890123456')).toBeNull();
    expect(losslessNumberFromDecimal('0.1000')).toBe(0.1);
    expect(losslessNumberFromDecimal('1e5')).toBeNull();
    expect(losslessNumberFromDecimal('12,5')).toBeNull();
  });

  it('validates calendar dates strictly', () => {
    expect(isIsoCalendarDate('2028-02-29')).toBe(true);
    expect(isIsoCalendarDate('2027-02-29')).toBe(false);
    expect(isIsoCalendarDate('2027-1-01')).toBe(false);
  });
});

describe('Phase 4E filenames and headers', () => {
  it.each([
    ['../../etc/passwd', 'csv', 'passwd.csv'],
    ['..\\..\\win.ini', 'xlsx', 'win.ini.xlsx'],
    ['a"b\r\nSet-Cookie: x=1', 'csv', 'a_b_Set-Cookie_x_1.csv'],
    ['reports/../../stock.csv', 'csv', 'stock.csv'],
    ['.hidden', 'csv', 'hidden.csv'],
    ['', 'xlsx', 'stockwise_export.xlsx'],
    ['laporan stok ünï.csv', 'csv', 'laporan_stok_uni.csv'],
  ] as const)('sanitizes %j', (input, format, expected) => {
    expect(sanitizeExportFilename(input, format)).toBe(expected);
  });

  it('bounds filename length', () => {
    const name = sanitizeExportFilename('x'.repeat(500), 'csv');
    expect(name.length).toBeLessThanOrEqual(120);
    expect(name.endsWith('.csv')).toBe(true);
  });

  it('builds meaningful filenames from dataset, range and business-local time', () => {
    expect(
      buildExportFilename({
        dataset: 'stock_in',
        format: 'csv',
        generatedAt: '2026-12-14T21:05:09+07:00',
        from: '2026-12-01',
        to: '2026-12-14',
      }),
    ).toBe('stockwise_stock_in_2026-12-01_to_2026-12-14_20261214_210509.csv');
    expect(
      buildExportFilename({
        dataset: 'import_errors',
        format: 'xlsx',
        generatedAt: '2026-12-14T08:00:00',
        jobId: 'a1b2c3d4-0000-4000-8000-000000000000',
      }),
    ).toBe('stockwise_import_errors_a1b2c3d4_20261214_080000.xlsx');
  });

  it('builds an injection-free Content-Disposition and parses it back', () => {
    const header = buildContentDisposition('evil"\r\nSet-Cookie: x=1.csv', 'csv');
    expect(header).not.toMatch(/[\r\n]/);
    expect(header).toMatch(
      /^attachment; filename="[A-Za-z0-9._-]+"; filename\*=UTF-8''[A-Za-z0-9._%-]+$/,
    );
    expect(filenameFromContentDisposition(header)).toBe('evil_Set-Cookie_x_1.csv');
  });

  it('reads truncation metadata strictly', () => {
    const h = new Headers({
      'X-Export-Row-Count': '10000',
      'X-Export-Truncated': 'true',
      'X-Export-Limit': '10000',
    });
    expect(readExportResponseMeta(h)).toEqual({
      rowCount: 10000,
      truncated: true,
      limit: 10000,
      jsonOnlyBarcodes: 0,
    });
    const bad = new Headers({ 'X-Export-Row-Count': '1e4', 'X-Export-Truncated': 'TRUE' });
    expect(readExportResponseMeta(bad)).toMatchObject({ rowCount: null, truncated: false });
  });
});

function fakeRpcClient(handler: (fn: string, args: Record<string, unknown>) => unknown) {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  return {
    calls,
    client: {
      rpc: async (fn: string, args: Record<string, unknown>) => {
        calls.push({ fn, args });
        return { data: handler(fn, args), error: null };
      },
    } as never,
  };
}

describe('Phase 4E snapshot export loader (truncation metadata & contract guard)', () => {
  const columns = EXPORT_COLUMNS.current_stock.map((c) => c.key);
  const row = [
    'SKU',
    'n',
    null,
    'pcs',
    'active',
    '1.0000',
    '1.0000',
    '1.0000',
    '0.0000',
    'in_stock',
  ];

  it('passes the 10,000 limit and reports truncation from the database probe', async () => {
    const rows = Array.from({ length: EXPORT_MAX_ROWS }, () => row);
    const { client, calls } = fakeRpcClient(() => ({
      columns,
      rows,
      row_count: EXPORT_MAX_ROWS,
      truncated: true,
      generated_at: '2026-12-14T10:00:00+07:00',
    }));
    const result = await loadSnapshotExport(client, {
      dataset: 'current_stock',
      locationId: 'loc',
      includeArchived: false,
      from: null,
      to: null,
    });
    expect(calls).toHaveLength(1); // one statement snapshot, no N+1
    expect(calls[0]?.args.p_limit).toBe(EXPORT_MAX_ROWS);
    expect(result.rowCount).toBe(EXPORT_MAX_ROWS);
    expect(result.truncated).toBe(true);
  });

  it('exactly 10,000 rows without more data is NOT truncated', async () => {
    const rows = Array.from({ length: EXPORT_MAX_ROWS }, () => row);
    const { client } = fakeRpcClient(() => ({
      columns,
      rows,
      row_count: EXPORT_MAX_ROWS,
      truncated: false,
    }));
    const result = await loadSnapshotExport(client, {
      dataset: 'current_stock',
      locationId: 'loc',
      includeArchived: false,
      from: null,
      to: null,
    });
    expect(result.truncated).toBe(false);
  });

  it('refuses a column contract drift or non-text cells (never serializes guessed data)', async () => {
    const drift = fakeRpcClient(() => ({
      columns: [...columns].reverse(),
      rows: [],
      row_count: 0,
      truncated: false,
    }));
    await expect(
      loadSnapshotExport(drift.client, {
        dataset: 'current_stock',
        locationId: 'l',
        includeArchived: false,
        from: null,
        to: null,
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    const numeric = fakeRpcClient(() => ({
      columns,
      rows: [[...row.slice(0, 5), 1, ...row.slice(6)]],
      row_count: 1,
      truncated: false,
    }));
    await expect(
      loadSnapshotExport(numeric.client, {
        dataset: 'current_stock',
        locationId: 'l',
        includeArchived: false,
        from: null,
        to: null,
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('maps database export failures to structured codes without SQL text', () => {
    expect(
      mapExportError({
        code: '55P03',
        message: 'x',
        details: 'stockwise_code=EXPORT_SYSTEM_UNAVAILABLE',
      }),
    ).toEqual({
      status: 503,
      body: {
        ok: false,
        code: 'MAINTENANCE_ACTIVE',
        messageKey: 'importExport.export.errors.systemUnavailable',
      },
    });
    expect(
      mapExportError({
        code: '23514',
        message: 'Feature import_export ...',
        details: 'stockwise_code=IMPORT_EXPORT_DISABLED',
      }),
    ).toMatchObject({
      status: 403,
      body: { code: 'FEATURE_DISABLED' },
    });
    expect(
      mapExportError({
        code: '42501',
        message: 'Only the Owner',
        details: 'stockwise_code=FORBIDDEN',
      }),
    ).toMatchObject({
      status: 403,
      body: { code: 'FORBIDDEN' },
    });
    const internal = mapExportError(new Error('relation "public.secret" does not exist'));
    expect(JSON.stringify(internal.body)).not.toContain('public.secret');
  });
});

describe('Phase 4E import errors loader', () => {
  function pagedErrors(total: number) {
    return fakeRpcClient((_fn, args) => {
      const after = Number(args.p_after_row_number);
      const limit = Number(args.p_limit);
      const rows = [];
      for (let n = after + 1; n <= Math.min(total, after + limit); n += 1) {
        rows.push({
          row_number: n,
          validation_status: 'invalid',
          errors: [
            {
              code: 'INVALID_BARCODE',
              message_key: 'importExport.rowErrors.invalidBarcode',
              field: 'barcode',
              params: {},
            },
          ],
          raw_payload: { sku: n === 1 ? '=evil' : `S${n}`, barcode: '007' },
          target_product_sku: null,
        });
      }
      const last = rows.at(-1)?.row_number ?? after;
      return { rows, has_more: last < total, next_after_row_number: last < total ? last : null };
    });
  }

  it('localizes messages, keeps raw values exact and uses keyset pages of 500', async () => {
    const { client, calls } = pagedErrors(3);
    const result = await loadImportErrorsExport(client, {
      jobId: 'j',
      locale: 'en',
      generatedAt: '2026-12-14T00:00:00',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args.p_limit).toBe(500);
    expect(result.rowCount).toBe(3);
    expect(result.truncated).toBe(false);
    const first = result.table.rows[0] ?? [];
    expect(first[0]).toBe('1');
    expect(first[2]).toBe('=evil');
    expect(first[3]).toBe('INVALID_BARCODE');
    expect(first[4]).toBe('barcode');
    expect(first[5]).not.toBe('INVALID_BARCODE');
    expect(JSON.parse(first[6] ?? '{}')).toEqual({ sku: '=evil', barcode: '007' });
    const csv = serializeExportCsv(result.table);
    expect(csv).toContain("'=evil");
  });

  it('stops at 10,000 rows and flags truncation for 10,001 error rows', async () => {
    const { client, calls } = pagedErrors(EXPORT_MAX_ROWS + 1);
    const result = await loadImportErrorsExport(client, {
      jobId: 'j',
      locale: 'id',
      generatedAt: '2026-12-14T00:00:00',
    });
    expect(result.rowCount).toBe(EXPORT_MAX_ROWS);
    expect(result.truncated).toBe(true);
    expect(calls.length).toBeLessThanOrEqual(22);
  });

  it('exactly 10,000 error rows are not truncated', async () => {
    const { client } = pagedErrors(EXPORT_MAX_ROWS);
    const result = await loadImportErrorsExport(client, {
      jobId: 'j',
      locale: 'id',
      generatedAt: '2026-12-14T00:00:00',
    });
    expect(result.rowCount).toBe(EXPORT_MAX_ROWS);
    expect(result.truncated).toBe(false);
  });
});

describe('Phase 4E lossless secondary barcodes (secondary_barcodes_json)', () => {
  const ENTRIES = [
    { symbology: 'CODE_128', barcode: 'AB;12' },
    { symbology: 'UNKNOWN', barcode: '0007:x' },
    { symbology: 'CODE_128', barcode: 'aB,"q"\\;Z' },
    { symbology: 'UNKNOWN', barcode: '日本;🍵' },
  ];
  const JSON_CELL = JSON.stringify(ENTRIES);
  const LEGACY_CELL = 'UNKNOWN:0007:x';
  const row = [
    'Kopi',
    'SKU-JSON-01',
    'pcs',
    '0.0000',
    'false',
    'P;1',
    'CODE_128',
    LEGACY_CELL,
    null,
    null,
    '0.0000',
    '0.0000',
    'active',
    JSON_CELL,
  ];

  it('appends secondary_barcodes_json as the last products text column and the parser accepts it', async () => {
    const last = EXPORT_COLUMNS.products[EXPORT_COLUMNS.products.length - 1];
    expect(last).toEqual({ key: 'secondary_barcodes_json', kind: 'text' });
    expect(PRODUCTS_IMPORT_KNOWN_COLUMNS.has('secondary_barcodes_json')).toBe(true);
    // The JSON and legacy cells can never start with a formula trigger, so CSV never alters them.
    expect(isFormulaLikeText(JSON_CELL)).toBe(false);
    expect(isFormulaLikeText(LEGACY_CELL)).toBe(false);
  });

  it('CSV: JSON with quotes, commas, backslashes, ";" and Unicode survives the real import parser exactly', async () => {
    const csv = serializeExportCsv(productsTable([row]));
    const parsed = await parseProductsImportBytes(new TextEncoder().encode(csv), 'csv');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const payload = parsed.rows[0]!.rawPayload;
    expect(payload.secondary_barcodes_json).toBe(JSON_CELL);
    expect(payload.secondary_barcodes).toBe(LEGACY_CELL);
    expect(payload.barcode).toBe('P;1');
    expect(JSON.parse(payload.secondary_barcodes_json!)).toEqual(ENTRIES);
    expect(ENTRIES[2]!.barcode).toBe('aB,"q"\\;Z');
  });

  it('XLSX: the JSON cell is a string cell and survives the real import parser exactly', async () => {
    const bytes = await serializeExportXlsx(productsTable([row]));
    const { sheet } = await unzipSheetXml(bytes);
    expect(sheet).toMatch(/<c r="N2"[^>]* t="s"/);
    expect(sheet).not.toMatch(/<f[ >]/);
    const parsed = await parseProductsImportBytes(bytes, 'xlsx');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.rows[0]!.rawPayload.secondary_barcodes_json).toBe(JSON_CELL);
    expect(parsed.rows[0]!.rawPayload.secondary_barcodes).toBe(LEGACY_CELL);
  });

  it('old files without the column stage no secondary_barcodes_json key (legacy behaviour)', async () => {
    const csv =
      'product_name,sku,base_unit,minimum_stock,tracks_expiry,secondary_barcodes\r\n' +
      'Teh,SKU-OLD,pcs,0,false,CODE_128:A1;00123\r\n';
    const parsed = await parseProductsImportBytes(new TextEncoder().encode(csv), 'csv');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.rows[0]!.rawPayload).toEqual({
      product_name: 'Teh',
      sku: 'SKU-OLD',
      base_unit: 'pcs',
      minimum_stock: '0',
      tracks_expiry: 'false',
      secondary_barcodes: 'CODE_128:A1;00123',
    });
  });

  it('reports the JSON-only barcode count from the RPC and the response header', async () => {
    const supabase = {
      rpc: vi.fn(async () => ({
        data: {
          dataset: 'products',
          columns: EXPORT_COLUMNS.products.map((c) => c.key),
          rows: [row],
          row_count: 1,
          truncated: false,
          limit: 10000,
          json_only_secondary_barcodes: 2,
        },
        error: null,
      })),
    };
    const result = await loadSnapshotExport(supabase as never, {
      dataset: 'products',
      locationId: '00000000-0000-4000-8000-000000000201',
      includeArchived: false,
      from: null,
      to: null,
    });
    expect(result.jsonOnlyBarcodes).toBe(2);
    const meta = readExportResponseMeta(
      new Headers({ 'X-Export-Json-Only-Barcodes': '2', 'X-Export-Row-Count': '1' }),
    );
    expect(meta.jsonOnlyBarcodes).toBe(2);
  });
});
