/**
 * Import/export limits and vocabulary (Master Spec H1, H2, H6; M4 plan section 3.3).
 *
 * These are product-defined caps, not platform guarantees. They are enforced by the browser for
 * fast feedback AND independently by the server, which never trusts the client's validation.
 */

/** Import types exposed in M4. `categories` is deferred to V2 even though the M1 schema permits it. */
export const IMPORT_TYPES = ['products', 'opening_stock'] as const;
export type ImportType = (typeof IMPORT_TYPES)[number];

/** Only these file formats can be imported. `.xls`, `.xlsm` and everything else are rejected. */
export const IMPORT_FILE_FORMATS = ['csv', 'xlsx'] as const;
export type ImportFileFormat = (typeof IMPORT_FILE_FORMATS)[number];

export const IMPORT_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const IMPORT_MAX_DATA_ROWS = 10_000;

/** Longest accepted original file name (matches `import_jobs.original_filename`). */
export const IMPORT_MAX_FILENAME_LENGTH = 255;

/**
 * XLSX is a ZIP archive. These bound what an archive may declare before anything is inflated, so a
 * hostile file cannot exhaust memory in the parser that handles it later.
 */
export const XLSX_MAX_ZIP_ENTRIES = 200;
export const XLSX_MAX_ENTRY_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
export const XLSX_MAX_TOTAL_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
/** Entries larger than this are subject to the compression-ratio check (small ones can't hurt). */
export const XLSX_RATIO_CHECK_MIN_BYTES = 1024 * 1024;
export const XLSX_MAX_COMPRESSION_RATIO = 200;

/**
 * MIME types an import upload may DECLARE. This mirrors the `stockwise-temp` bucket allow-list for
 * the import formats. It is a convenience filter only: MIME type is never the security boundary,
 * the validator inspects the real file content.
 */
export const IMPORT_DECLARED_MIME_TYPES = [
  'text/csv',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
] as const;
