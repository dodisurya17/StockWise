import { describe, expect, it } from 'vitest';
import { formatCurrency, formatDate, formatDateTime, formatNumber } from '@/lib/i18n/format';

describe('Intl locale formatting utilities', () => {
  it('formats numbers according to locale conventions', () => {
    expect(formatNumber(12500.5, 'id')).toBe('12.500,5');
    expect(formatNumber(12500.5, 'en')).toBe('12,500.5');
  });

  it('formats IDR currency without decimals by default and USD with decimals', () => {
    const idrFormatted = formatCurrency(150000, { locale: 'id', currency: 'IDR' });
    expect(idrFormatted).toContain('150.000');

    const usdFormatted = formatCurrency(150.5, { locale: 'en', currency: 'USD' });
    expect(usdFormatted).toContain('$150.50');
  });

  it('formats dates in Asia/Jakarta timezone by default', () => {
    // 2026-12-13 17:30 UTC is 2026-12-14 00:30 WIB (Asia/Jakarta, UTC+7)
    const utcTimestamp = '2026-12-13T17:30:00.000Z';

    const jakartaDateEn = formatDate(utcTimestamp, { locale: 'en' });
    expect(jakartaDateEn).toContain('14');
    expect(jakartaDateEn).toContain('2026');

    const jakartaDateTimeEn = formatDateTime(utcTimestamp, { locale: 'en' });
    expect(jakartaDateTimeEn).toContain('14');
    expect(jakartaDateTimeEn).toContain('12:30');
  });
});
