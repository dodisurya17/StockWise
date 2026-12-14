'use server';

import { revalidatePath } from 'next/cache';
import { mapServerError } from '@/lib/actions/error-mapper';
import { type ActionResult, actionErr, actionOk, validationErr } from '@/lib/actions/result';
import { DEFAULT_TIMEZONE } from '@/lib/constants/app';
import {
  type CreateAndPostInventoryTransactionInput,
  type ReverseInventoryTransactionInput,
  createAndPostInventoryTransactionInputSchema,
  reverseInventoryTransactionInputSchema,
} from '@/lib/inventory/contracts';
import { getBusinessLocalDateIso } from '@/lib/queries/transaction-form-data';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import type { Json } from '@/types/database';

export interface PostedTransactionRpcResult {
  transaction_id: string;
  transaction_number: string;
  transaction_type: string;
  posted_at: string;
  idempotent_replay: boolean;
}

/**
 * Authoritative Server Action delegating all inventory posting (opening_stock, stock_in,
 * stock_out, adjustment) to PostgreSQL RPC `public.rpc_create_and_post_inventory_transaction`.
 * NEVER mutates balances or stock_movements directly.
 */
export async function createAndPostInventoryTransactionAction(
  input: CreateAndPostInventoryTransactionInput,
): Promise<ActionResult<PostedTransactionRpcResult>> {
  const parsed = createAndPostInventoryTransactionInputSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();

    // Server-side authoritative validation for expired stock disposal
    // (PostgreSQL RPC also enforces every rule independently).
    if (parsed.data.reason_code === 'expired') {
      if (parsed.data.transaction_type !== 'stock_out') {
        return actionErr('INVARIANT_VIOLATION', 'errors.expiredDisposalStockOutOnly');
      }

      // Helper for authoritative Owner-scoped lookup of an existing posted idempotency key.
      const lookupExistingByIdempotencyKey = () =>
        owner.supabase
          .from('inventory_transactions')
          .select('id')
          .eq('idempotency_key', parsed.data.idempotency_key)
          .maybeSingle();

      // Allow exact idempotent replay / conflict detection in the RPC if this key was already posted.
      const { data: existingTx, error: existingTxError } = await lookupExistingByIdempotencyKey();

      if (existingTxError) {
        return mapServerError(existingTxError);
      }

      if (!existingTx) {
        const missingBatch = parsed.data.items.some((item) => !item.batch_id);
        if (missingBatch) {
          return actionErr('INVARIANT_VIOLATION', 'errors.expiredDisposalBatchRequired');
        }

        const productIds = Array.from(new Set(parsed.data.items.map((item) => item.product_id)));
        const batchIds = Array.from(
          new Set(
            parsed.data.items
              .map((item) => item.batch_id)
              .filter((id): id is string => Boolean(id)),
          ),
        );

        const [settingsRes, locationRes, productsRes, conversionsRes] = await Promise.all([
          owner.supabase.from('business_settings').select('timezone').eq('id', 1).maybeSingle(),
          parsed.data.location_id
            ? owner.supabase
                .from('locations')
                .select('id, is_active')
                .eq('id', parsed.data.location_id)
                .eq('is_active', true)
                .maybeSingle()
            : owner.supabase
                .from('locations')
                .select('id, is_active')
                .eq('is_default', true)
                .eq('is_active', true)
                .maybeSingle(),
          owner.supabase
            .from('products')
            .select('id, tracks_expiry, base_unit_id')
            .in('id', productIds),
          owner.supabase
            .from('product_unit_conversions')
            .select('product_id, from_unit_id, conversion_factor')
            .in('product_id', productIds),
        ]);

        if (settingsRes.error) return mapServerError(settingsRes.error);
        if (locationRes.error) return mapServerError(locationRes.error);
        if (productsRes.error) return mapServerError(productsRes.error);
        if (conversionsRes.error) return mapServerError(conversionsRes.error);

        const locationId = locationRes.data?.id;
        if (!locationId) {
          return actionErr('NOT_FOUND', 'errors.notFound');
        }

        const { data: batchRows, error: batchError } = await owner.supabase
          .from('batch_inventory_balances')
          .select('batch_id, product_id, quantity_on_hand, stock_batches!inner(expiry_date)')
          .eq('location_id', locationId)
          .in('batch_id', batchIds);

        if (batchError) {
          return mapServerError(batchError);
        }

        const businessToday = getBusinessLocalDateIso(
          settingsRes.data?.timezone || DEFAULT_TIMEZONE,
        );

        const productMap = new Map((productsRes.data ?? []).map((p) => [p.id, p]));
        const conversionMap = new Map(
          (conversionsRes.data ?? []).map((c) => [
            `${c.product_id}:${c.from_unit_id}`,
            Number(c.conversion_factor),
          ]),
        );
        const batchMap = new Map(
          (batchRows ?? []).map((row) => {
            const info = Array.isArray(row.stock_batches)
              ? row.stock_batches[0]
              : row.stock_batches;
            return [
              row.batch_id,
              {
                productId: row.product_id,
                quantityOnHand: Number(row.quantity_on_hand),
                expiryDate: info?.expiry_date ?? '',
              },
            ];
          }),
        );

        const requestedPerBatch = new Map<string, number>();

        for (const item of parsed.data.items) {
          const product = productMap.get(item.product_id);
          if (!product) {
            return actionErr('REFERENCED_RECORD', 'errors.referencedRecord');
          }
          if (!product.tracks_expiry) {
            return actionErr('INVARIANT_VIOLATION', 'errors.expiredDisposalProductNotTracked');
          }

          const batchId = item.batch_id;
          if (!batchId) {
            return actionErr('INVARIANT_VIOLATION', 'errors.expiredDisposalBatchRequired');
          }

          const batch = batchMap.get(batchId);
          if (batch && batch.productId === product.id) {
            if (!batch.expiryDate || batch.expiryDate >= businessToday) {
              return actionErr('INVARIANT_VIOLATION', 'errors.expiredDisposalNotExpired');
            }
          }

          const enteredUnitId = item.entered_unit_id ?? product.base_unit_id;
          let factor = 1;
          if (enteredUnitId !== product.base_unit_id) {
            const mappedFactor = conversionMap.get(`${product.id}:${enteredUnitId}`);
            if (mappedFactor === undefined) {
              return actionErr('REFERENCED_RECORD', 'errors.referencedRecord');
            }
            factor = mappedFactor;
          }

          const requestedBaseQty =
            Math.round(Number(item.entered_quantity) * factor * 10000) / 10000;
          const cumulativeQty = (requestedPerBatch.get(batchId) ?? 0) + requestedBaseQty;
          const insufficientCurrentBalance =
            !batch ||
            batch.productId !== product.id ||
            batch.quantityOnHand <= 0 ||
            cumulativeQty > batch.quantityOnHand + 1e-9;

          if (insufficientCurrentBalance) {
            // Re-check idempotency_key to close the concurrent TOCTOU window where an identical
            // request committed between the initial lookup and the batch-balance read.
            // Never assume payload equality here — delegate to the RPC for authoritative
            // advisory locking and request_hash verification (exact replay or 23505 conflict).
            const { data: recheckedTx, error: recheckError } =
              await lookupExistingByIdempotencyKey();

            if (recheckError) {
              return mapServerError(recheckError);
            }
            if (recheckedTx) {
              break;
            }
            return actionErr('INSUFFICIENT_STOCK', 'errors.insufficientStock');
          }

          requestedPerBatch.set(batchId, cumulativeQty);
        }
      }
    }

    const { data, error } = await owner.supabase.rpc('rpc_create_and_post_inventory_transaction', {
      p_transaction_type: parsed.data.transaction_type,
      p_idempotency_key: parsed.data.idempotency_key,
      p_items: parsed.data.items as unknown as Json,
      ...(parsed.data.location_id ? { p_location_id: parsed.data.location_id } : {}),
      ...(parsed.data.supplier_id ? { p_supplier_id: parsed.data.supplier_id } : {}),
      ...(parsed.data.reference_number ? { p_reference_number: parsed.data.reference_number } : {}),
      ...(parsed.data.reason_code ? { p_reason_code: parsed.data.reason_code } : {}),
      ...(parsed.data.notes ? { p_notes: parsed.data.notes } : {}),
    });

    if (error || !data) {
      return mapServerError(error);
    }

    const payload = data as unknown as PostedTransactionRpcResult;
    revalidatePath('/', 'layout');
    return actionOk(payload);
  } catch (error) {
    return mapServerError(error);
  }
}

/**
 * Authoritative Server Action delegating full exact-inverse reversals to
 * PostgreSQL RPC `public.rpc_reverse_inventory_transaction`.
 */
export async function reverseInventoryTransactionAction(
  input: ReverseInventoryTransactionInput,
): Promise<ActionResult<PostedTransactionRpcResult>> {
  const parsed = reverseInventoryTransactionInputSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();

    const { data, error } = await owner.supabase.rpc('rpc_reverse_inventory_transaction', {
      p_original_transaction_id: parsed.data.original_transaction_id,
      p_idempotency_key: parsed.data.idempotency_key,
      p_reason_code: parsed.data.reason_code,
      ...(parsed.data.notes ? { p_notes: parsed.data.notes } : {}),
    });

    if (error || !data) {
      return mapServerError(error);
    }

    const payload = data as unknown as PostedTransactionRpcResult;
    revalidatePath('/', 'layout');
    return actionOk(payload);
  } catch (error) {
    return mapServerError(error);
  }
}
