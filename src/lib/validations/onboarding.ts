import { z } from 'zod';
import { SUPPORTED_LOCALES } from '@/lib/constants/app';
import { V1_FEATURE_KEYS } from '@/lib/constants/features';
import { BUSINESS_TYPES, CURRENCY_CODES, UNIT_DIMENSIONS } from '@/lib/constants/presets';
import { uuidSchema } from '@/lib/validations/common';

export const businessProfileSchema = z.object({
  businessName: z.string().trim().min(1, 'validation.required').max(150),
  businessType: z.enum(BUSINESS_TYPES),
  phone: z.string().trim().max(40).optional().or(z.literal('')),
  email: z.string().trim().email('validation.emailInvalid').max(254).optional().or(z.literal('')),
  address: z.string().trim().max(500).optional().or(z.literal('')),
});

export const preferencesSchema = z.object({
  preferredLanguage: z.enum(SUPPORTED_LOCALES),
  currencyCode: z.enum(CURRENCY_CODES),
  timezone: z.string().trim().min(1, 'validation.required').max(64),
  expiryWarningDays: z.array(z.number().int().min(1).max(365)).min(1).max(10).optional(),
});

export const inventorySetupSchema = z.object({
  locationName: z.string().trim().min(1, 'validation.required').max(120),
  locationAddress: z.string().trim().max(500).optional().or(z.literal('')),
  defaultUnitId: uuidSchema,
});

export const featureToggleMapSchema = z.object({
  barcode_scanner: z.boolean(),
  expiry_tracking: z.boolean(),
  import_export: z.boolean(),
  backup_restore: z.boolean(),
});

export const setFeatureEnabledSchema = z.object({
  featureKey: z.enum(V1_FEATURE_KEYS),
  enabled: z.boolean(),
});

export const unitFormSchema = z.object({
  name: z.string().trim().min(1, 'validation.required').max(60),
  code: z
    .string()
    .trim()
    .min(1, 'validation.required')
    .max(20)
    .regex(/^[a-zA-Z0-9_-]+$/, 'validation.required'),
  symbol: z.string().trim().min(1, 'validation.required').max(15),
  dimension: z.enum(UNIT_DIMENSIONS),
  allowsDecimal: z.boolean(),
  isActive: z.boolean().optional(),
});

export const ownerProfileSchema = z.object({
  fullName: z.string().trim().min(1, 'validation.required').max(150),
});

export const V1_FEATURE_KEY_LIST = V1_FEATURE_KEYS;

export type BusinessProfileInput = z.infer<typeof businessProfileSchema>;
export type PreferencesInput = z.infer<typeof preferencesSchema>;
export type InventorySetupInput = z.infer<typeof inventorySetupSchema>;
export type FeatureToggleMapInput = z.infer<typeof featureToggleMapSchema>;
export type SetFeatureEnabledInput = z.infer<typeof setFeatureEnabledSchema>;
export type UnitFormInput = z.infer<typeof unitFormSchema>;
export type OwnerProfileInput = z.infer<typeof ownerProfileSchema>;
