import { STOCK_OUT_REASON_CODES } from '@/lib/inventory/contracts';
import type { TransactionFormBootstrap } from '@/lib/queries/transaction-form-data';

export interface StockOutSearchParams {
  productId?: string;
  batchId?: string;
  reason?: string;
  qty?: string;
}

export interface StockOutInitialDraftResult {
  reasonCode?: string;
  productId?: string;
  enteredUnitId?: string;
  enteredQuantity?: string;
  batchId?: string;
  prefillRejectedReason?: 'non_expired_batch' | 'non_expiry_product';
}

/**
 * Validates optional URL query parameters for `/stock-out` strictly against authoritative
 * server-loaded bootstrap data. URL parameters NEVER act as authorization:
 * - For `reason=expired`, a prefilled `batchId` is accepted ONLY if the product tracks expiry,
 *   the batch belongs to the product with positive balance, AND `expiryDate < businessDate`
 *   (rejecting future and current-day batches).
 */
export function resolveStockOutInitialDraft(
  sp: StockOutSearchParams,
  bootstrap: Pick<TransactionFormBootstrap, 'products' | 'businessDate'>,
): StockOutInitialDraftResult | undefined {
  const validReason =
    sp.reason && (STOCK_OUT_REASON_CODES as readonly string[]).includes(sp.reason)
      ? sp.reason
      : undefined;

  const matchedProduct = sp.productId
    ? bootstrap.products.find((p) => p.id === sp.productId)
    : undefined;

  if (!validReason && !matchedProduct) {
    return undefined;
  }

  let matchedBatch: TransactionFormBootstrap['products'][number]['batches'][number] | undefined;
  let prefillRejectedReason: StockOutInitialDraftResult['prefillRejectedReason'];

  if (validReason === 'expired' && matchedProduct) {
    if (!matchedProduct.tracksExpiry) {
      prefillRejectedReason = 'non_expiry_product';
    } else if (sp.batchId) {
      const candidate = matchedProduct.batches.find((b) => b.batchId === sp.batchId);
      if (
        candidate &&
        Number(candidate.quantityOnHand) > 0 &&
        candidate.expiryDate < bootstrap.businessDate
      ) {
        matchedBatch = candidate;
      } else {
        prefillRejectedReason = 'non_expired_batch';
      }
    }
  }

  const rawQty = sp.qty?.trim();
  const validQty =
    validReason === 'expired' && !matchedBatch
      ? undefined
      : rawQty && /^\d+(\.\d{1,4})?$/.test(rawQty) && Number(rawQty) > 0
        ? matchedBatch && Number(rawQty) > Number(matchedBatch.quantityOnHand)
          ? matchedBatch.quantityOnHand
          : rawQty
        : matchedBatch?.quantityOnHand;

  return {
    ...(validReason ? { reasonCode: validReason } : {}),
    ...(matchedProduct && prefillRejectedReason !== 'non_expiry_product'
      ? {
          productId: matchedProduct.id,
          enteredUnitId: matchedProduct.baseUnitId,
        }
      : {}),
    ...(matchedBatch ? { batchId: matchedBatch.batchId } : {}),
    ...(validQty ? { enteredQuantity: validQty } : {}),
    ...(prefillRejectedReason ? { prefillRejectedReason } : {}),
  };
}
