import type { V1FeatureKey } from './features';

export const BUSINESS_TYPES = [
  'grocery',
  'minimarket',
  'retail',
  'restaurant_cafe',
  'other',
] as const;

export type BusinessType = (typeof BUSINESS_TYPES)[number];

export const CURRENCY_CODES = ['IDR', 'USD', 'SGD', 'MYR'] as const;
export type CurrencyCode = (typeof CURRENCY_CODES)[number];

export const COMMON_TIMEZONES = [
  { value: 'Asia/Jakarta', label: 'Asia/Jakarta (WIB, UTC+7)' },
  { value: 'Asia/Makassar', label: 'Asia/Makassar (WITA, UTC+8)' },
  { value: 'Asia/Jayapura', label: 'Asia/Jayapura (WIT, UTC+9)' },
  { value: 'Asia/Singapore', label: 'Asia/Singapore (SGT, UTC+8)' },
  { value: 'Asia/Kuala_Lumpur', label: 'Asia/Kuala_Lumpur (MYT, UTC+8)' },
  { value: 'UTC', label: 'UTC (UTC+0)' },
] as const;

export const UNIT_DIMENSIONS = ['count', 'mass', 'volume', 'length', 'area', 'other'] as const;
export type UnitDimension = (typeof UNIT_DIMENSIONS)[number];

/**
 * Business presets ONLY suggest locked V1 toggleable features (Master Spec F1 & K10).
 * Never recommends or enables Coming Soon features (no POS, recipe, PO, multi-warehouse).
 */
export const BUSINESS_TYPE_PRESET_FEATURES: Record<BusinessType, Record<V1FeatureKey, boolean>> = {
  grocery: {
    barcode_scanner: false,
    expiry_tracking: true,
    import_export: true,
    backup_restore: true,
  },
  minimarket: {
    barcode_scanner: true,
    expiry_tracking: true,
    import_export: true,
    backup_restore: true,
  },
  retail: {
    barcode_scanner: true,
    expiry_tracking: false,
    import_export: true,
    backup_restore: true,
  },
  restaurant_cafe: {
    barcode_scanner: false,
    expiry_tracking: true,
    import_export: false,
    backup_restore: true,
  },
  other: {
    barcode_scanner: false,
    expiry_tracking: false,
    import_export: false,
    backup_restore: true,
  },
};
