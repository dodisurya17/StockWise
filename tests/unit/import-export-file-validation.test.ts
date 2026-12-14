import { describe, expect, it } from 'vitest';
import {
  getImportFileExtension,
  validateImportFile,
  validateImportFileMetadata,
} from '@/lib/import-export/file-validation';
import { IMPORT_MAX_FILE_BYTES } from '@/lib/import-export/limits';

const enc = new TextEncoder();

interface FakeEntry {
  name: string;
  data?: Uint8Array;
  flags?: number;
  method?: number;
  /** Declared sizes override (for bomb tests). */
  declaredUncompressed?: number;
  declaredCompressed?: number;
}

function u16(n: number) {
  return [n & 0xff, (n >> 8) & 0xff];
}
function u32(n: number) {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}

/** Builds a structurally valid ZIP (stored entries; CRC is irrelevant to the header-only validator). */
function buildZip(entries: FakeEntry[]): Uint8Array {
  const chunks: number[] = [];
  const central: number[] = [];
  for (const e of entries) {
    const name = [...enc.encode(e.name)];
    const base = [...(e.data ?? enc.encode('<x/>'))];
    // Physically write the declared compressed length so only the size-policy checks can fire.
    const data =
      e.declaredCompressed !== undefined
        ? Array.from({ length: e.declaredCompressed }, (_, i) => base[i % base.length] ?? 0)
        : base;
    const method = e.method ?? 0;
    const flags = e.flags ?? 0;
    const comp = e.declaredCompressed ?? data.length;
    const uncomp = e.declaredUncompressed ?? data.length;
    const offset = chunks.length;
    chunks.push(
      ...u32(0x04034b50),
      ...u16(20),
      ...u16(flags),
      ...u16(method),
      ...u16(0),
      ...u16(0),
      ...u32(0),
      ...u32(comp),
      ...u32(uncomp),
      ...u16(name.length),
      ...u16(0),
      ...name,
    );
    for (const byte of data) chunks.push(byte);
    central.push(
      ...u32(0x02014b50),
      ...u16(20),
      ...u16(20),
      ...u16(flags),
      ...u16(method),
      ...u16(0),
      ...u16(0),
      ...u32(0),
      ...u32(comp),
      ...u32(uncomp),
      ...u16(name.length),
      ...u16(0),
      ...u16(0),
      ...u16(0),
      ...u16(0),
      ...u32(0),
      ...u32(offset),
      ...name,
    );
  }
  const cdOffset = chunks.length;
  return Uint8Array.from([
    ...chunks,
    ...central,
    ...u32(0x06054b50),
    ...u16(0),
    ...u16(0),
    ...u16(entries.length),
    ...u16(entries.length),
    ...u32(central.length),
    ...u32(cdOffset),
    ...u16(0),
  ]);
}

const VALID_PARTS: FakeEntry[] = [
  { name: '[Content_Types].xml' },
  { name: '_rels/.rels' },
  { name: 'xl/workbook.xml' },
  { name: 'xl/_rels/workbook.xml.rels' },
  { name: 'xl/worksheets/sheet1.xml' },
];

const xlsx = (extra: FakeEntry[] = [], base = VALID_PARTS) => buildZip([...base, ...extra]);
const meta = (filename: string) => ({ filename, sizeBytes: 1 });
const reason = (r: ReturnType<typeof validateImportFile>) => (r.ok ? 'ok' : r.reason);

describe('import file metadata', () => {
  it('extracts lower-cased extensions', () => {
    expect(getImportFileExtension('A.CSV')).toBe('csv');
    expect(getImportFileExtension('noext')).toBeNull();
    expect(getImportFileExtension('.csv')).toBeNull();
    expect(getImportFileExtension('trail.')).toBeNull();
  });

  it.each([
    ['a.csv', 'csv'],
    ['A.XLSX', 'xlsx'],
  ])('accepts %s', (filename, format) => {
    expect(validateImportFileMetadata({ filename, sizeBytes: 10 })).toEqual({ ok: true, format });
  });

  it.each([
    ['legacy.xls', 'legacy_xls_extension'],
    ['t.xlt', 'legacy_xls_extension'],
    ['macro.xlsm', 'macro_enabled_extension'],
    ['x.xltm', 'macro_enabled_extension'],
    ['x.xlam', 'macro_enabled_extension'],
    ['x.txt', 'unsupported_extension'],
    ['x.csv.exe', 'unsupported_extension'],
    ['noext', 'unsupported_extension'],
    ['', 'invalid_filename'],
    ['a/b.csv', 'invalid_filename'],
    ['a\\b.csv', 'invalid_filename'],
    ['a\u0000.csv', 'invalid_filename'],
    [`${'a'.repeat(256)}.csv`, 'invalid_filename'],
  ])('rejects %j as %s', (filename, expected) => {
    expect(validateImportFileMetadata({ filename, sizeBytes: 10 })).toEqual({
      ok: false,
      reason: expected,
    });
  });

  it('enforces the size cap before reading content', () => {
    expect(validateImportFileMetadata({ filename: 'a.csv', sizeBytes: 0 })).toMatchObject({
      reason: 'empty_file',
    });
    expect(
      validateImportFileMetadata({ filename: 'a.csv', sizeBytes: IMPORT_MAX_FILE_BYTES }),
    ).toMatchObject({ ok: true });
    expect(
      validateImportFileMetadata({ filename: 'a.csv', sizeBytes: IMPORT_MAX_FILE_BYTES + 1 }),
    ).toMatchObject({ reason: 'file_too_large' });
  });
});

