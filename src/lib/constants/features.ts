/**
 * Locked V1 toggleable feature keys (Master Spec D3 & B2).
 * Core Inventory is always enabled and PWA is non-toggleable (Phase 1).
 */
export const V1_FEATURE_KEYS = [
  'barcode_scanner',
  'expiry_tracking',
  'import_export',
  'backup_restore',
] as const;

export type V1FeatureKey = (typeof V1_FEATURE_KEYS)[number];

/**
 * Non-interactive V2+ roadmap modules displayed for transparency in Feature Management
 * (Master Spec B3 & K10). Never stored in `public.feature_flags`.
 */
export const V2_COMING_SOON_FEATURE_KEYS = [
  'purchase_orders',
  'pos_sales',
  'multi_user',
  'multi_warehouse',
  'recipe_bom',
  'accounting',
  'offline_sync',
] as const;

export type V2ComingSoonFeatureKey = (typeof V2_COMING_SOON_FEATURE_KEYS)[number];

export type MaintenanceState = 'idle' | 'active' | 'recovery_required' | 'unavailable';
export type SystemOperationType = 'backup' | 'restore' | 'maintenance' | null;

export interface SystemOperationStatus {
  state: MaintenanceState;
  operationType: SystemOperationType;
  startedAt: string | null;
  leaseExpiresAt: string | null;
  heartbeatAt: string | null;
}

export const IDLE_SYSTEM_OPERATION_STATUS: SystemOperationStatus = {
  state: 'idle',
  operationType: null,
  startedAt: null,
  leaseExpiresAt: null,
  heartbeatAt: null,
};

export const UNAVAILABLE_SYSTEM_OPERATION_STATUS: SystemOperationStatus = {
  state: 'unavailable',
  operationType: null,
  startedAt: null,
  leaseExpiresAt: null,
  heartbeatAt: null,
};

function isNullableString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === 'string';
}

export function parseSystemOperationStatus(raw: unknown): SystemOperationStatus {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return UNAVAILABLE_SYSTEM_OPERATION_STATUS;
  }

  const record = raw as Record<string, unknown>;
  const rawState = record.state;
  if (rawState !== 'idle' && rawState !== 'active' && rawState !== 'recovery_required') {
    return UNAVAILABLE_SYSTEM_OPERATION_STATUS;
  }

  const rawOperationType = record.operation_type;
  if (
    rawOperationType !== undefined &&
    rawOperationType !== null &&
    rawOperationType !== 'backup' &&
    rawOperationType !== 'restore' &&
    rawOperationType !== 'maintenance'
  ) {
    return UNAVAILABLE_SYSTEM_OPERATION_STATUS;
  }

  if (
    !isNullableString(record.started_at) ||
    !isNullableString(record.lease_expires_at) ||
    !isNullableString(record.heartbeat_at)
  ) {
    return UNAVAILABLE_SYSTEM_OPERATION_STATUS;
  }

  const operationType: SystemOperationType =
    rawState === 'idle' ? null : (rawOperationType ?? null);

  return {
    state: rawState,
    operationType,
    startedAt: record.started_at ?? null,
    leaseExpiresAt: record.lease_expires_at ?? null,
    heartbeatAt: record.heartbeat_at ?? null,
  };
}
