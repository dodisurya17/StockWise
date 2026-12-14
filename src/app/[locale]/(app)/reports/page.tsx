import { getTranslations } from 'next-intl/server';
import { PageHeader } from '@/components/layout/PageHeader';
import {
  type ReportMovementRow,
  type ReportOpnameRow,
  type ReportTabKey,
  ReportsWorkspace,
} from '@/components/reports/ReportsWorkspace';
import { requirePageAppContext } from '@/lib/queries/app-context';
import { loadCanonicalInventoryMetrics } from '@/lib/queries/inventory-metrics';
import { isFeatureEnabled } from '@/lib/security/features';

export const dynamic = 'force-dynamic';

const VALID_REPORTS: readonly ReportTabKey[] = [
  'current_stock',
  'low_stock',
  'out_of_stock',
  'stock_movement',
  'stock_in',
  'stock_out',
  'inventory_valuation',
  'expiry',
  'stock_opname',
];

export default async function ReportsPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ report?: string; from?: string; to?: string; includeArchived?: string }>;
}) {
  const { locale } = await params;
  const sp = await searchParams;
  const [context, t] = await Promise.all([
    requirePageAppContext(locale),
    getTranslations({ locale }),
  ]);

  const expiryTrackingEnabled = isFeatureEnabled(context.enabledFeatures, 'expiry_tracking');
  const rawReport = sp.report as ReportTabKey | undefined;
  const expiryReportBlocked = rawReport === 'expiry' && !expiryTrackingEnabled;
  const activeReport: ReportTabKey =
    rawReport && VALID_REPORTS.includes(rawReport) ? rawReport : 'current_stock';
  const from = sp.from ?? '';
  const to = sp.to ?? '';
  const includeArchived = sp.includeArchived === '1';

  const supabase = context.owner.supabase;

  const [metrics, movementsRes, unitsRes, countsRes, countItemsRes] = await Promise.all([
    loadCanonicalInventoryMetrics(context),
    supabase
      .from('stock_movements')
      .select(
        'id, transaction_id, product_id, quantity_delta, unit_cost_snapshot, value_delta, created_at, inventory_transactions(transaction_number, transaction_type), products(name, sku, base_unit_id)',
      )
      .eq('location_id', context.location.id)
      .order('created_at', { ascending: false })
      .limit(500),
    supabase.from('units').select('id, symbol'),
    supabase
      .from('stock_counts')
      .select('id, count_number, status, created_at, completed_at')
      .order('created_at', { ascending: false })
      .limit(100),
    supabase.from('stock_count_items').select('stock_count_id, variance_quantity'),
  ]);

  const unitMap = new Map((unitsRes.data ?? []).map((u) => [u.id, u.symbol]));
  const dateFmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: context.settings.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });

  const movements: ReportMovementRow[] = (movementsRes.data ?? [])
    .filter((m) => {
      const d = dateFmt.format(new Date(m.created_at));
      if (from && d < from) return false;
      if (to && d > to) return false;
      return true;
    })
    .map((m) => {
      const tx = Array.isArray(m.inventory_transactions)
        ? m.inventory_transactions[0]
        : m.inventory_transactions;
      const prod = Array.isArray(m.products) ? m.products[0] : m.products;
      return {
        id: m.id,
        transactionId: m.transaction_id,
        transactionNumber: tx?.transaction_number ?? '',
        transactionType: tx?.transaction_type ?? 'stock_in',
        productName: prod?.name ?? '',
        productSku: prod?.sku ?? '',
        unitSymbol: prod ? (unitMap.get(prod.base_unit_id) ?? '') : '',
        quantityDelta: Number(m.quantity_delta),
        unitCostSnapshot: Number(m.unit_cost_snapshot),
        valueDelta: Number(m.value_delta),
        createdAt: m.created_at,
      };
    });

  const opnameStats = new Map<string, { total: number; variance: number }>();
  for (const item of countItemsRes.data ?? []) {
    const entry = opnameStats.get(item.stock_count_id) ?? { total: 0, variance: 0 };
    entry.total += 1;
    if (item.variance_quantity !== null && Number(item.variance_quantity) !== 0) {
      entry.variance += 1;
    }
    opnameStats.set(item.stock_count_id, entry);
  }

  const opnames: ReportOpnameRow[] = (countsRes.data ?? []).map((sc) => {
    const st = opnameStats.get(sc.id) ?? { total: 0, variance: 0 };
    return {
      id: sc.id,
      countNumber: sc.count_number,
      status: sc.status,
      itemCount: st.total,
      varianceItems: st.variance,
      createdAt: sc.created_at,
      completedAt: sc.completed_at,
    };
  });

  return (
    <div className="space-y-6">
      <PageHeader title={t('pages.reports.title')} description={t('pages.reports.description')} />

      <ReportsWorkspace
        activeReport={activeReport}
        from={from}
        to={to}
        includeArchived={includeArchived}
        expiryTrackingEnabled={expiryTrackingEnabled}
        expiryReportBlocked={expiryReportBlocked}
        currencyCode={context.settings.currencyCode}
        timezone={context.settings.timezone}
        products={metrics.allProducts}
        expiryBatches={expiryTrackingEnabled ? metrics.expiryBatches : []}
        movements={movements}
        opnames={opnames}
      />
    </div>
  );
}
