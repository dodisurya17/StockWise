import { getTranslations } from 'next-intl/server';
import { PageHeader } from '@/components/layout/PageHeader';
import {
  type HistoryMovementRow,
  type HistoryTransactionRow,
  StockHistoryClient,
} from '@/components/history/StockHistoryClient';
import { requireAuthenticatedAppContext } from '@/lib/queries/app-context';

export const dynamic = 'force-dynamic';

const PAGE_SIZE = 20;

export default async function StockHistoryPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{
    tab?: string;
    q?: string;
    type?: string;
    from?: string;
    to?: string;
    page?: string;
  }>;
}) {
  const { locale } = await params;
  const sp = await searchParams;
  const [context, t] = await Promise.all([
    requireAuthenticatedAppContext(),
    getTranslations({ locale }),
  ]);

  const supabase = context.owner.supabase;
  const activeTab: 'transactions' | 'movements' =
    sp.tab === 'movements' ? 'movements' : 'transactions';
  const q = (sp.q ?? '').trim().toLowerCase();
  const typeFilter = sp.type ?? '';
  const from = sp.from ?? '';
  const to = sp.to ?? '';
  const page = Math.max(1, Number(sp.page ?? '1') || 1);

  const [txRes, reversalsRes, itemsRes, movementsRes, productsRes, unitsRes, suppliersRes] =
    await Promise.all([
      supabase
        .from('inventory_transactions')
        .select(
          'id, transaction_number, transaction_type, reference_number, reason_code, supplier_id, posted_at, reversal_of_transaction_id',
        )
        .order('posted_at', { ascending: false })
        .limit(500),
      supabase
        .from('inventory_transactions')
        .select('reversal_of_transaction_id')
        .not('reversal_of_transaction_id', 'is', null),
      supabase.from('inventory_transaction_items').select('transaction_id'),
      supabase
        .from('stock_movements')
        .select(
          'id, transaction_id, product_id, batch_id, quantity_delta, unit_cost_snapshot, value_delta, created_at, inventory_transactions(transaction_number, transaction_type), stock_batches(batch_number)',
        )
        .order('created_at', { ascending: false })
        .limit(500),
      supabase.from('products').select('id, name, sku, base_unit_id'),
      supabase.from('units').select('id, symbol'),
      supabase.from('suppliers').select('id, name'),
    ]);

  const reversedIds = new Set(
    (reversalsRes.data ?? [])
      .map((r) => r.reversal_of_transaction_id)
      .filter((id): id is string => Boolean(id)),
  );
  const itemCounts = new Map<string, number>();
  for (const row of itemsRes.data ?? []) {
    itemCounts.set(row.transaction_id, (itemCounts.get(row.transaction_id) ?? 0) + 1);
  }
  const supplierNameById = new Map((suppliersRes.data ?? []).map((s) => [s.id, s.name]));
  const unitSymbolById = new Map((unitsRes.data ?? []).map((u) => [u.id, u.symbol]));
  const productById = new Map((productsRes.data ?? []).map((p) => [p.id, p]));

  const dateFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: context.settings.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });

  function inDateRange(iso: string): boolean {
    const localDate = dateFormatter.format(new Date(iso));
    if (from && localDate < from) return false;
    if (to && localDate > to) return false;
    return true;
  }

  const allTransactions: HistoryTransactionRow[] = (txRes.data ?? [])
    .filter((tx) => {
      if (typeFilter && tx.transaction_type !== typeFilter) return false;
      if (!inDateRange(tx.posted_at)) return false;
      if (q) {
        const matchNum = tx.transaction_number.toLowerCase().includes(q);
        const matchRef = (tx.reference_number ?? '').toLowerCase().includes(q);
        if (!matchNum && !matchRef) return false;
      }
      return true;
    })
    .map((tx) => ({
      id: tx.id,
      transactionNumber: tx.transaction_number,
      transactionType: tx.transaction_type,
      referenceNumber: tx.reference_number,
      reasonCode: tx.reason_code,
      supplierName: tx.supplier_id ? (supplierNameById.get(tx.supplier_id) ?? null) : null,
      postedAt: tx.posted_at,
      itemCount: itemCounts.get(tx.id) ?? 0,
      isReversed: reversedIds.has(tx.id),
      reversalOfId: tx.reversal_of_transaction_id,
    }));

  const allMovements: HistoryMovementRow[] = (movementsRes.data ?? [])
    .map((m) => {
      const tx = Array.isArray(m.inventory_transactions)
        ? m.inventory_transactions[0]
        : m.inventory_transactions;
      const batch = Array.isArray(m.stock_batches) ? m.stock_batches[0] : m.stock_batches;
      const prod = productById.get(m.product_id);
      return {
        id: m.id,
        transactionId: m.transaction_id,
        transactionNumber: tx?.transaction_number ?? '',
        transactionType: tx?.transaction_type ?? 'stock_in',
        productId: m.product_id,
        productName: prod?.name ?? '',
        productSku: prod?.sku ?? '',
        unitSymbol: prod ? (unitSymbolById.get(prod.base_unit_id) ?? '') : '',
        batchNumber: batch?.batch_number ?? null,
        quantityDelta: Number(m.quantity_delta),
        unitCostSnapshot: Number(m.unit_cost_snapshot),
        valueDelta: Number(m.value_delta),
        createdAt: m.created_at,
      };
    })
    .filter((mv) => {
      if (typeFilter && mv.transactionType !== typeFilter) return false;
      if (!inDateRange(mv.createdAt)) return false;
      if (q) {
        const matchTx = mv.transactionNumber.toLowerCase().includes(q);
        const matchProd = mv.productName.toLowerCase().includes(q);
        const matchSku = mv.productSku.toLowerCase().includes(q);
        if (!matchTx && !matchProd && !matchSku) return false;
      }
      return true;
    });

  const txSlice = allTransactions.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const mvSlice = allMovements.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('pages.stockHistory.title')}
        description={t('pages.stockHistory.description')}
      />

      <StockHistoryClient
        activeTab={activeTab}
        transactions={txSlice}
        transactionsTotal={allTransactions.length}
        movements={mvSlice}
        movementsTotal={allMovements.length}
        page={page}
        pageSize={PAGE_SIZE}
        currencyCode={context.settings.currencyCode}
        timezone={context.settings.timezone}
        initialFilters={{ q: sp.q ?? '', type: typeFilter, from, to }}
      />
    </div>
  );
}
