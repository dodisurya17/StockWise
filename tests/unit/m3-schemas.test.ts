import { describe, expect, it } from 'vitest';
import enMessages from '../../messages/en.json';
import idMessages from '../../messages/id.json';
import { V1_FEATURE_KEYS } from '@/lib/constants/features';
import { BUSINESS_TYPES, BUSINESS_TYPE_PRESET_FEATURES } from '@/lib/constants/presets';
import { changePasswordSchema, loginSchema, resetPasswordSchema } from '@/lib/validations/auth';
import {
  categoryFormSchema,
  generateCandidateSku,
  productConversionSchema,
  productFormSchema,
  supplierFormSchema,
} from '@/lib/validations/master-data';
import { businessProfileSchema, inventorySetupSchema } from '@/lib/validations/onboarding';

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...flattenKeys(v as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

describe('M3 validation schemas & i18n parity', () => {
  it('enforces auth password complexity and match rules', () => {
    expect(loginSchema.safeParse({ email: 'owner@toko.id', password: 'x' }).success).toBe(true);
    expect(loginSchema.safeParse({ email: 'invalid', password: '' }).success).toBe(false);

    expect(
      resetPasswordSchema.safeParse({ password: 'Password1', confirmPassword: 'Password1' })
        .success,
    ).toBe(true);
    expect(
      resetPasswordSchema.safeParse({ password: 'weak', confirmPassword: 'weak' }).success,
    ).toBe(false);
    expect(
      changePasswordSchema.safeParse({
        currentPassword: 'OldPassword1',
        newPassword: 'NewPassword2',
        confirmPassword: 'MismatchPassword2',
      }).success,
    ).toBe(false);
  });

  it('requires non-empty business name and valid defaultUnitId UUID during onboarding', () => {
    expect(
      businessProfileSchema.safeParse({ businessName: '   ', businessType: 'grocery' }).success,
    ).toBe(false);

    expect(
      inventorySetupSchema.safeParse({
        locationName: 'Gudang Utama',
        defaultUnitId: '00000000-0000-4000-8000-000000000101',
      }).success,
    ).toBe(true);

    expect(
      inventorySetupSchema.safeParse({
        locationName: 'Gudang Utama',
        defaultUnitId: '',
      }).success,
    ).toBe(false);
  });

  it('ensures business presets strictly reference locked V1 feature keys only', () => {
    for (const bt of BUSINESS_TYPES) {
      const keys = Object.keys(BUSINESS_TYPE_PRESET_FEATURES[bt]).sort();
      expect(keys).toEqual([...V1_FEATURE_KEYS].sort());
    }
  });

  it('validates master data schemas and SKU generator', () => {
    expect(categoryFormSchema.safeParse({ name: 'Minuman', isActive: true }).success).toBe(true);
    expect(supplierFormSchema.safeParse({ name: 'PT Sumber Jaya', isActive: true }).success).toBe(
      true,
    );
    expect(
      productFormSchema.safeParse({
        sku: 'SKU-001',
        name: 'Beras 5kg',
        baseUnitId: '00000000-0000-4000-8000-000000000101',
        purchasePrice: '65000',
        sellingPrice: '72000',
        minStockLevel: '5',
        tracksExpiry: false,
      }).success,
    ).toBe(true);
    expect(
      productConversionSchema.safeParse({
        productId: '00000000-0000-4000-8000-000000000301',
        fromUnitId: '00000000-0000-4000-8000-000000000102',
        conversionFactor: '12',
      }).success,
    ).toBe(true);
    expect(generateCandidateSku('Kopi Arabika')).toMatch(/^KOPI-\d{6}$/);
  });

  it('keeps Indonesian and English translation catalogs 100% key-symmetric', () => {
    const idKeys = flattenKeys(idMessages as Record<string, unknown>);
    const enKeys = flattenKeys(enMessages as Record<string, unknown>);
    expect(idKeys).toEqual(enKeys);
  });
});
