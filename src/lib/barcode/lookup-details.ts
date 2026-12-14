import type { ProductListItem } from '@/components/products/ProductListClient';
import type { StockCountItemView } from '@/components/stock-opname/StockCountWorkspace';
import type { TransactionProductData } from '@/lib/queries/transaction-form-data';

/**
 * Which workflow is scanning. It decides the MINIMUM product detail the server returns for a
 * uniquely resolved barcode, so no workflow depends on how many products it happened to load.
 */
export type TransactionLookupMode = 'stock_in' | 'stock_out' | 'adjustment';

export type BarcodeLookupContext =
  | { kind: 'products' }
  | { kind: 'transaction'; mode: TransactionLookupMode }
  | { kind: 'stock_count'; stockCountId: string };

/**
 * Product detail fetched from the server by the RESOLVED product id (never searched for again in
 * a client-side array). Only the fields the relevant workflow renders are returned.
 */
export type BarcodeMatchedDetails =
  | {
      kind: 'products';
      /** The row the Products list would render, even if the list itself did not load it. */
      product: ProductListItem | null;
    }
  | {
      kind: 'transaction';
      /** Same shape and eligibility rules as the Stock In / Out / Adjustment product list. */
      product: TransactionProductData | null;
      /** Why `product` is null: archived and not usable here, or the product no longer exists. */
      unavailable?: 'archived' | 'missing';
    }
  | {
      kind: 'stock_count';
      /** Every row of the resolved product inside THIS session (one per batch). */
      items: StockCountItemView[];
    };
