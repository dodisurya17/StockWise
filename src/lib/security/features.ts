import type { V1FeatureKey } from '@/lib/constants/features';

export class FeatureDisabledError extends Error {
  readonly statusCode = 403;
  readonly code = 'FEATURE_DISABLED';
  readonly featureKey: V1FeatureKey;

  constructor(featureKey: V1FeatureKey) {
    super(`Feature ${featureKey} must be enabled to access this resource.`);
    this.name = 'FeatureDisabledError';
    this.featureKey = featureKey;
  }
}

export function getFeatureDisabledMessageKey(featureKey: V1FeatureKey): string {
  switch (featureKey) {
    case 'expiry_tracking':
      return 'errors.expiryTrackingDisabled';
    case 'import_export':
      return 'errors.importExportDisabled';
    case 'backup_restore':
      return 'errors.backupRestoreDisabled';
    case 'barcode_scanner':
      return 'errors.barcodeScannerDisabled';
  }
}

export function isFeatureEnabled(
  enabledFeatures: Partial<Record<V1FeatureKey, boolean>> | undefined,
  featureKey: V1FeatureKey,
): boolean {
  return enabledFeatures?.[featureKey] === true;
}

/**
 * Server-side authorization guard for feature-gated pages, actions, and route handlers.
 * Hiding UI navigation alone is never sufficient; callers must enforce feature availability
 * on the server using the authoritative `enabledFeatures` loaded from PostgreSQL.
 */
export function assertFeatureEnabled(
  enabledFeatures: Partial<Record<V1FeatureKey, boolean>> | undefined,
  featureKey: V1FeatureKey,
): void {
  if (!isFeatureEnabled(enabledFeatures, featureKey)) {
    throw new FeatureDisabledError(featureKey);
  }
}
