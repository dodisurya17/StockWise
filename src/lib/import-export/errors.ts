import type {
  ImportDuplicatePolicy,
  ImportFileFormat,
  ImportJobStatus,
  ImportRowStatus,
  ImportType,
} from './limits';

export type ImportErrorSource = 'validation' | 'commit' | 'engine' | 'system';

export interface StructuredImportError {
  code: string;
  message_key: string;
  field?: string | null;
  params?: Record<string, unknown>;
  source: ImportErrorSource;
}

export interface ImportErrorSummaryItem {
  code: string;
  count: number;
}

export interface ImportJobHistoryItem {
  id: string;
  importType: ImportType;
  fileFormat: ImportFileFormat;
  originalFilename: string;
  status: ImportJobStatus;
  duplicatePolicy: ImportDuplicatePolicy;
  totalRows: number;
  validRows: number;
  invalidRows: number;
  processedRows: number;
  succeededRows: number;
  skippedRows: number;
  failedRows: number;
  errorSummary: ImportErrorSummaryItem[];
  lastErrorCode: string | null;
  createdAt: string;
  validatedAt: string | null;
  completedAt: string | null;
  expiresAt: string;
}

export interface ImportErrorHistoryRow {
  id: string;
  rowNumber: number;
  groupKey: string | null;
  validationStatus: ImportRowStatus;
  errors: StructuredImportError[];
  rawPayload: Record<string, unknown>;
  targetProductId: string | null;
  targetProductSku?: string | null;
  targetProductName?: string | null;
  createdProductId: string | null;
  createdTransactionId: string | null;
  createdTransactionNumber?: string | null;
  processedAt: string | null;
}

export interface ImportChunkTransactionItem {
  productId: string;
  productSku: string | null;
  productName: string | null;
  transactionId: string;
  transactionNumber: string | null;
  rowCount: number;
  idempotentReplay: boolean;
}

export interface ImportErrorHistoryResponse {
  job: ImportJobHistoryItem;
  totalMatching: number;
  returnedCount: number;
  hasMore: boolean;
  nextAfterRowNumber: number | null;
  rows: ImportErrorHistoryRow[];
}

/**
 * Extracts the machine-readable `stockwise_code=<CODE>` emitted in PostgreSQL `DETAIL`.
 * Avoids fragile free-text parsing of localized or human-readable PostgreSQL `MESSAGE` strings.
 */
export function extractStockwiseErrorCode(detail: string | null | undefined): string | null {
  if (!detail) {
    return null;
  }
  const match = /(?:^|[\s,;])stockwise_code=([A-Z0-9_]+)/.exec(detail);
  return match?.[1] ?? null;
}

/**
 * Builds safe ICU interpolation params for `importExport.rowErrors.*` messages.
 * Supplies empty-string defaults for every placeholder used in row-error messages so incomplete
 * or corrupted error payloads never trigger a next-intl FORMATTING_ERROR, while preserving all
 * legitimate server-provided string/number parameters verbatim.
 */
export function formatImportRowErrorParams(
  raw: Record<string, unknown> | undefined | null,
): Record<string, string | number> {
  const out: Record<string, string | number> = {
    value: '',
    sku: '',
    barcode: '',
    batchNumber: '',
    firstRow: '',
    max: '',
    expected: '',
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return out;
  }
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' || typeof v === 'number') {
      out[k] = v;
    }
  }
  return out;
}

