'use server';

import { randomBytes } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { mapServerError } from '@/lib/actions/error-mapper';
import { type ActionResult, actionErr, actionOk, validationErr } from '@/lib/actions/result';
import { postStockCountInputSchema } from '@/lib/inventory/contracts';
import { requireAuthenticatedAppContext } from '@/lib/queries/app-context';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import { uuidSchema } from '@/lib/validations/common';

const createStockCountSchema = z
  .object({
    scope: z.enum(['all_active', 'category', 'selected']),
    categoryId: uuidSchema.optional().or(z.literal('')),
    productIds: z.array(uuidSchema).optional(),
    notes: z.string().trim().max(1000).optional().or(z.literal('')),
  })
  .superRefine((data, ctx) => {
    if (data.scope === 'category' && !data.categoryId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['categoryId'],
        message: 'validation.required',
      });
    }
    if (data.scope === 'selected' && (!data.productIds || data.productIds.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['productIds'],
        message: 'validation.minOneItem',
      });
    }
  });

const saveItemsSchema = z.object({
  stockCountId: uuidSchema,
  items: z
    .array(
      z.object({
        id: uuidSchema,
        countedQuantity: z
          .union([z.string().trim(), z.number(), z.null()])
          .transform((v) => (v === null || v === '' ? null : Number(v)))
          .refine(
            (v) => v === null || (!Number.isNaN(v) && v >= 0),
            'validation.nonNegativeNumber',
          ),
        notes: z.string().trim().max(500).optional().or(z.literal('')),
      }),
    )
    .min(1),
});

function generateCountNumber(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  const suffix = randomBytes(3).toString('hex').toUpperCase();
  return `SO-${y}${m}${d}-${suffix}`;
}

export async function createStockCountSessionAction(input: {
  scope: 'all_active' | 'category' | 'selected';
  categoryId?: string;
  productIds?: string[];
  notes?: string;
}): Promise<ActionResult<{ id: string }>> {
  const parsed = createStockCountSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const context = await requireAuthenticatedAppContext();
    const supabase = context.owner.supabase;

    let productQuery = supabase.from('products').select('id, tracks_expiry').eq('is_active', true);

    if (parsed.data.scope === 'category') {
      if (!parsed.data.categoryId) {
        return validationErr({ categoryId: ['validation.required'] });
      }
      productQuery = productQuery.eq('category_id', parsed.data.categoryId);
    } else if (parsed.data.scope === 'selected') {
      if (!parsed.data.productIds || parsed.data.productIds.length === 0) {
        return actionErr('VALIDATION_ERROR', 'validation.minOneItem');
      }
      productQuery = productQuery.in('id', parsed.data.productIds);
    }

    const { data: products, error: prodError } = await productQuery;
    if (prodError) {
      return mapServerError(prodError);
    }

    if (!products || products.length === 0) {
      return actionErr('VALIDATION_ERROR', 'validation.minOneItem');
    }

    const productIds = products.map((p) => p.id);

    const [balancesRes, batchBalancesRes] = await Promise.all([
      supabase
        .from('inventory_balances')
        .select('product_id, quantity_on_hand, version')
        .eq('location_id', context.location.id)
        .in('product_id', productIds),
      supabase
        .from('batch_inventory_balances')
        .select('product_id, batch_id, quantity_on_hand, version')
        .eq('location_id', context.location.id)
        .in('product_id', productIds),
    ]);

    const aggMap = new Map((balancesRes.data ?? []).map((b) => [b.product_id, b]));
    const batchesByProduct = new Map<
      string,
      { batch_id: string; quantity_on_hand: number; version: number }[]
    >();
    for (const bb of batchBalancesRes.data ?? []) {
      const list = batchesByProduct.get(bb.product_id) ?? [];
      list.push({
        batch_id: bb.batch_id,
        quantity_on_hand: Number(bb.quantity_on_hand),
        version: Number(bb.version),
      });
      batchesByProduct.set(bb.product_id, list);
    }

    const countItemsToInsert: {
      stock_count_id: string;
      product_id: string;
      batch_id: string | null;
      system_quantity_snapshot: number;
      balance_version_snapshot: number;
    }[] = [];

    const { data: session, error: createError } = await supabase
      .from('stock_counts')
      .insert({
        count_number: generateCountNumber(),
        location_id: context.location.id,
        status: 'counting',
        notes: parsed.data.notes || null,
        started_at: new Date().toISOString(),
        created_by: context.owner.user.id,
      })
      .select('id')
      .single();

    if (createError || !session) {
      return mapServerError(createError);
    }

    for (const product of products) {
      if (product.tracks_expiry) {
        const batches = batchesByProduct.get(product.id) ?? [];
        for (const batch of batches) {
          countItemsToInsert.push({
            stock_count_id: session.id,
            product_id: product.id,
            batch_id: batch.batch_id,
            system_quantity_snapshot: batch.quantity_on_hand,
            balance_version_snapshot: batch.version,
          });
        }
      } else {
        const bal = aggMap.get(product.id);
        countItemsToInsert.push({
          stock_count_id: session.id,
          product_id: product.id,
          batch_id: null,
          system_quantity_snapshot: Number(bal?.quantity_on_hand ?? 0),
          balance_version_snapshot: Number(bal?.version ?? 0),
        });
      }
    }

    if (countItemsToInsert.length === 0) {
      await supabase.from('stock_counts').update({ status: 'cancelled' }).eq('id', session.id);
      return actionErr('VALIDATION_ERROR', 'validation.minOneItem');
    }

    const { error: itemsError } = await supabase
      .from('stock_count_items')
      .insert(countItemsToInsert);

    if (itemsError) {
      return mapServerError(itemsError);
    }

    revalidatePath('/', 'layout');
    return actionOk({ id: session.id });
  } catch (error) {
    return mapServerError(error);
  }
}