describe('CSV content validation', () => {
  const csv = (bytes: Uint8Array | string, name = 'a.csv') =>
    validateImportFile(meta(name), typeof bytes === 'string' ? enc.encode(bytes) : bytes);

  it('accepts UTF-8 text with accents, with and without BOM, CRLF and tabs', () => {
    expect(csv('sku,nama\r\nA1,Kopi Susu é\t\r\n')).toMatchObject({ ok: true, format: 'csv' });
    const withBom = Uint8Array.from([0xef, 0xbb, 0xbf, ...enc.encode('sku\nA1\n')]);
    expect(csv(withBom)).toMatchObject({ ok: true, hasUtf8Bom: true });
  });

  it('takes no declared MIME type as input', () => {
    expect(validateImportFile.length).toBe(2);
  });

  it('rejects invalid UTF-8 (e.g. Windows-1252)', () => {
    expect(reason(csv(Uint8Array.from([0x73, 0x6b, 0x75, 0x0a, 0xe9, 0x0a])))).toBe(
      'csv_invalid_utf8',
    );
  });

  it('rejects UTF-16 BOMs, NUL bytes and control characters', () => {
    expect(reason(csv(Uint8Array.from([0xff, 0xfe, 0x73, 0x00])))).toBe('csv_utf16_encoding');
    expect(reason(csv(Uint8Array.from([0xfe, 0xff, 0x00, 0x73])))).toBe('csv_utf16_encoding');
    expect(reason(csv(Uint8Array.from([0x61, 0x00, 0x62])))).toBe('csv_binary_content');
    expect(reason(csv(Uint8Array.from([0x61, 0x01, 0x62])))).toBe('csv_binary_content');
  });

  it('rejects a BOM-only file as empty and ZIP/OLE2 content masquerading as CSV', () => {
    expect(reason(csv(Uint8Array.from([0xef, 0xbb, 0xbf])))).toBe('empty_file');
    expect(reason(csv(xlsx()))).toBe('content_extension_mismatch');
    expect(reason(csv(Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0])))).toBe(
      'content_extension_mismatch',
    );
  });
});

