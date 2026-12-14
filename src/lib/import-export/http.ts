/**
 * Shared HTTP status mapper for `/api/imports/*` Route Handlers.
 * Keeps status mapping consistent across jobs, verify, stage, validate, start, commit, cancel, and cleanup.
 */
export function httpStatusForImportActionCode(code: string): number {
  switch (code) {
    case 'UNAUTHENTICATED':
      return 401;
    case 'FORBIDDEN':
    case 'FEATURE_DISABLED':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'IDEMPOTENCY_CONFLICT':
    case 'CONFLICT_DUPLICATE':
    case 'IMPORT_LEASE_ACTIVE':
    case 'IMPORT_INVALID_STATE':
      return 409;
    case 'IMPORT_WORKER_NOT_READY':
      return 501;
    case 'MAINTENANCE_ACTIVE':
      return 503;
    default:
      return 400;
  }
}
