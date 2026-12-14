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
/** Threshold above which authenticated browser uploads switch from standard PUT/POST to TUS resumable upload (Master Spec H6). */
export const IMPORT_STANDARD_UPLOAD_MAX_BYTES = 6 * 1024 * 1024;
export const IMPORT_MAX_DATA_ROWS = 10_000;

/** Longest accepted product name for Products Import (matches existing product UI form validation). */
export const IMPORT_PRODUCT_NAME_MAX_LENGTH = 180;

/** Bounded chunk and lease limits for Phase 4B–4D import infrastructure (provisional until benchmarked). */
export const IMPORT_STAGING_CHUNK_MAX_ROWS = 500;
export const IMPORT_STAGING_CHUNK_MAX_BYTES = 1024 * 1024;
export const IMPORT_OPENING_STOCK_MAX_BATCHES_PER_PRODUCT = 100;
export const IMPORT_COMMIT_MAX_GROUPS_PER_CHUNK = 25;
export const IMPORT_COMMIT_MAX_ROWS_PER_CHUNK = 100;
export const IMPORT_LEASE_DEFAULT_SECONDS = 120;
export const IMPORT_LEASE_MIN_SECONDS = 30;
export const IMPORT_LEASE_MAX_SECONDS = 300;
export const IMPORT_ERROR_HISTORY_DEFAULT_LIMIT = 100;
export const IMPORT_ERROR_HISTORY_MAX_LIMIT = 500;

export const IMPORT_DUPLICATE_POLICIES = ['reject', 'skip'] as const;
export type ImportDuplicatePolicy = (typeof IMPORT_DUPLICATE_POLICIES)[number];

export const IMPORT_JOB_STATUSES = [
  'uploaded',
  'staging',
  'validated',
  'processing',
  'completed',
  'completed_with_errors',
  'failed',
  'cancelled',
  'expired',
] as const;
export type ImportJobStatus = (typeof IMPORT_JOB_STATUSES)[number];

export const IMPORT_ROW_STATUSES = [
  'pending',
  'valid',
  'invalid',
  'processed',
  'skipped',
  'failed',
] as const;
export type ImportRowStatus = (typeof IMPORT_ROW_STATUSES)[number];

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
