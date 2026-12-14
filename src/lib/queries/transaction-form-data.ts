import 'server-only';
import type { UnitDimension } from '@/lib/inventory/calculations';
import type { AuthenticatedAppContext } from './app-context';

export interface TransactionUnitChoice {
  unitId: string;
  name: string;
  symbol: string;
  dimension: UnitDimension;
  allowsDecimal: boolean;
  conversionFactor: string;
  isBase: boolean;
}

export interface TransactionBatchChoice {
  batchId: string;
  batchNumber: string;
  expiryDate: string;
  receivedAt: string;
  quantityOnHand: string;
}

export interface TransactionProductData {
  id: string;
  sku: string;
  name: string;
  barcodes: string[];
  isActive: boolean;
  tracksExpiry: boolean;
  purchasePrice: string;
  baseUnitId: string;
  baseUnitSymbol: string;
  baseUnitDimension: UnitDimension;
  quantityOnHand: string;
  averageUnitCost: string;
  units: TransactionUnitChoice[];
  batches: TransactionBatchChoice[];
}

export interface TransactionFormBootstrap {
  products: TransactionProductData[];
  suppliers: { id: string; name: string }[];
  currencyCode: string;
  timezone: string;
  businessDate: string;
  expiryTrackingEnabled: boolean;
  barcodeScannerEnabled: boolean;
}

