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
  createdProductId: string | null;
  createdTransactionId: string | null;
  processedAt: string | null;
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
};
