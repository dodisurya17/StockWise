import 'server-only';
import {
  type ExpiryAlertLevel,
  type ExpiryBucketKey,
  type StockStatus,
  classifyExpiryBucket,
  compareFefoBatches,
  evaluateExpiryStatus,
  evaluateStockAvailability,
} from '@/lib/inventory/calculations';
import type { AuthenticatedAppContext } from './app-context';
import { getBusinessLocalDateIso } from './transaction-form-data';

export interface ProductStockSnapshot {
  id: string;
  sku: string;
  name: string;
  categoryName: string | null;
  baseUnitSymbol: string;
  isActive: boolean;
  tracksExpiry: boolean;
  minStockLevel: number;
  quantityOnHand: number;
  averageUnitCost: number;
  totalValue: number;
  stockStatus: StockStatus;
}

export interface ExpiryBatchSnapshot {
  batchId: string;
  productId: string;
  productName: string;
  productSku: string;
  productIsActive: boolean;
  baseUnitId: string;
  batchNumber: string;
  expiryDate: string;
  receivedAt: string;
  quantityOnHand: number;
  quantityOnHandText: string;
  unitSymbol: string;
  averageUnitCost: number;
  estimatedValue: number;
  level: ExpiryAlertLevel;
  bucket: ExpiryBucketKey;
  daysUntilExpiry: number;
  matchedThresholdDays: number | null;
}

export interface DailyMovementPoint {
  date: string; // YYYY-MM-DD in business timezone
  inCount: number;
  outCount: number;
}

export interface DashboardMetrics {
  businessDate: string;
  activeProductCount: number;
  inStockCount: number;
  lowStockCount: number;
  outOfStockCount: number;
  totalInventoryValue: number;
  expiredBatchCount: number;
  due1dBatchCount: number;
  due7dBatchCount: number;
  due14dBatchCount: number;
  due30dBatchCount: number;
  safeBatchCount: number;
  expiringSoonBatchCount: number;
  maxExpiryWarningDays: number;
  lowAndOutProducts: ProductStockSnapshot[];
  allProducts: ProductStockSnapshot[];
  expiryBatches: ExpiryBatchSnapshot[];
  dailyMovements: DailyMovementPoint[];
  recentTransactions: {
    id: string;
    transactionNumber: string;
    transactionType: string;
    referenceNumber: string | null;
    postedAt: string;
  }[];
  topMovingProducts: {
    productId: string;
    productName: string;
    productSku: string;
    unitSymbol: string;
    outgoingQuantity: number;
    movementCount: number;
  }[];
}

function buildLastNDates(businessTodayIso: string, days: number): string[] {
  const [y, m, d] = businessTodayIso.split('-').map(Number);
  const base = Date.UTC(y ?? 2026, (m ?? 1) - 1, d ?? 1);
  const dates: string[] = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const dt = new Date(base - i * 86_400_000);
    dates.push(dt.toISOString().slice(0, 10));
  }
  return dates;
}

/**
 * Canonical server-side inventory metrics query shared by Dashboard and Reports
 * so KPI numbers and report totals always match 100% (Master Spec F9).
 */
