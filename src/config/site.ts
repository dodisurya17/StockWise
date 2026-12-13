import { DEFAULT_CURRENCY, DEFAULT_LOCALE, DEFAULT_TIMEZONE } from '@/lib/constants/app';

export const siteConfig = {
  name: 'StockWise',
  version: '1.0.0-alpha.0',
  defaultLocale: DEFAULT_LOCALE,
  defaultTimezone: DEFAULT_TIMEZONE,
  defaultCurrency: DEFAULT_CURRENCY,
} as const;