export async function saveStockCountItemsAction(input: {
  stockCountId: string;
  items: { id: string; countedQuantity: string | number | null; notes?: string }[];
}): Promise<ActionResult> {
  const parsed = saveItemsSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();
    const nowIso = new Date().toISOString();

    // Enforce units.allows_decimal server-side before saving stock count drafts
    const itemIds = parsed.data.items.map((item) => item.id);
    const { data: dbItems, error: lookupError } = await owner.supabase
      .from('stock_count_items')
      .select('id, products!inner(base_unit_id, units!inner(allows_decimal))')
      .eq('stock_count_id', parsed.data.stockCountId)
      .in('id', itemIds);

    if (lookupError) {
      return mapServerError(lookupError);
    }

    const allowsDecimalByItemId = new Map<string, boolean>();
    for (const row of dbItems ?? []) {
      const prod = Array.isArray(row.products) ? row.products[0] : row.products;
      const unit = prod ? (Array.isArray(prod.units) ? prod.units[0] : prod.units) : null;
      if (unit && typeof unit.allows_decimal === 'boolean') {
        allowsDecimalByItemId.set(row.id, unit.allows_decimal);
      }
    }

    for (const item of parsed.data.items) {
      const allowsDecimal = allowsDecimalByItemId.get(item.id);
      if (
        allowsDecimal === false &&
        item.countedQuantity !== null &&
        !Number.isInteger(item.countedQuantity)
      ) {
        return actionErr('INVARIANT_VIOLATION', 'errors.integerUnitRequired');
      }
    }

    for (const item of parsed.data.items) {
      const { error } = await owner.supabase
        .from('stock_count_items')
        .update({
          counted_quantity: item.countedQuantity,
          counted_at: item.countedQuantity !== null ? nowIso : null,
          notes: item.notes || null,
        })
        .eq('id', item.id)
        .eq('stock_count_id', parsed.data.stockCountId);

      if (error) {
        return mapServerError(error);
      }
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'stockOpname.savedToast');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function refreshStaleStockCountItemsAction(
  stockCountId: string,
): Promise<ActionResult<{ refreshedCount: number }>> {
  try {
    const context = await requireAuthenticatedAppContext();
    const supabase = context.owner.supabase;

    const { data: items, error: fetchError } = await supabase
      .from('stock_count_items')
      .select('id, product_id, batch_id, balance_version_snapshot')
      .eq('stock_count_id', stockCountId);

    if (fetchError || !items) {
      return mapServerError(fetchError);
    }

    const productIds = Array.from(new Set(items.map((i) => i.product_id)));
    const [aggRes, batchRes] = await Promise.all([
      supabase
        .from('inventory_balances')
        .select('product_id, quantity_on_hand, version')
        .eq('location_id', context.location.id)
        .in('product_id', productIds),
      supabase
        .from('batch_inventory_balances')
        .select('product_id, batch_id, quantity_on_hand, version')
        .eq('location_id', context.location.id)
        .in('product_id', productIds),
    ]);

    const aggMap = new Map((aggRes.data ?? []).map((b) => [b.product_id, b]));
    const batchMap = new Map(
      (batchRes.data ?? []).map((b) => [`${b.product_id}:${b.batch_id}`, b]),
    );

    let refreshedCount = 0;

    for (const item of items) {
      const live = item.batch_id
        ? batchMap.get(`${item.product_id}:${item.batch_id}`)
        : aggMap.get(item.product_id);

      const liveQty = Number(live?.quantity_on_hand ?? 0);
      const liveVersion = Number(live?.version ?? 0);

      if (liveVersion !== Number(item.balance_version_snapshot)) {
        const { error: updErr } = await supabase
          .from('stock_count_items')
          .update({
            system_quantity_snapshot: liveQty,
            balance_version_snapshot: liveVersion,
            counted_quantity: null,
            counted_at: null,
          })
          .eq('id', item.id)
          .eq('stock_count_id', stockCountId);

        if (updErr) {
          return mapServerError(updErr);
        }
        refreshedCount += 1;
      }
    }

    revalidatePath('/', 'layout');
    return actionOk({ refreshedCount }, 'stockOpname.staleRefreshedToast');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function cancelStockCountSessionAction(stockCountId: string): Promise<ActionResult> {
  try {
    const owner = await requireAuthenticatedOwner();

    const { error } = await owner.supabase
      .from('stock_counts')
      .update({ status: 'cancelled' })
      .eq('id', stockCountId)
      .in('status', ['draft', 'counting']);

    if (error) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'stockOpname.cancelledToast');
  } catch (error) {
    return mapServerError(error);
  }
}

export interface PostStockCountRpcResult {
  stock_count_id: string;
  count_number: string;
  status: string;
  posted_transaction_id: string | null;
  variance_item_count: number;
  idempotent_replay?: boolean;
}

/**
 * Authoritative Stock Opname posting via PostgreSQL RPC `public.rpc_post_stock_count`.
 * On SQLSTATE 40001 (balance version changed), inspects live balances to report stale item IDs.
 */
export async function postStockCountSessionAction(input: {
  stock_count_id: string;
  idempotency_key: string;
  notes?: string;
}): Promise<ActionResult<PostStockCountRpcResult>> {
  const parsed = postStockCountInputSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const context = await requireAuthenticatedAppContext();
    const supabase = context.owner.supabase;

    const { data, error } = await supabase.rpc('rpc_post_stock_count', {
      p_stock_count_id: parsed.data.stock_count_id,
      p_idempotency_key: parsed.data.idempotency_key,
      ...(parsed.data.notes ? { p_notes: parsed.data.notes } : {}),
    });

    if (error) {
      if (error.code === '40001') {
        const { data: items } = await supabase
          .from('stock_count_items')
          .select('id, product_id, batch_id, balance_version_snapshot')
          .eq('stock_count_id', parsed.data.stock_count_id);

        const productIds = Array.from(new Set((items ?? []).map((i) => i.product_id)));
        const [aggRes, batchRes] = await Promise.all([
          supabase
            .from('inventory_balances')
            .select('product_id, version')
            .eq('location_id', context.location.id)
            .in('product_id', productIds),
          supabase
            .from('batch_inventory_balances')
            .select('product_id, batch_id, version')
            .eq('location_id', context.location.id)
            .in('product_id', productIds),
        ]);

        const aggMap = new Map((aggRes.data ?? []).map((b) => [b.product_id, Number(b.version)]));
        const batchMap = new Map(
          (batchRes.data ?? []).map((b) => [`${b.product_id}:${b.batch_id}`, Number(b.version)]),
        );

        const staleItemIds = (items ?? [])
          .filter((item) => {
            const liveVersion = item.batch_id
              ? (batchMap.get(`${item.product_id}:${item.batch_id}`) ?? 0)
              : (aggMap.get(item.product_id) ?? 0);
            return liveVersion !== Number(item.balance_version_snapshot);
          })
          .map((item) => item.id);

        return actionErr('STOCK_COUNT_VERSION_CONFLICT', 'errors.stockCountVersionConflict', {
          meta: { staleItemIds },
        });
      }

      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk(data as unknown as PostStockCountRpcResult, 'stockOpname.postedToast');
  } catch (error) {
    return mapServerError(error);
  }
}
