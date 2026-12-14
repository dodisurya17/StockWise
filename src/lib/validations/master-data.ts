import { z } from 'zod';
import { SUPPORTED_BARCODE_FORMATS } from '@/lib/barcode/barcode-utils';
import { uuidSchema } from '@/lib/validations/common';

export const barcodeSymbologySchema = z.enum(SUPPORTED_BARCODE_FORMATS);

const nonNegativeDecimalSchema = z
  .union([z.string().trim(), z.number()])
  .transform((v) => String(v))
  .refine((v) => /^\d+(\.\d{1,4})?$/.test(v) && Number(v) >= 0, 'validation.nonNegativeNumber');

const positiveConversionFactorSchema = z
  .union([z.string().trim(), z.number()])
  .transform((v) => String(v))
  .refine((v) => /^\d+(\.\d{1,6})?$/.test(v) && Number(v) > 0, 'validation.positiveNumber');

export const categoryFormSchema = z.object({
  name: z.string().trim().min(1, 'validation.required').max(120),
  parentId: uuidSchema.optional().or(z.literal('')),
  description: z.string().trim().max(500).optional().or(z.literal('')),
  isActive: z.boolean().default(true),
});

export const supplierFormSchema = z.object({
  name: z.string().trim().min(1, 'validation.required').max(150),
  contactPerson: z.string().trim().max(120).optional().or(z.literal('')),
  phone: z.string().trim().max(40).optional().or(z.literal('')),
  email: z.string().trim().email('validation.emailInvalid').max(254).optional().or(z.literal('')),
  address: z.string().trim().max(500).optional().or(z.literal('')),
  notes: z.string().trim().max(1000).optional().or(z.literal('')),
  isActive: z.boolean().default(true),
});

export const productFormSchema = z.object({
  sku: z.string().trim().min(1, 'validation.required').max(64),
  name: z.string().trim().min(1, 'validation.required').max(180),
  categoryId: uuidSchema.optional().or(z.literal('')),
  baseUnitId: uuidSchema,
  description: z.string().trim().max(2000).optional().or(z.literal('')),
  purchasePrice: nonNegativeDecimalSchema,
  sellingPrice: nonNegativeDecimalSchema,
  minStockLevel: nonNegativeDecimalSchema,
  tracksExpiry: z.boolean(),
  primaryBarcode: z.string().trim().max(128).optional().or(z.literal('')),
  primaryBarcodeSymbology: barcodeSymbologySchema.optional().or(z.literal('')),
});

export const productBarcodeSchema = z.object({
  productId: uuidSchema,
  barcode: z.string().trim().min(1, 'validation.required').max(128),
  symbology: barcodeSymbologySchema.optional().or(z.literal('')),
  isPrimary: z.boolean().default(false),
});

export const productConversionSchema = z.object({
  productId: uuidSchema,
  fromUnitId: uuidSchema,
  conversionFactor: positiveConversionFactorSchema,
});

export function generateCandidateSku(productName = ''): string {
  const cleaned = productName
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '')
    .slice(0, 4);
  const prefix = cleaned.length >= 2 ? cleaned : 'PRD';
  const rand = Math.floor(100000 + Math.random() * 900000);
  return `${prefix}-${rand}`;
}

export const classifyBarcodeSchema = z.object({
  barcodeId: uuidSchema,
  symbology: barcodeSymbologySchema,
});

export type ClassifyBarcodeInput = z.infer<typeof classifyBarcodeSchema>;
export type CategoryFormInput = z.infer<typeof categoryFormSchema>;
export type SupplierFormInput = z.infer<typeof supplierFormSchema>;
export type ProductFormInput = z.infer<typeof productFormSchema>;
export type ProductBarcodeInput = z.infer<typeof productBarcodeSchema>;
export type ProductConversionInput = z.infer<typeof productConversionSchema>;
