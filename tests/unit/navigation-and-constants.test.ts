import { describe, expect, it } from 'vitest';
import enMessages from '../../messages/en.json';
import idMessages from '../../messages/id.json';
import { V1_FEATURE_KEYS } from '@/lib/constants/features';
import { APP_ROUTES, MAIN_NAV_ITEMS } from '@/lib/constants/navigation';

function resolvePath(obj: Record<string, unknown>, dotPath: string): unknown {
  return dotPath.split('.').reduce<unknown>((acc, segment) => {
    if (acc && typeof acc === 'object' && segment in acc) {
      return (acc as Record<string, unknown>)[segment];
    }
    return undefined;
  }, obj);
}

describe('Locked V1 navigation and feature constants', () => {
  it('defines only the 4 locked toggleable V1 feature keys', () => {
    expect(V1_FEATURE_KEYS).toEqual([
      'barcode_scanner',
      'expiry_tracking',
      'import_export',
      'backup_restore',
    ]);
  });

  it('includes all required Spec C3 application routes', () => {
    expect(Object.values(APP_ROUTES)).toEqual(
      expect.arrayContaining([
        '/login',
        '/setup',
        '/dashboard',
        '/products',
        '/categories',
        '/stock-in',
        '/stock-out',
        '/adjustments',
        '/stock-opname',
        '/stock-history',
        '/suppliers',
        '/reports',
        '/settings',
      ]),
    );
  });

  it('maps every navigation item labelKey to both id and en catalogs', () => {
    for (const item of MAIN_NAV_ITEMS) {
      expect(typeof resolvePath(idMessages, item.labelKey), `Missing id key ${item.labelKey}`).toBe(
        'string',
      );
      expect(typeof resolvePath(enMessages, item.labelKey), `Missing en key ${item.labelKey}`).toBe(
        'string',
      );
    }
  });
});