export function getBusinessLocalDateIso(timeZone?: string | null, now = new Date()): string {
  const resolvedTz = timeZone && timeZone.trim() !== '' ? timeZone.trim() : 'Asia/Jakarta';
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: resolvedTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  } catch {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Jakarta',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  }

  const parts = formatter.formatToParts(now);

  const year = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

export interface TransactionUnitRow {
  id: string;
  name: string;
  symbol: string;
  dimension: string;
  allows_decimal: boolean;
}

export function toTransactionUnitChoice(
  unit: TransactionUnitRow,
  conversionFactor: string,
  isBase: boolean,
): TransactionUnitChoice {
  return {
    unitId: unit.id,
    name: unit.name,
    symbol: unit.symbol,
    dimension: unit.dimension as UnitDimension,
    allowsDecimal: unit.allows_decimal,
    conversionFactor,
    isBase,
  };
}

/**
 * Whether a product may appear in a transaction workflow. Archived products are excluded unless
 * the workflow allows archived products that still hold stock (Stock Out and Adjustments).
 */
export function isTransactionProductEligible(
  isActive: boolean,
  quantityOnHand: number,
  includeArchivedWithStock: boolean,
): boolean {
  return isActive || (includeArchivedWithStock && quantityOnHand > 0);
}

export function sortTransactionBatches(
  batches: TransactionBatchChoice[],
): TransactionBatchChoice[] {
  return [...batches].sort((a, b) => {
    if (a.expiryDate !== b.expiryDate) return a.expiryDate < b.expiryDate ? -1 : 1;
    if (a.receivedAt !== b.receivedAt) return a.receivedAt < b.receivedAt ? -1 : 1;
    return a.batchId < b.batchId ? -1 : a.batchId > b.batchId ? 1 : 0;
  });
}

/**
 * Builds one `TransactionProductData`. Used by BOTH the whole-list bootstrap and the single-product
 * server lookup after a barcode scan, so the two can never disagree about a product's shape.
 */
export function assembleTransactionProduct(args: {
  product: {
    id: string;
    sku: string;
    name: string;
    is_active: boolean;
    tracks_expiry: boolean;
    purchase_price: number | string | null;
  };
  baseUnit: TransactionUnitRow;
  conversionUnits: TransactionUnitChoice[];
  balance: { quantity_on_hand: number | string; average_unit_cost: number | string } | undefined;
  batches: TransactionBatchChoice[];
  barcodes: string[];
}): TransactionProductData {
  const { product, baseUnit, balance } = args;
  return {
    id: product.id,
    sku: product.sku,
    name: product.name,
    barcodes: args.barcodes,
    isActive: product.is_active,
    tracksExpiry: product.tracks_expiry,
    purchasePrice: String(product.purchase_price ?? 0),
    baseUnitId: baseUnit.id,
    baseUnitSymbol: baseUnit.symbol,
    baseUnitDimension: baseUnit.dimension as UnitDimension,
    quantityOnHand: String(balance?.quantity_on_hand ?? 0),
    averageUnitCost: String(balance?.average_unit_cost ?? 0),
    units: [toTransactionUnitChoice(baseUnit, '1', true), ...args.conversionUnits],
    batches: sortTransactionBatches(args.batches),
  };
}

export async function loadTransactionFormBootstrap(
  context: AuthenticatedAppContext,
  options: { includeArchivedWithStock?: boolean } = {},
): Promise<TransactionFormBootstrap> {
  const supabase = context.owner.supabase;

  const [
    productsRes,
    unitsRes,
    conversionsRes,
    barcodesRes,
    balancesRes,
    batchesRes,
    suppliersRes,
  ] = await Promise.all([
    supabase
      .from('products')
      .select('id, sku, name, base_unit_id, purchase_price, tracks_expiry, is_active')
      .order('name', { ascending: true }),
    supabase.from('units').select('id, name, symbol, dimension, allows_decimal'),
    supabase.from('product_unit_conversions').select('product_id, from_unit_id, conversion_factor'),
    supabase.from('product_barcodes').select('product_id, barcode'),
    supabase
      .from('inventory_balances')
      .select('product_id, quantity_on_hand, average_unit_cost')
      .eq('location_id', context.location.id),
    context.enabledFeatures.expiry_tracking
      ? supabase
          .from('batch_inventory_balances')
          .select(
            'product_id, batch_id, quantity_on_hand, stock_batches(batch_number, expiry_date, received_at)',
          )
          .eq('location_id', context.location.id)
          .gt('quantity_on_hand', 0)
      : Promise.resolve({ data: [] }),
    supabase
      .from('suppliers')
      .select('id, name')
      .eq('is_active', true)
      .order('name', { ascending: true }),
  ]);

  const unitMap = new Map((unitsRes.data ?? []).map((u) => [u.id, u]));
  const balanceMap = new Map((balancesRes.data ?? []).map((b) => [b.product_id, b]));

  const barcodesByProduct = new Map<string, string[]>();
  for (const b of barcodesRes.data ?? []) {
    const arr = barcodesByProduct.get(b.product_id) ?? [];
    arr.push(b.barcode);
    barcodesByProduct.set(b.product_id, arr);
  }

  const conversionsByProduct = new Map<string, TransactionUnitChoice[]>();
  for (const c of conversionsRes.data ?? []) {
    const u = unitMap.get(c.from_unit_id);
    if (!u) continue;
    const arr = conversionsByProduct.get(c.product_id) ?? [];
    arr.push(toTransactionUnitChoice(u, String(c.conversion_factor), false));
    conversionsByProduct.set(c.product_id, arr);
  }

  const batchesByProduct = new Map<string, TransactionBatchChoice[]>();
  for (const b of batchesRes.data ?? []) {
    const info = Array.isArray(b.stock_batches) ? b.stock_batches[0] : b.stock_batches;
    if (!info || !info.expiry_date) continue;
    const arr = batchesByProduct.get(b.product_id) ?? [];
    arr.push({
      batchId: b.batch_id,
      batchNumber: info.batch_number,
      expiryDate: info.expiry_date,
      receivedAt: info.received_at,
      quantityOnHand: String(b.quantity_on_hand),
    });
    batchesByProduct.set(b.product_id, arr);
  }

  const products: TransactionProductData[] = [];
  for (const p of productsRes.data ?? []) {
    const bal = balanceMap.get(p.id);
    const qtyNum = Number(bal?.quantity_on_hand ?? 0);
    if (
      !isTransactionProductEligible(p.is_active, qtyNum, Boolean(options.includeArchivedWithStock))
    ) {
      continue;
    }

    const baseUnit = unitMap.get(p.base_unit_id);
    if (!baseUnit) continue;

    products.push(
      assembleTransactionProduct({
        product: p,
        baseUnit,
        conversionUnits: conversionsByProduct.get(p.id) ?? [],
        balance: bal,
        batches: batchesByProduct.get(p.id) ?? [],
        barcodes: barcodesByProduct.get(p.id) ?? [],
      }),
    );
  }

  return {
    products,
    suppliers: suppliersRes.data ?? [],
    currencyCode: context.settings.currencyCode,
    timezone: context.settings.timezone,
    businessDate: getBusinessLocalDateIso(context.settings.timezone),
    expiryTrackingEnabled: context.enabledFeatures.expiry_tracking,
    barcodeScannerEnabled: context.enabledFeatures.barcode_scanner,
  };
}