export const STOCKWISE_CODE_TO_MESSAGE_KEY: Record<string, string> = {
  IMPORT_WORKER_NOT_READY: 'errors.importWorkerNotReady',
  IMPORT_EXPORT_DISABLED: 'errors.importExportDisabled',
  IMPORT_LEASE_ACTIVE: 'errors.importLeaseActive',
  IMPORT_LEASE_INVALID: 'errors.importLeaseInvalid',
  IMPORT_INVALID_STATE: 'errors.importInvalidState',
  IMPORT_JOB_NOT_FOUND: 'errors.notFound',
  IMPORT_JOB_EXPIRED: 'errors.importJobExpired',
  IMPORT_SOURCE_MISMATCH: 'errors.importSourceMismatch',
  SOURCE_NOT_VERIFIED: 'errors.importSourceNotVerified',
  IMPORT_CHUNK_TOO_LARGE: 'errors.importChunkTooLarge',
  IMPORT_ROW_LIMIT_EXCEEDED: 'errors.importRowLimitExceeded',
  IMPORT_ROW_CONFLICT: 'errors.idempotencyConflict',
  IDEMPOTENCY_CONFLICT: 'errors.idempotencyConflict',
  UNSUPPORTED_IMPORT_TYPE: 'errors.unsupportedImportType',
  OPENING_STOCK_ALREADY_EXISTS: 'errors.duplicateOpeningStock',
  PRODUCT_ARCHIVED: 'errors.archivedProductBlocked',
  EXPIRY_TRACKING_DISABLED: 'errors.expiryTrackingDisabled',
  INTEGER_UNIT_REQUIRED: 'errors.integerUnitRequired',
  INSUFFICIENT_STOCK: 'errors.insufficientStock',
  INSUFFICIENT_BATCH_STOCK: 'errors.insufficientStock',
  INSUFFICIENT_FEFO_STOCK: 'errors.insufficientStock',
  EXPIRED_BATCH_BLOCKED: 'errors.expiredBatchBlocked',
  EXPIRED_DISPOSAL_STOCK_OUT_ONLY: 'errors.expiredDisposalStockOutOnly',
  EXPIRED_DISPOSAL_BATCH_REQUIRED: 'errors.expiredDisposalBatchRequired',
  EXPIRED_DISPOSAL_PRODUCT_NOT_TRACKED: 'errors.expiredDisposalProductNotTracked',
  EXPIRED_DISPOSAL_NOT_EXPIRED: 'errors.expiredDisposalNotExpired',
  AMBIGUOUS_UNIT_REFERENCE: 'importExport.rowErrors.ambiguousUnitReference',
  UNIT_INACTIVE: 'importExport.rowErrors.unitInactive',
  UNIT_NOT_FOUND: 'importExport.rowErrors.unitNotFound',
  UNIT_CONVERSION_NOT_FOUND: 'importExport.rowErrors.unitConversionNotFound',
  STAGING_PAYLOAD_IMMUTABLE: 'errors.importInvalidState',
  IMPORT_CANCELLED_BY_OWNER: 'importExport.rowErrors.importCancelledByOwner',
  IMPORT_EXPIRED_BEFORE_COMPLETION: 'importExport.rowErrors.importExpiredBeforeCompletion',
  EMPTY_IMPORT_JOB: 'errors.importEmptyJob',
  PRODUCT_NAME_REQUIRED: 'importExport.rowErrors.productNameRequired',
  PRODUCT_NAME_TOO_LONG: 'importExport.rowErrors.productNameTooLong',
  SKU_REQUIRED: 'importExport.rowErrors.skuRequired',
  SKU_TOO_LONG: 'importExport.rowErrors.skuTooLong',
  DUPLICATE_SKU_EXISTING: 'importExport.rowErrors.duplicateSkuExisting',
  DUPLICATE_SKU_IN_FILE: 'importExport.rowErrors.duplicateSkuInFile',
  CATEGORY_NOT_FOUND: 'importExport.rowErrors.categoryNotFound',
  CATEGORY_INACTIVE: 'importExport.rowErrors.categoryInactive',
  UNIT_REQUIRED: 'importExport.rowErrors.unitRequired',
  DESCRIPTION_TOO_LONG: 'importExport.rowErrors.descriptionTooLong',
  INVALID_MINIMUM_STOCK: 'importExport.rowErrors.invalidMinimumStock',
  INVALID_PURCHASE_PRICE: 'importExport.rowErrors.invalidPurchasePrice',
  INVALID_SELLING_PRICE: 'importExport.rowErrors.invalidSellingPrice',
  INVALID_TRACKS_EXPIRY: 'importExport.rowErrors.invalidTracksExpiry',
  INVALID_BARCODE: 'importExport.rowErrors.invalidBarcode',
  INVALID_BARCODE_SYMBOLOGY: 'importExport.rowErrors.invalidBarcodeSymbology',
  BARCODE_REQUIRED_FOR_SYMBOLOGY: 'importExport.rowErrors.barcodeRequiredForSymbology',
  DUPLICATE_BARCODE_EXISTING: 'importExport.rowErrors.duplicateBarcodeExisting',
  DUPLICATE_BARCODE_IN_FILE: 'importExport.rowErrors.duplicateBarcodeInFile',
  DUPLICATE_BARCODE_IN_ROW: 'importExport.rowErrors.duplicateBarcodeInRow',
  BARCODE_LEGACY_CONFLICT: 'importExport.rowErrors.barcodeLegacyConflict',
  INVALID_SECONDARY_BARCODES_JSON: 'importExport.rowErrors.invalidSecondaryBarcodesJson',
  SECONDARY_BARCODES_PROJECTION_MISMATCH:
    'importExport.rowErrors.secondaryBarcodesProjectionMismatch',
  INVALID_CELL_VALUE: 'importExport.rowErrors.invalidCellValue',
  PRODUCT_COMMIT_FAILED: 'importExport.rowErrors.productCommitFailed',
  PRODUCT_NOT_FOUND: 'importExport.rowErrors.productNotFound',
  INVALID_QUANTITY: 'importExport.rowErrors.invalidQuantity',
  INVALID_UNIT_COST: 'importExport.rowErrors.invalidUnitCost',
  NOTES_TOO_LONG: 'importExport.rowErrors.notesTooLong',
  BATCH_NUMBER_REQUIRED: 'importExport.rowErrors.batchNumberRequired',
  BATCH_NUMBER_TOO_LONG: 'importExport.rowErrors.batchNumberTooLong',
  EXPIRY_DATE_REQUIRED: 'importExport.rowErrors.expiryDateRequired',
  INVALID_EXPIRY_DATE: 'importExport.rowErrors.invalidExpiryDate',
  INVALID_MANUFACTURED_DATE: 'importExport.rowErrors.invalidManufacturedDate',
  EXPIRY_BEFORE_MANUFACTURED_DATE: 'importExport.rowErrors.expiryBeforeManufacturedDate',
  BATCH_EXPIRY_MISMATCH: 'importExport.rowErrors.batchExpiryMismatch',
  BATCH_NOT_ALLOWED_FOR_NON_EXPIRY: 'importExport.rowErrors.batchNotAllowedForNonExpiry',
  OPENING_STOCK_GROUP_TOO_LARGE: 'importExport.rowErrors.openingStockGroupTooLarge',
  DUPLICATE_OPENING_STOCK_PRODUCT_IN_FILE:
    'importExport.rowErrors.duplicateOpeningStockProductInFile',
  DUPLICATE_BATCH_IN_FILE: 'importExport.rowErrors.duplicateBatchInFile',
  CONFLICTING_BATCH_EXPIRY_IN_FILE: 'importExport.rowErrors.conflictingBatchExpiryInFile',
  GROUP_HAS_INVALID_ROWS: 'importExport.rowErrors.groupHasInvalidRows',
  OPENING_STOCK_COMMIT_FAILED: 'importExport.rowErrors.openingStockCommitFailed',
};
