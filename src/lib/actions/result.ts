export type ActionErrorCode =
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'VALIDATION_ERROR'
  | 'MAINTENANCE_ACTIVE'
  | 'STALE_OPERATION_TOKEN'
  | 'FEATURE_DISABLED'
  | 'FEATURE_DEPENDENCY_BLOCKED'
  | 'IMPORT_WORKER_NOT_READY'
  | 'IMPORT_LEASE_ACTIVE'
  | 'IMPORT_LEASE_INVALID'
  | 'IMPORT_INVALID_STATE'
  | 'STOCK_COUNT_VERSION_CONFLICT'
  | 'CONFLICT_DUPLICATE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INSUFFICIENT_STOCK'
  | 'EXPIRED_BATCH_BLOCKED'
  | 'DEFAULT_UNIT_PROTECTED'
  | 'INVARIANT_VIOLATION'
  | 'REFERENCED_RECORD'
  | 'NOT_FOUND'
  | 'INVALID_CREDENTIALS'
  | 'UPLOAD_ERROR'
  | 'INTERNAL_ERROR';

export type ActionResult<T = void> =
  | {
      ok: true;
      data: T;
      messageKey?: string;
    }
  | {
      ok: false;
      code: ActionErrorCode;
      messageKey: string;
      fieldErrors?: Record<string, string[]>;
      meta?: Record<string, unknown>;
    };

export function actionOk<T>(data: T, messageKey?: string): ActionResult<T> {
  return messageKey ? { ok: true, data, messageKey } : { ok: true, data };
}

export function actionErr<T = never>(
  code: ActionErrorCode,
  messageKey: string,
  options?: {
    fieldErrors?: Record<string, string[]>;
    meta?: Record<string, unknown>;
  },
): ActionResult<T> {
  return {
    ok: false,
    code,
    messageKey,
    ...(options?.fieldErrors ? { fieldErrors: options.fieldErrors } : {}),
    ...(options?.meta ? { meta: options.meta } : {}),
  };
}

export function validationErr<T = never>(
  fieldErrors: Record<string, string[]>,
  messageKey = 'errors.validationFailed',
): ActionResult<T> {
  return {
    ok: false,
    code: 'VALIDATION_ERROR',
    messageKey,
    fieldErrors,
  };
}
