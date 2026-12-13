import { describe, expect, it } from 'vitest';
import enMessages from '../../messages/en.json';
import idMessages from '../../messages/id.json';
import { routing } from '@/lib/i18n/routing';

function flattenKeys(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const result: Record<string, string> = {};

  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      Object.assign(result, flattenKeys(value as Record<string, unknown>, fullKey));
    } else {
      result[fullKey] = String(value);
    }
  }

  return result;
}

describe('i18n routing and translation catalogs', () => {
  it('locks Indonesian as default locale and supports id + en with always prefix', () => {
    expect(routing.defaultLocale).toBe('id');
    expect(routing.locales).toEqual(['id', 'en']);
    expect(routing.localePrefix).toBe('always');
  });

  it('maintains 100% key parity between messages/id.json and messages/en.json', () => {
    const idFlat = flattenKeys(idMessages);
    const enFlat = flattenKeys(enMessages);

    expect(Object.keys(idFlat).sort()).toEqual(Object.keys(enFlat).sort());
  });

  it('contains no blank translation strings in either catalog', () => {
    const idFlat = flattenKeys(idMessages);
    const enFlat = flattenKeys(enMessages);

    for (const [key, value] of Object.entries(idFlat)) {
      expect(value.trim().length, `Blank id translation for key: ${key}`).toBeGreaterThan(0);
    }

    for (const [key, value] of Object.entries(enFlat)) {
      expect(value.trim().length, `Blank en translation for key: ${key}`).toBeGreaterThan(0);
    }
  });
});
