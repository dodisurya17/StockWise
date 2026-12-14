import { z } from 'zod';
import { featureKeySchema, uuidSchema } from '@/lib/validations/common';

export const INVENTORY_TRANSACTION_TYPES = [
  'opening_stock',
  'stock_in',
  'stock_out',
  'adjustment',
  'stock_count_adjustment',
  'reversal',
] as const;

export type InventoryTransactionType = (typeof INVENTORY_TRANSACTION_TYPES)[number];

export const DIRECT_POST_TRANSACTION_TYPES = [
  'opening_stock',
  'stock_in',
  'stock_out',
  'adjustment',
] as const;

export type DirectPostTransactionType = (typeof DIRECT_POST_TRANSACTION_TYPES)[number];

export const STOCK_OUT_REASON_CODES = [
  'sale',
  'internal_usage',
  'damaged',
  'expired',
  'lost',
  'other',
] as const;

const positiveNumericStringSchema = z
  .union([z.string().trim(), z.number()])
  .transform((v) => String(v))
  .refine((v) => /^\d+(\.\d{1,4})?$/.test(v) && Number(v) > 0, {
    message: 'Must be a positive decimal with up to 4 fractional digits.',
  });

const nonNegativeNumericStringSchema = z
  .union([z.string().trim(), z.number()])
  .transform((v) => String(v))
  .refine((v) => /^\d+(\.\d{1,4})?$/.test(v) && Number(v) >= 0, {
    message: 'Must be a non-negative decimal with up to 4 fractional digits.',
  });

const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be an ISO date (YYYY-MM-DD).');

export const inventoryTransactionItemInputSchema = z.object({
  product_id: uuidSchema,
  entered_quantity: positiveNumericStringSchema,
  entered_unit_id: uuidSchema.optional(),
  movement_direction: z.union([z.literal(1), z.literal(-1)]).optional(),
  unit_cost: nonNegativeNumericStringSchema.optional(),
  batch_id: uuidSchema.optional(),
  batch_number: z.string().trim().min(1).max(100).optional(),
  expiry_date: isoDateSchema.optional(),
  manufactured_date: isoDateSchema.optional(),
  notes: z.string().max(1000).optional(),
});

export const createAndPostInventoryTransactionInputSchema = z
  .object({
    transaction_type: z.enum(DIRECT_POST_TRANSACTION_TYPES),
    idempotency_key: uuidSchema,
    location_id: uuidSchema.optional(),
    supplier_id: uuidSchema.optional(),
    reference_number: z.string().trim().max(100).optional(),
    reason_code: z.string().trim().min(1).max(50).optional(),
    notes: z.string().max(2000).optional(),
    items: z.array(inventoryTransactionItemInputSchema).min(1),
  })
  .superRefine((data, ctx) => {
    if (data.reason_code === 'expired') {
      if (data.transaction_type !== 'stock_out') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['reason_code'],
          message: 'reason_code=expired is only permitted for stock_out transactions.',
        });
      }

      for (let i = 0; i < data.items.length; i += 1) {
        const item = data.items[i];
        if (item && !item.batch_id) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['items', i, 'batch_id'],
            message: 'Explicit batch_id is required for expired disposal.',
          });
        }
      }
    }

    if (data.transaction_type === 'stock_out') {
      if (
        !data.reason_code ||
        !(STOCK_OUT_REASON_CODES as readonly string[]).includes(data.reason_code)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['reason_code'],
          message: 'Valid stock_out reason_code is required.',
        });
      }
    }

    if (data.transaction_type === 'adjustment') {
      if (!data.reason_code || data.reason_code.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['reason_code'],
          message: 'reason_code is required for adjustment transactions.',
        });
      }
      if (!data.notes || data.notes.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['notes'],
          message: 'notes is required for adjustment transactions.',
        });
      }
      for (let i = 0; i < data.items.length; i += 1) {
        const item = data.items[i];
        if (item && item.movement_direction === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['items', i, 'movement_direction'],
            message: 'movement_direction (1 or -1) is required for adjustment items.',
          });
        }
      }
    }
  });

export const reverseInventoryTransactionInputSchema = z.object({
  original_transaction_id: uuidSchema,
  idempotency_key: uuidSchema,
  reason_code: z.string().trim().min(1).max(50),
  notes: z.string().max(2000).optional(),
});

export const postStockCountInputSchema = z.object({
  stock_count_id: uuidSchema,
  idempotency_key: uuidSchema,
  notes: z.string().max(2000).optional(),
});

export const setFeatureEnabledInputSchema = z.object({
  feature_key: featureKeySchema,
  enabled: z.boolean(),
  config: z.record(z.string(), z.unknown()).optional(),
});

export const reconcileInventoryBalanceInputSchema = z.object({
  product_id: uuidSchema.optional(),
  location_id: uuidSchema.optional(),
});

export type CreateAndPostInventoryTransactionInput = z.infer<
  typeof createAndPostInventoryTransactionInputSchema
>;
export type ReverseInventoryTransactionInput = z.infer<
  typeof reverseInventoryTransactionInputSchema
>;
export type PostStockCountInput = z.infer<typeof postStockCountInputSchema>;
export type SetFeatureEnabledInput = z.infer<typeof setFeatureEnabledInputSchema>;
export type ReconcileInventoryBalanceInput = z.infer<typeof reconcileInventoryBalanceInputSchema>;
