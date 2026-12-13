/**
 * Locked V1 toggleable feature keys (Master Spec D3 & B2).
 * Core Inventory and PWA are always enabled and are NOT user-toggleable.
 */
export const V1_FEATURE_KEYS = [
  'barcode_scanner',
  'expiry_tracking',
  'import_export',
  'backup_restore',
] as const;

export type V1FeatureKey = (typeof V1_FEATURE_KEYS)[number];
