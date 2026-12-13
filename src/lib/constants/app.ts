export const SUPPORTED_LOCALES = ['id', 'en'] as const;
export type AppLocale = (typeof SUPPORTED_LOCALES)[number];

export const DEFAULT_LOCALE: AppLocale = 'id';
export const DEFAULT_TIMEZONE = 'Asia/Jakarta';
export const DEFAULT_CURRENCY = 'IDR';

export const SUPPORTED_CURRENCIES = ['IDR', 'USD', 'SGD', 'MYR'] as const;
export type SupportedCurrency = (typeof SUPPORTED_CURRENCIES)[number];

export const DEFAULT_EXPIRY_WARNING_DAYS = [30, 14, 7, 1] as const;

export const STOCK_OUT_REASONS = [
  'sale',
  'internal_usage',
  'damaged',
  'expired',
  'lost',
  'other',
] as const;
export type StockOutReason = (typeof STOCK_OUT_REASONS)[number];

export const TRANSACTION_TYPES = [
  'opening_stock',
  'stock_in',
  'stock_out',
  'adjustment',
  'stock_count_adjustment',
  'reversal',
] as const;
export type TransactionType = (typeof TRANSACTION_TYPES)[number];

export const BUSINESS_PRESETS = [
  'grocery',
  'minimarket',
  'retail',
  'restaurant_cafe',
  'other',
] as const;
export type BusinessPreset = (typeof BUSINESS_PRESETS)[number];

export const V1_PROVISIONAL_LIMITS = {
  importMaxFileBytes: 10 * 1024 * 1024, // 10 MB
  importMaxRows: 10_000,
  exportMaxRows: 10_000,
  backupMaxCompressedBytes: 25 * 1024 * 1024, // 25 MB
  backupMaxExpandedBytes: 100 * 1024 * 1024, // 100 MB
  imageMaxBytes: 5 * 1024 * 1024, // 5 MB
} as const;