export async function loadCanonicalInventoryMetrics(
  context: AuthenticatedAppContext,
): Promise<DashboardMetrics> {
  const supabase = context.owner.supabase;
  const businessToday = getBusinessLocalDateIso(context.settings.timezone);
  const thirtyDaysAgoIso = new Date(Date.now() - 31 * 86_400_000).toISOString();
  const expiryTrackingEnabled = context.enabledFeatures.expiry_tracking === true;

  const [productsRes, categoriesRes, unitsRes, balancesRes, batchesRes, txRes, movementsRes] =
    await Promise.all([
      supabase
        .from('products')
        .select(
          'id, sku, name, category_id, base_unit_id, min_stock_level, tracks_expiry, is_active',
        )
        .order('name', { ascending: true }),
      supabase.from('categories').select('id, name'),
      supabase.from('units').select('id, symbol'),
      supabase
        .from('inventory_balances')
        .select('product_id, quantity_on_hand, average_unit_cost, total_value')
        .eq('location_id', context.location.id),
      expiryTrackingEnabled
        ? supabase
            .from('batch_inventory_balances')
            .select(
              'product_id, batch_id, quantity_on_hand, stock_batches(batch_number, expiry_date, received_at)',
            )
            .eq('location_id', context.location.id)
            .gt('quantity_on_hand', 0)
        : Promise.resolve({ data: [] }),
      supabase
        .from('inventory_transactions')
        .select('id, transaction_number, transaction_type, reference_number, posted_at')
        .order('posted_at', { ascending: false })
        .limit(10),
      supabase
        .from('stock_movements')
        .select('product_id, quantity_delta, created_at')
        .eq('location_id', context.location.id)
        .gte('created_at', thirtyDaysAgoIso)
        .order('created_at', { ascending: false })
        .limit(5000),
    ]);

  const catMap = new Map((categoriesRes.data ?? []).map((c) => [c.id, c.name]));
  const unitMap = new Map((unitsRes.data ?? []).map((u) => [u.id, u.symbol]));
  const balMap = new Map((balancesRes.data ?? []).map((b) => [b.product_id, b]));
  const prodMap = new Map((productsRes.data ?? []).map((p) => [p.id, p]));

  const allProducts: ProductStockSnapshot[] = (productsRes.data ?? []).map((p) => {
    const bal = balMap.get(p.id);
    const qty = Number(bal?.quantity_on_hand ?? 0);
    const avg = Number(bal?.average_unit_cost ?? 0);
    const val = Number(bal?.total_value ?? 0);
    const min = Number(p.min_stock_level ?? 0);
    const stockStatus = evaluateStockAvailability({
      quantityOnHand: qty,
      minStockLevel: min,
    }).status;

    return {
      id: p.id,
      sku: p.sku,
      name: p.name,
      categoryName: p.category_id ? (catMap.get(p.category_id) ?? null) : null,
      baseUnitSymbol: unitMap.get(p.base_unit_id) ?? '',
      isActive: p.is_active,
      tracksExpiry: p.tracks_expiry,
      minStockLevel: min,
      quantityOnHand: qty,
      averageUnitCost: avg,
      totalValue: val,
      stockStatus,
    };
  });

  const activeProducts = allProducts.filter((p) => p.isActive);
  const inStockCount = activeProducts.filter((p) => p.stockStatus === 'in_stock').length;
  const lowStockCount = activeProducts.filter((p) => p.stockStatus === 'low_stock').length;
  const outOfStockCount = activeProducts.filter((p) => p.stockStatus === 'out_of_stock').length;
  // Total inventory value covers all stock currently held in warehouse balances
  const totalInventoryValue = allProducts.reduce((sum, p) => sum + p.totalValue, 0);

  const lowAndOutProducts = activeProducts
    .filter((p) => p.stockStatus === 'low_stock' || p.stockStatus === 'out_of_stock')
    .sort((a, b) => a.quantityOnHand - b.quantityOnHand)
    .slice(0, 10);

  const expiryBatches: ExpiryBatchSnapshot[] = [];
  if (expiryTrackingEnabled) {
    for (const row of batchesRes.data ?? []) {
      const info = Array.isArray(row.stock_batches) ? row.stock_batches[0] : row.stock_batches;
      const prod = prodMap.get(row.product_id);
      if (!info?.expiry_date || !prod || !prod.tracks_expiry) continue;
      const evaluation = evaluateExpiryStatus({
        expiryDate: info.expiry_date,
        businessDate: businessToday,
        warningThresholdsDays: context.settings.expiryWarningDays,
      });
      const bal = balMap.get(prod.id);
      const qtyOnHand = Number(row.quantity_on_hand);
      const avgCost = Number(bal?.average_unit_cost ?? 0);
      expiryBatches.push({
        batchId: row.batch_id,
        productId: prod.id,
        productName: prod.name,
        productSku: prod.sku,
        productIsActive: prod.is_active,
        baseUnitId: prod.base_unit_id,
        batchNumber: info.batch_number,
        expiryDate: info.expiry_date,
        receivedAt: info.received_at ?? '',
        quantityOnHand: qtyOnHand,
        quantityOnHandText: String(row.quantity_on_hand),
        unitSymbol: unitMap.get(prod.base_unit_id) ?? '',
        averageUnitCost: avgCost,
        estimatedValue: qtyOnHand * avgCost,
        level: evaluation.level,
        bucket: classifyExpiryBucket(evaluation.daysUntilExpiry),
        daysUntilExpiry: evaluation.daysUntilExpiry,
        matchedThresholdDays: evaluation.matchedThresholdDays,
      });
    }
    expiryBatches.sort(compareFefoBatches);
  }

  const expiredBatchCount = expiryBatches.filter((b) => b.bucket === 'expired').length;
  const due1dBatchCount = expiryBatches.filter((b) => b.bucket === 'due_1d').length;
  const due7dBatchCount = expiryBatches.filter((b) => b.bucket === 'due_7d').length;
  const due14dBatchCount = expiryBatches.filter((b) => b.bucket === 'due_14d').length;
  const due30dBatchCount = expiryBatches.filter((b) => b.bucket === 'due_30d').length;
  const safeBatchCount = expiryBatches.filter((b) => b.bucket === 'safe').length;
  const expiringSoonBatchCount = expiryBatches.filter((b) => b.level === 'expiring_soon').length;
  const maxExpiryWarningDays =
    context.settings.expiryWarningDays.length > 0
      ? Math.max(...context.settings.expiryWarningDays)
      : 30;

  // Build 14-day movement chart in business timezone
  const last14 = buildLastNDates(businessToday, 14);
  const dailyMap = new Map<string, DailyMovementPoint>(
    last14.map((date) => [date, { date, inCount: 0, outCount: 0 }]),
  );

  const dateFmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: context.settings.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });

  const topOutMap = new Map<string, { qty: number; count: number }>();

  for (const mv of movementsRes.data ?? []) {
    const qtyDelta = Number(mv.quantity_delta);
    const localDay = dateFmt.format(new Date(mv.created_at));
    const bucket = dailyMap.get(localDay);
    if (bucket) {
      if (qtyDelta > 0) bucket.inCount += 1;
      else if (qtyDelta < 0) bucket.outCount += 1;
    }

    if (qtyDelta < 0) {
      const curr = topOutMap.get(mv.product_id) ?? { qty: 0, count: 0 };
      curr.qty += Math.abs(qtyDelta);
      curr.count += 1;
      topOutMap.set(mv.product_id, curr);
    }
  }

  const topMovingProducts = Array.from(topOutMap.entries())
    .map(([productId, stats]) => {
      const prod = prodMap.get(productId);
      return {
        productId,
        productName: prod?.name ?? '',
        productSku: prod?.sku ?? '',
        unitSymbol: prod ? (unitMap.get(prod.base_unit_id) ?? '') : '',
        outgoingQuantity: stats.qty,
        movementCount: stats.count,
      };
    })
    .filter((item) => item.productName !== '')
    .sort((a, b) => b.movementCount - a.movementCount || b.outgoingQuantity - a.outgoingQuantity)
    .slice(0, 8);

  return {
    businessDate: businessToday,
    activeProductCount: activeProducts.length,
    inStockCount,
    lowStockCount,
    outOfStockCount,
    totalInventoryValue,
    expiredBatchCount,
    due1dBatchCount,
    due7dBatchCount,
    due14dBatchCount,
    due30dBatchCount,
    safeBatchCount,
    expiringSoonBatchCount,
    maxExpiryWarningDays,
    lowAndOutProducts,
    allProducts,
    expiryBatches,
    dailyMovements: Array.from(dailyMap.values()),
    recentTransactions: (txRes.data ?? []).map((tx) => ({
      id: tx.id,
      transactionNumber: tx.transaction_number,
      transactionType: tx.transaction_type,
      referenceNumber: tx.reference_number,
      postedAt: tx.posted_at,
    })),
    topMovingProducts,
  };
}
