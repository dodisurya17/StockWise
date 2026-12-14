import {
  STOCKWISE_CODE_TO_MESSAGE_KEY,
  extractStockwiseErrorCode,
} from '@/lib/import-export/errors';
import { FeatureDisabledError, getFeatureDisabledMessageKey } from '@/lib/security/features';
import { AuthenticationRequiredError, OwnerAuthorizationError } from '@/lib/security/owner';
import { type ActionResult, actionErr } from './result';

interface PgLikeError {
  code?: string;
  message?: string;
  details?: string | null;
  hint?: string | null;
}

function asPgLikeError(error: unknown): PgLikeError {
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    return {
      code: typeof record.code === 'string' ? record.code : undefined,
      message: typeof record.message === 'string' ? record.message : undefined,
      details: typeof record.details === 'string' ? record.details : null,
      hint: typeof record.hint === 'string' ? record.hint : null,
    };
  }
  return {};
}

/**
 * Maps PostgreSQL / Supabase / Auth errors into sanitized, localized ActionResult errors.
 * Never exposes raw SQL, internal schema names, stack traces, or credentials to clients.
 */
export function mapServerError<T = never>(error: unknown): ActionResult<T> {
  if (error instanceof AuthenticationRequiredError) {
    return actionErr('UNAUTHENTICATED', 'errors.unauthenticated');
  }

  if (error instanceof OwnerAuthorizationError) {
    return actionErr('FORBIDDEN', 'errors.forbidden');
  }

  if (error instanceof FeatureDisabledError) {
    return actionErr('FEATURE_DISABLED', getFeatureDisabledMessageKey(error.featureKey));
  }

  const pg = asPgLikeError(error);
  const code = pg.code ?? '';
  const msg = (pg.message ?? '').toLowerCase();
  const detailCode = extractStockwiseErrorCode(pg.details);

  // Structured PostgreSQL DETAIL codes take precedence over free-text MESSAGE matching
  if (detailCode) {
    if (detailCode === 'IMPORT_WORKER_NOT_READY') {
      return actionErr('IMPORT_WORKER_NOT_READY', 'errors.importWorkerNotReady');
    }
    if (detailCode === 'IMPORT_LEASE_ACTIVE') {
      return actionErr('IMPORT_LEASE_ACTIVE', 'errors.importLeaseActive');
    }
    if (detailCode === 'IMPORT_LEASE_INVALID') {
      return actionErr('IMPORT_LEASE_INVALID', 'errors.importLeaseInvalid');
    }
    if (detailCode === 'IMPORT_INVALID_STATE' || detailCode === 'IMPORT_NOT_VALIDATED') {
      return actionErr('IMPORT_INVALID_STATE', 'errors.importInvalidState');
    }
    if (detailCode === 'IMPORT_EXPORT_DISABLED') {
      return actionErr('FEATURE_DISABLED', 'errors.importExportDisabled');
    }
    if (detailCode === 'EXPIRY_TRACKING_DISABLED') {
      return actionErr('FEATURE_DISABLED', 'errors.expiryTrackingDisabled');
    }
    if (detailCode === 'IDEMPOTENCY_CONFLICT' || detailCode === 'IMPORT_ROW_CONFLICT') {
      return actionErr('IDEMPOTENCY_CONFLICT', 'errors.idempotencyConflict');
    }
    if (detailCode === 'OPENING_STOCK_ALREADY_EXISTS') {
      return actionErr('CONFLICT_DUPLICATE', 'errors.duplicateOpeningStock');
    }
    if (detailCode === 'IMPORT_JOB_NOT_FOUND') {
      return actionErr('NOT_FOUND', 'errors.notFound');
    }
    if (
      detailCode === 'INSUFFICIENT_STOCK' ||
      detailCode === 'INSUFFICIENT_BATCH_STOCK' ||
      detailCode === 'INSUFFICIENT_FEFO_STOCK'
    ) {
      return actionErr('INSUFFICIENT_STOCK', 'errors.insufficientStock');
    }
    if (detailCode === 'EXPIRED_BATCH_BLOCKED') {
      return actionErr('EXPIRED_BATCH_BLOCKED', 'errors.expiredBatchBlocked');
    }
    const mappedKey = STOCKWISE_CODE_TO_MESSAGE_KEY[detailCode];
    if (mappedKey) {
      return actionErr(code === '23505' ? 'CONFLICT_DUPLICATE' : 'INVARIANT_VIOLATION', mappedKey);
    }
  }

  if (code === '0A000') {
    return actionErr('IMPORT_WORKER_NOT_READY', 'errors.importWorkerNotReady');
  }

  if (code === '55P03') {
    if (msg.includes('recovery_required')) {
      return actionErr('MAINTENANCE_ACTIVE', 'errors.maintenanceRecoveryRequired');
    }
    return actionErr('MAINTENANCE_ACTIVE', 'errors.maintenanceActive');
  }

  if (code === '40001') {
    return actionErr('STOCK_COUNT_VERSION_CONFLICT', 'errors.stockCountVersionConflict');
  }

  if (code === '42501') {
    return actionErr('FORBIDDEN', 'errors.forbidden');
  }

  if (code === 'P0002' || code === 'PGRST116') {
    return actionErr('NOT_FOUND', 'errors.notFound');
  }

  if (code === '23503') {
    return actionErr('REFERENCED_RECORD', 'errors.referencedRecord');
  }

  if (code === '23505') {
    if (msg.includes('idempotency')) {
      return actionErr('IDEMPOTENCY_CONFLICT', 'errors.idempotencyConflict');
    }
    if (msg.includes('opening_stock') || msg.includes('opening stock')) {
      return actionErr('CONFLICT_DUPLICATE', 'errors.duplicateOpeningStock');
    }
    if (msg.includes('reversal') || msg.includes('already been reversed')) {
      return actionErr('CONFLICT_DUPLICATE', 'errors.alreadyReversed');
    }
    if (msg.includes('barcode identity conflicts')) {
      return actionErr('CONFLICT_DUPLICATE', 'errors.barcodeIdentityConflict', {
        fieldErrors: { barcode: ['errors.barcodeIdentityConflict'] },
      });
    }
    if (msg.includes('sku')) {
      return actionErr('CONFLICT_DUPLICATE', 'errors.duplicateSku', {
        fieldErrors: { sku: ['errors.duplicateSku'] },
      });
    }
    if (msg.includes('barcode')) {
      return actionErr('CONFLICT_DUPLICATE', 'errors.duplicateBarcode', {
        fieldErrors: { barcode: ['errors.duplicateBarcode'] },
      });
    }
    if (msg.includes('categories')) {
      return actionErr('CONFLICT_DUPLICATE', 'errors.duplicateCategory', {
        fieldErrors: { name: ['errors.duplicateCategory'] },
      });
    }
    if (msg.includes('units')) {
      return actionErr('CONFLICT_DUPLICATE', 'errors.duplicateUnit');
    }
    if (msg.includes('product_unit_conversions')) {
      return actionErr('CONFLICT_DUPLICATE', 'errors.duplicateConversion');
    }
    return actionErr('CONFLICT_DUPLICATE', 'errors.conflictDuplicate');
  }

  if (code === '23514' || code === '22023') {
    if (msg.includes('insufficient')) {
      return actionErr('INSUFFICIENT_STOCK', 'errors.insufficientStock');
    }
    if (msg.includes('only permitted for stock_out')) {
      return actionErr('INVARIANT_VIOLATION', 'errors.expiredDisposalStockOutOnly');
    }
    if (msg.includes('explicitly selected batch_id')) {
      return actionErr('INVARIANT_VIOLATION', 'errors.expiredDisposalBatchRequired');
    }
    if (msg.includes('does not track expiry')) {
      return actionErr('INVARIANT_VIOLATION', 'errors.expiredDisposalProductNotTracked');
    }
    if (
      msg.includes('is not expired') ||
      msg.includes('cannot be disposed with reason_code=expired')
    ) {
      return actionErr('INVARIANT_VIOLATION', 'errors.expiredDisposalNotExpired');
    }
    if (msg.includes('expired')) {
      return actionErr('EXPIRED_BATCH_BLOCKED', 'errors.expiredBatchBlocked');
    }
    if (msg.includes('default business unit') || msg.includes('default_unit')) {
      return actionErr('DEFAULT_UNIT_PROTECTED', 'errors.defaultUnitProtected');
    }
    if (msg.includes('negative') && msg.includes('value')) {
      return actionErr('INVARIANT_VIOLATION', 'errors.reversalNegativeValuation');
    }
    if (msg.includes('zero') && msg.includes('valuation')) {
      return actionErr('INVARIANT_VIOLATION', 'errors.reversalZeroQtyResidual');
    }
    if (msg.includes('decimal') || msg.includes('whole number')) {
      return actionErr('INVARIANT_VIOLATION', 'errors.integerUnitRequired');
    }
    if (msg.includes('cycle')) {
      return actionErr('INVARIANT_VIOLATION', 'errors.categoryCycle');
    }
    if (msg.includes('dimension')) {
      return actionErr('INVARIANT_VIOLATION', 'errors.unitDimensionMismatch');
    }
    if (msg.includes('archived')) {
      return actionErr('INVARIANT_VIOLATION', 'errors.archivedProductBlocked');
    }
    if (msg.includes('fencing')) {
      return actionErr('STALE_OPERATION_TOKEN', 'errors.staleOperationToken');
    }
    if (msg.includes('unsupported v1 feature_key')) {
      return actionErr('INVARIANT_VIOLATION', 'errors.unsupportedFeatureKey');
    }
    if (msg.includes('cannot disable expiry_tracking')) {
      return actionErr('FEATURE_DEPENDENCY_BLOCKED', 'errors.expiryTrackingDependency');
    }
    if (msg.includes('cannot disable import_export')) {
      return actionErr('FEATURE_DEPENDENCY_BLOCKED', 'errors.importExportDependency');
    }
    if (msg.includes('cannot disable backup_restore')) {
      return actionErr('FEATURE_DEPENDENCY_BLOCKED', 'errors.backupRestoreDependency');
    }
    if (msg.includes('expiry_tracking')) {
      if (msg.includes('must be enabled') || msg.includes('enabled')) {
        return actionErr('FEATURE_DISABLED', 'errors.expiryTrackingDisabled');
      }
      return actionErr('FEATURE_DEPENDENCY_BLOCKED', 'errors.expiryTrackingDependency');
    }
    if (msg.includes('import_export') && msg.includes('must be enabled')) {
      return actionErr('FEATURE_DISABLED', 'errors.importExportDisabled');
    }
    if (msg.includes('backup_restore') && msg.includes('must be enabled')) {
      return actionErr('FEATURE_DISABLED', 'errors.backupRestoreDisabled');
    }
    if (msg.includes('barcode_scanner') && msg.includes('must be enabled')) {
      return actionErr('FEATURE_DISABLED', 'errors.barcodeScannerDisabled');
    }
    if (msg.includes('base_unit') || msg.includes('tracks_expiry')) {
      return actionErr('INVARIANT_VIOLATION', 'errors.productHistoryLocked');
    }
    return actionErr('INVARIANT_VIOLATION', 'errors.invariantViolation');
  }

  return actionErr('INTERNAL_ERROR', 'errors.internal');
}
