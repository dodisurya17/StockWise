import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ProductListItem } from '@/components/products/ProductListClient';
import type {
  BarcodeLookupContext,
  BarcodeMatchedDetails,
  TransactionLookupMode,
} from '@/lib/barcode/lookup-details';
import { evaluateStockAvailability } from '@/lib/inventory/calculations';
import { createSignedImageUrl } from '@/lib/storage/images-server';
import type { Database } from '@/types/database';
import {
  type TransactionBatchChoice,
  assembleTransactionProduct,
  isTransactionProductEligible,
  toTransactionUnitChoice,
} from './transaction-form-data';
import {
  STOCK_COUNT_ITEM_SELECT,
  type StockCountItemRow,
  toStockCountItemView,
} from './stock-count-items';

type Supabase = SupabaseClient<Database>;

/** Same fallback as the application context when no default location row is readable. */
const FALLBACK_LOCATION_ID = '00000000-0000-4000-8000-000000000201';

async function loadDefaultLocationId(supabase: Supabase): Promise<string> {
  const { data } = await supabase
    .from('locations')
    .select('id')
    .eq('is_default', true)
    .eq('is_active', true)
    .single();
  return data?.id ?? FALLBACK_LOCATION_ID;
}

async function isFeatureOn(supabase: Supabase, featureKey: string): Promise<boolean> {
  const { data } = await supabase
    .from('feature_flags')
    .select('enabled')
    .eq('feature_key', featureKey)
    .maybeSingle();
  return data?.enabled === true;
}

async function loadProductListItem(
  supabase: Supabase,
  productId: string,
): Promise<ProductListItem | null> {
  const { data: product } = await supabase
    .from('products')
    .select(
      'id, sku, name, category_id, base_unit_id, min_stock_level, tracks_expiry, is_active, image_path',
    )
    .eq('id', productId)
    .maybeSingle();
  if (!product) {
    return null;
  }

  const locationId = await loadDefaultLocationId(supabase);
  const [categoryRes, unitRes, balanceRes] = await Promise.all([
    product.category_id
      ? supabase.from('categories').select('name').eq('id', product.category_id).maybeSingle()
      : Promise.resolve({ data: null }),
    supabase.from('units').select('symbol').eq('id', product.base_unit_id).maybeSingle(),
    supabase
      .from('inventory_balances')
      .select('quantity_on_hand, average_unit_cost')
      .eq('product_id', productId)
      .eq('location_id', locationId)
      .maybeSingle(),
  ]);

  const quantityOnHand = Number(balanceRes.data?.quantity_on_hand ?? 0);
  const minStockLevel = Number(product.min_stock_level ?? 0);

  return {
    id: product.id,
    sku: product.sku,
    name: product.name,
    categoryName: categoryRes.data?.name ?? null,
    baseUnitSymbol: unitRes.data?.symbol ?? '',
    quantityOnHand,
    averageUnitCost: Number(balanceRes.data?.average_unit_cost ?? 0),
    minStockLevel,
    stockStatus: evaluateStockAvailability({ quantityOnHand, minStockLevel }).status,
    isActive: product.is_active,
    tracksExpiry: product.tracks_expiry,
    imageUrl: await createSignedImageUrl(supabase, 'product-images', product.image_path),
  };
}

async function loadTransactionDetails(
  supabase: Supabase,
  productId: string,
  mode: TransactionLookupMode,
  matchedBarcode: string,
): Promise<BarcodeMatchedDetails> {
  const [locationId, expiryEnabled] = await Promise.all([
    loadDefaultLocationId(supabase),
    isFeatureOn(supabase, 'expiry_tracking'),
  ]);

  const { data: product } = await supabase
    .from('products')
    .select('id, sku, name, base_unit_id, purchase_price, tracks_expiry, is_active')
    .eq('id', productId)
    .maybeSingle();
  if (!product) {
    return { kind: 'transaction', product: null, unavailable: 'missing' };
  }

  const [balanceRes, conversionsRes] = await Promise.all([
    supabase
      .from('inventory_balances')
      .select('quantity_on_hand, average_unit_cost')
      .eq('product_id', productId)
      .eq('location_id', locationId)
      .maybeSingle(),
    supabase
      .from('product_unit_conversions')
      .select('from_unit_id, conversion_factor')
      .eq('product_id', productId),
  ]);

  // Same eligibility as the Stock In / Stock Out / Adjustment product lists: archived products are
  // excluded, except (Stock Out, Adjustments) when they still hold stock.
  const quantity = Number(balanceRes.data?.quantity_on_hand ?? 0);
  if (!isTransactionProductEligible(product.is_active, quantity, mode !== 'stock_in')) {
    return { kind: 'transaction', product: null, unavailable: 'archived' };
  }

  const conversions = conversionsRes.data ?? [];
  const unitIds = Array.from(
    new Set([product.base_unit_id, ...conversions.map((c) => c.from_unit_id)]),
  );
  const [unitsRes, batchesRes] = await Promise.all([
    supabase.from('units').select('id, name, symbol, dimension, allows_decimal').in('id', unitIds),
    expiryEnabled
      ? supabase
          .from('batch_inventory_balances')
          .select(
            'product_id, batch_id, quantity_on_hand, stock_batches(batch_number, expiry_date, received_at)',
          )
          .eq('product_id', productId)
          .eq('location_id', locationId)
          .gt('quantity_on_hand', 0)
      : Promise.resolve({ data: [] }),
  ]);

  const unitMap = new Map((unitsRes.data ?? []).map((u) => [u.id, u]));
  const baseUnit = unitMap.get(product.base_unit_id);
  if (!baseUnit) {
    return { kind: 'transaction', product: null, unavailable: 'missing' };
  }

  const conversionUnits = conversions.flatMap((c) => {
    const unit = unitMap.get(c.from_unit_id);
    return unit ? [toTransactionUnitChoice(unit, String(c.conversion_factor), false)] : [];
  });

  const batches: TransactionBatchChoice[] = [];
  for (const b of batchesRes.data ?? []) {
    const info = Array.isArray(b.stock_batches) ? b.stock_batches[0] : b.stock_batches;
    if (!info || !info.expiry_date) continue;
    batches.push({
      batchId: b.batch_id,
      batchNumber: info.batch_number,
      expiryDate: info.expiry_date,
      receivedAt: info.received_at,
      quantityOnHand: String(b.quantity_on_hand),
    });
  }

  return {
    kind: 'transaction',
    product: assembleTransactionProduct({
      product,
      baseUnit,
      conversionUnits,
      balance: balanceRes.data ?? undefined,
      batches,
      // Only the barcode that just resolved is needed for text search of this one product.
      barcodes: [matchedBarcode],
    }),
  };
}