describe('XLSX content validation', () => {
  const run = (bytes: Uint8Array, name = 'a.xlsx') => validateImportFile(meta(name), bytes);

  it('accepts a structurally valid workbook', () => {
    expect(run(xlsx())).toMatchObject({ ok: true, format: 'xlsx', zipEntryCount: 5 });
  });

  it('accepts a real workbook produced by write-excel-file', async () => {
    const { default: writeExcelFile } = await import('write-excel-file/node');
    const buffer = await writeExcelFile([[{ value: 'sku' }], [{ value: 'A1' }]]).toBuffer();
    expect(run(new Uint8Array(buffer))).toMatchObject({ ok: true, format: 'xlsx' });
  });

  it('rejects OLE2 (legacy .xls or encrypted) and non-ZIP content', () => {
    const ole = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
    expect(reason(run(ole))).toBe('xlsx_legacy_ole2');
    expect(reason(run(enc.encode('sku,name\nA,B\n')))).toBe('xlsx_not_zip');
    expect(reason(run(Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3])))).toBe(
      'xlsx_zip_malformed',
    );
  });

  it('rejects macro and ActiveX parts regardless of case or directory', () => {
    expect(reason(run(xlsx([{ name: 'xl/vbaProject.bin' }])))).toBe('xlsx_macro_content');
    expect(reason(run(xlsx([{ name: 'XL/VBAPROJECT.BIN' }])))).toBe('xlsx_macro_content');
    expect(reason(run(xlsx([{ name: 'xl/vbaProjectSignature.bin' }])))).toBe('xlsx_macro_content');
    expect(reason(run(xlsx([{ name: 'xl/macrosheets/sheet1.xml' }])))).toBe('xlsx_macro_content');
    expect(reason(run(xlsx([{ name: 'xl/activeX/activeX1.xml' }])))).toBe('xlsx_macro_content');
  });

  it('rejects embedded objects', () => {
    expect(reason(run(xlsx([{ name: 'xl/embeddings/oleObject1.bin' }])))).toBe(
      'xlsx_embedded_objects',
    );
  });

  it('rejects encrypted entries (general-purpose bit 0, 6, 13)', () => {
    for (const flags of [0x1, 0x40, 0x2000]) {
      expect(reason(run(xlsx([{ name: 'xl/sharedStrings.xml', flags }])))).toBe('xlsx_encrypted');
    }
  });

  it('rejects unsupported compression methods and ZIP64', () => {
    expect(reason(run(xlsx([{ name: 'xl/x.xml', method: 99 }])))).toBe(
      'xlsx_unsupported_compression',
    );
    expect(reason(run(xlsx([{ name: 'xl/x.xml', declaredUncompressed: 0xffffffff }])))).toBe(
      'xlsx_zip64_unsupported',
    );
  });

  it('rejects path traversal, absolute paths, backslashes and duplicates', () => {
    for (const name of [
      '../evil.xml',
      'xl/../../evil',
      '/abs.xml',
      'C:evil.xml',
      'xl\\a.xml',
      'xl/./a.xml',
    ]) {
      expect(reason(run(xlsx([{ name }])))).toBe('xlsx_unsafe_path');
    }
    expect(reason(run(xlsx([{ name: 'xl/workbook.xml' }])))).toBe('xlsx_duplicate_entry');
  });

  it('rejects zip bombs (huge entry, bad ratio, huge total) and too many entries', () => {
    const big = 70 * 1024 * 1024; // above the 64 MB per-entry cap
    expect(
      reason(
        run(
          xlsx([
            {
              name: 'xl/b.xml',
              method: 8,
              declaredUncompressed: big,
              declaredCompressed: 1024 * 1024,
            },
          ]),
        ),
      ),
    ).toBe('xlsx_bomb');
    expect(
      reason(
        run(
          xlsx([
            {
              name: 'xl/b.xml',
              method: 8,
              declaredUncompressed: 5 * 1024 * 1024,
              declaredCompressed: 100,
            },
          ]),
        ),
      ),
    ).toBe('xlsx_bomb');
    const many = Array.from({ length: 4 }, (_, i) => ({
      name: `xl/p${i}.xml`,
      method: 8,
      declaredUncompressed: 40 * 1024 * 1024,
      declaredCompressed: 300_000,
    }));
    expect(reason(run(xlsx(many)))).toBe('xlsx_bomb');
    const tooMany = Array.from({ length: 201 }, (_, i) => ({ name: `xl/m${i}.xml` }));
    expect(reason(run(xlsx(tooMany)))).toBe('xlsx_too_many_entries');
  });

  it('allows a small highly-compressible part (ratio check applies to large entries only)', () => {
    expect(
      run(
        xlsx([
          {
            name: 'xl/sharedStrings.xml',
            method: 8,
            declaredUncompressed: 500_000,
            declaredCompressed: 500,
          },
        ]),
      ),
    ).toMatchObject({ ok: true });
  });

  it('rejects ZIPs that are not spreadsheets (missing required parts)', () => {
    expect(reason(run(buildZip([{ name: 'readme.txt' }])))).toBe('xlsx_missing_parts');
    expect(reason(run(buildZip(VALID_PARTS.filter((p) => p.name !== 'xl/workbook.xml'))))).toBe(
      'xlsx_missing_parts',
    );
    expect(reason(run(buildZip(VALID_PARTS.filter((p) => !p.name.includes('worksheets')))))).toBe(
      'xlsx_missing_parts',
    );
  });

  it('rejects malformed archives: truncated, entry data past the central directory', () => {
    const good = xlsx();
    expect(reason(run(good.subarray(0, good.length - 5)))).toBe('xlsx_zip_malformed');
    // A stored (uncompressed) entry whose declared sizes disagree cannot be a real ZIP entry.
    const badSize = xlsx([{ name: 'xl/y.xml', declaredCompressed: 10, declaredUncompressed: 20 }]);
    expect(reason(run(badSize))).toBe('xlsx_zip_malformed');
  });

  it('applies the extension policy even to an otherwise valid workbook', () => {
    expect(reason(run(xlsx(), 'a.xls'))).toBe('legacy_xls_extension');
    expect(reason(run(xlsx(), 'a.xlsm'))).toBe('macro_enabled_extension');
  });
});
