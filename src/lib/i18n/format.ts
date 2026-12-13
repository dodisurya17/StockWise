import {
  type AppLocale,
  DEFAULT_CURRENCY,
  DEFAULT_LOCALE,
  DEFAULT_TIMEZONE,
} from '@/lib/constants/app';

const LOCALE_INTL_MAP: Record<AppLocale, string> = {
  id: 'id-ID',
  en: 'en-US',
};

export function toIntlLocale(locale: AppLocale = DEFAULT_LOCALE): string {
  return LOCALE_INTL_MAP[locale];
}

export function formatNumber(
  value: number,
  locale: AppLocale = DEFAULT_LOCALE,
  options?: Intl.NumberFormatOptions,
): string {
  return new Intl.NumberFormat(toIntlLocale(locale), options).format(value);
}

export function formatCurrency(
  value: number,
  options?: {
    locale?: AppLocale;
    currency?: string;
    maximumFractionDigits?: number;
  },
): string {
  const locale = options?.locale ?? DEFAULT_LOCALE;
  const currency = options?.currency ?? DEFAULT_CURRENCY;
  const maximumFractionDigits = options?.maximumFractionDigits ?? (currency === 'IDR' ? 0 : 2);

  return new Intl.NumberFormat(toIntlLocale(locale), {
    style: 'currency',
    currency,
    maximumFractionDigits,
  }).format(value);
}

export function formatDate(
  date: Date | string | number,
  options?: {
    locale?: AppLocale;
    timeZone?: string;
    dateStyle?: Intl.DateTimeFormatOptions['dateStyle'];
  },
): string {
  const parsedDate = date instanceof Date ? date : new Date(date);
  const locale = options?.locale ?? DEFAULT_LOCALE;
  const timeZone = options?.timeZone ?? DEFAULT_TIMEZONE;

  return new Intl.DateTimeFormat(toIntlLocale(locale), {
    dateStyle: options?.dateStyle ?? 'medium',
    timeZone,
  }).format(parsedDate);
}

export function formatDateTime(
  date: Date | string | number,
  options?: {
    locale?: AppLocale;
    timeZone?: string;
    dateStyle?: Intl.DateTimeFormatOptions['dateStyle'];
    timeStyle?: Intl.DateTimeFormatOptions['timeStyle'];
  },
): string {
  const parsedDate = date instanceof Date ? date : new Date(date);
  const locale = options?.locale ?? DEFAULT_LOCALE;
  const timeZone = options?.timeZone ?? DEFAULT_TIMEZONE;

  return new Intl.DateTimeFormat(toIntlLocale(locale), {
    dateStyle: options?.dateStyle ?? 'medium',
    timeStyle: options?.timeStyle ?? 'short',
    timeZone,
  }).format(parsedDate);
}
