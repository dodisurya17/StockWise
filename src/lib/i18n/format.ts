import {
  type AppLocale,
  DEFAULT_CURRENCY,
  DEFAULT_LOCALE,
  DEFAULT_TIMEZONE,
} from '@/lib/constants/app';

const ISO_DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function toIntlLocale(locale: AppLocale): string {
  return locale === 'en' ? 'en-US' : 'id-ID';
}

/**
 * Validates an ISO calendar date string (`YYYY-MM-DD`) and rejects impossible calendar dates
 * such as `2026-02-30` or `2025-02-29` (non-leap year).
 */
export function parseValidatedIsoDateOnly(
  value: string,
): { year: number; month: number; day: number } | null {
  const trimmed = value.trim();
  const match = ISO_DATE_ONLY_PATTERN.exec(trimmed);
  if (!match) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }

  // Construct at UTC noon so calendar fields are never affected by DST or timezone offsets.
  const candidate = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  if (
    Number.isNaN(candidate.getTime()) ||
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) {
    return null;
  }

  return { year, month, day };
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

/**
 * Formats a calendar date or timestamp for display:
 * - Date-only ISO strings (`YYYY-MM-DD`) preserve their exact calendar day across ALL timezones
 *   (validated strictly so impossible dates like `2026-02-30` throw a RangeError).
 * - Full timestamp strings (containing time/offset) and Date/epoch values are formatted in the
 *   requested business timezone (`options.timeZone`, defaulting to `Asia/Jakarta`).
 */
export function formatDate(
  date: Date | string | number,
  options?: {
    locale?: AppLocale;
    timeZone?: string;
    dateStyle?: Intl.DateTimeFormatOptions['dateStyle'];
  },
): string {
  const locale = options?.locale ?? DEFAULT_LOCALE;
  const dateStyle = options?.dateStyle ?? 'medium';

  if (typeof date === 'string' && ISO_DATE_ONLY_PATTERN.test(date.trim())) {
    const calendar = parseValidatedIsoDateOnly(date);
    if (!calendar) {
      throw new RangeError(`Invalid date-only value: "${date}"`);
    }
    const calendarDate = new Date(
      Date.UTC(calendar.year, calendar.month - 1, calendar.day, 12, 0, 0),
    );
    return new Intl.DateTimeFormat(toIntlLocale(locale), {
      dateStyle,
      timeZone: 'UTC',
    }).format(calendarDate);
  }

  const parsedDate = date instanceof Date ? date : new Date(date);
  const timeZone = options?.timeZone ?? DEFAULT_TIMEZONE;

  return new Intl.DateTimeFormat(toIntlLocale(locale), {
    dateStyle,
    timeZone,
  }).format(parsedDate);
}

export function formatDateTime(
  date: Date | string | number,
  options?: {
    locale?: AppLocale;
    timeZone?: string;
  },
): string {
  const parsedDate = date instanceof Date ? date : new Date(date);
  const locale = options?.locale ?? DEFAULT_LOCALE;
  const timeZone = options?.timeZone ?? DEFAULT_TIMEZONE;

  return new Intl.DateTimeFormat(toIntlLocale(locale), {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone,
  }).format(parsedDate);
}
