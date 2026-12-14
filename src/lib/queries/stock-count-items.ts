import 'server-only';
import type { StockCountItemView } from '@/components/stock-opname/StockCountWorkspace';

/** Columns every Stock Opname item read needs (the page and the barcode lookup share it). */
export const STOCK_COUNT_ITEM_SELECT =
  'id, product_id, batch_id, system_quantity_snapshot, counted_quantity, balance_version_snapshot, notes, products(name, sku, base_unit_id), stock_batches(batch_number, expiry_date)';

type Embedded<T> = T | T[] | null;

export interface StockCountItemRow {
  id: string;
  product_id: string;
  batch_id: string | null;
  system_quantity_snapshot: number | string;
  counted_quantity: number | string | null;
  balance_version_snapshot: number | string;
  notes: string | null;
  products: Embedded<{ name: string; sku: string; base_unit_id: string }>;
  stock_batches: Embedded<{ batch_number: string; expiry_date: string | null }>;
}

export interface StockCountUnitRow {
  id: string;
  symbol: string;
  allows_decimal: boolean;
}

function first<T>(value: Embedded<T>): T | null {
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

/**
 * Maps one `stock_count_items` row to the view the workspace renders. `liveVersion` is the current
 * balance version of the row's product (or product + batch); it only matters while the session is
 * open, where a changed version marks the row stale.
 */
export function toStockCountItemView(
  row: StockCountItemRow,
  unitById: ReadonlyMap<string, StockCountUnitRow>,
  liveVersion: number,
  isOpen: boolean,
): StockCountItemView {
  const prod = first(row.products);
  const batch = first(row.stock_batches);
  const unit = prod ? unitById.get(prod.base_unit_id) : undefined;

  return {
    id: row.id,
    productId: row.product_id,
    productName: prod?.name ?? '',
    productSku: prod?.sku ?? '',
    unitSymbol: unit?.symbol ?? '',
    allowsDecimal: unit?.allows_decimal ?? false,
    batchNumber: batch?.batch_number ?? null,
    expiryDate: batch?.expiry_date ?? null,
    systemQuantitySnapshot: Number(row.system_quantity_snapshot),
    countedQuantity: row.counted_quantity === null ? null : Number(row.counted_quantity),
    notes: row.notes,
    isStale: isOpen && liveVersion !== Number(row.balance_version_snapshot),
  };
}