async function loadStockCountDetails(
  supabase: Supabase,
  productId: string,
  stockCountId: string,
): Promise<BarcodeMatchedDetails> {
  const { data: session } = await supabase
    .from('stock_counts')
    .select('status')
    .eq('id', stockCountId)
    .maybeSingle();
  if (!session) {
    return { kind: 'stock_count', items: [] };
  }
  const isOpen = session.status === 'draft' || session.status === 'counting';

  // Only THIS product's rows inside THIS session, never the whole session.
  const { data: rows } = await supabase
    .from('stock_count_items')
    .select(STOCK_COUNT_ITEM_SELECT)
    .eq('stock_count_id', stockCountId)
    .eq('product_id', productId)
    .order('created_at', { ascending: true });
  const items = (rows ?? []) as unknown as StockCountItemRow[];
  if (items.length === 0) {
    return { kind: 'stock_count', items: [] };
  }

  const prod = Array.isArray(items[0]?.products) ? items[0]?.products[0] : items[0]?.products;
  const baseUnitId = prod?.base_unit_id;

  const locationId = await loadDefaultLocationId(supabase);
  const [unitsRes, aggRes, batchRes] = await Promise.all([
    baseUnitId
      ? supabase.from('units').select('id, symbol, allows_decimal').eq('id', baseUnitId)
      : Promise.resolve({ data: [] }),
    isOpen
      ? supabase
          .from('inventory_balances')
          .select('product_id, version')
          .eq('location_id', locationId)
          .eq('product_id', productId)
      : Promise.resolve({ data: [] }),
    isOpen
      ? supabase
          .from('batch_inventory_balances')
          .select('product_id, batch_id, version')
          .eq('location_id', locationId)
          .eq('product_id', productId)
      : Promise.resolve({ data: [] }),
  ]);

  const unitById = new Map((unitsRes.data ?? []).map((u) => [u.id, u]));
  const aggVersions = new Map((aggRes.data ?? []).map((b) => [b.product_id, Number(b.version)]));
  const batchVersions = new Map(
    (batchRes.data ?? []).map((b) => [`${b.product_id}:${b.batch_id}`, Number(b.version)]),
  );

  return {
    kind: 'stock_count',
    items: items.map((row) =>
      toStockCountItemView(
        row,
        unitById,
        row.batch_id
          ? (batchVersions.get(`${row.product_id}:${row.batch_id}`) ?? 0)
          : (aggVersions.get(row.product_id) ?? 0),
        isOpen,
      ),
    ),
  };
}

/**
 * Minimum server-side detail for ONE product that PostgreSQL has already resolved from a scan.
 * Reads go through the Owner's RLS-scoped client, are keyed by the resolved product id, and return
 * only what the scanning workflow renders. Nothing here scans or downloads a product catalog.
 */
export async function loadBarcodeMatchedDetails(
  supabase: Supabase,
  context: BarcodeLookupContext,
  productId: string,
  matchedBarcode: string,
): Promise<BarcodeMatchedDetails> {
  switch (context.kind) {
    case 'products':
      return { kind: 'products', product: await loadProductListItem(supabase, productId) };
    case 'transaction':
      return loadTransactionDetails(supabase, productId, context.mode, matchedBarcode);
    case 'stock_count':
      return loadStockCountDetails(supabase, productId, context.stockCountId);
  }
}
