'use server';

import { revalidatePath } from 'next/cache';
import { mapServerError } from '@/lib/actions/error-mapper';
import { type ActionResult, actionOk, validationErr } from '@/lib/actions/result';
import {
  type CreateAndPostInventoryTransactionInput,
  type ReverseInventoryTransactionInput,
  createAndPostInventoryTransactionInputSchema,
  reverseInventoryTransactionInputSchema,
} from '@/lib/inventory/contracts';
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
