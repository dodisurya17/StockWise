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

  const pg = asPgLikeError(error);
  const code = pg.code ?? '';
  const msg = (pg.message ?? '').toLowerCase();

  if (code === '55P03') {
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
    if (msg.includes('expiry_tracking')) {
      return actionErr('INVARIANT_VIOLATION', 'errors.expiryTrackingDependency');
    }
    if (msg.includes('base_unit') || msg.includes('tracks_expiry')) {
      return actionErr('INVARIANT_VIOLATION', 'errors.productHistoryLocked');
    }
    return actionErr('INVARIANT_VIOLATION', 'errors.invariantViolation');
  }

  return actionErr('INTERNAL_ERROR', 'errors.internal');
}
