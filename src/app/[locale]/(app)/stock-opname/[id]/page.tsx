import { ArrowLeft } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/layout/PageHeader';
import { StockCountWorkspace } from '@/components/stock-opname/StockCountWorkspace';
import { Button } from '@/components/ui/button';
import { Link } from '@/lib/i18n/navigation';
import { requireAuthenticatedAppContext } from '@/lib/queries/app-context';

export const dynamic = 'force-dynamic';

export default async function StockOpnameDetailPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { locale, id } = await params;
  const [context, t] = await Promise.all([
    requireAuthenticatedAppContext(),
    getTranslations({ locale }),
  ]);

  const supabase = context.owner.supabase;

  const { data: session } = await supabase
    .from('stock_counts')
    .select('id, count_number, status, notes, posted_transaction_id')
    .eq('id', id)
    .maybeSingle();

  if (!session) {
    notFound();
  }

  const [itemsRes, unitsRes] = await Promise.all([
    supabase
      .from('stock_count_items')
      .select(
        'id, product_id, batch_id, system_quantity_snapshot, counted_quantity, balance_version_snapshot, notes, products(name, sku, base_unit_id), stock_batches(batch_number, expiry_date)',
      )
      .eq('stock_count_id', id)
      .order('created_at', { ascending: true }),
    supabase.from('units').select('id, symbol, allows_decimal'),
  ]);

  const rawItems = itemsRes.data ?? [];
  const productIds = Array.from(new Set(rawItems.map((i) => i.product_id)));
  const unitById = new Map((unitsRes.data ?? []).map((u) => [u.id, u]));

  const isOpen = session.status === 'draft' || session.status === 'counting';
  const [aggRes, batchRes] =
    isOpen && productIds.length > 0
      ? await Promise.all([
          supabase
            .from('inventory_balances')
            .select('product_id, version')
            .eq('location_id', context.location.id)
            .in('product_id', productIds),
          supabase
            .from('batch_inventory_balances')
            .select('product_id, batch_id, version')
            .eq('location_id', context.location.id)
            .in('product_id', productIds),
        ])
      : [{ data: [] }, { data: [] }];

  const aggVersions = new Map((aggRes.data ?? []).map((b) => [b.product_id, Number(b.version)]));
  const batchVersions = new Map(
    (batchRes.data ?? []).map((b) => [`${b.product_id}:${b.batch_id}`, Number(b.version)]),
  );

  const items = rawItems.map((row) => {
    const prod = Array.isArray(row.products) ? row.products[0] : row.products;
    const batch = Array.isArray(row.stock_batches) ? row.stock_batches[0] : row.stock_batches;
    const unit = prod ? unitById.get(prod.base_unit_id) : undefined;
    const liveVersion = row.batch_id
      ? (batchVersions.get(`${row.product_id}:${row.batch_id}`) ?? 0)
      : (aggVersions.get(row.product_id) ?? 0);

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
  });

  const workspaceKey = items
    .map(
      (i) =>
        `${i.id}:${i.systemQuantitySnapshot}:${i.countedQuantity ?? 'null'}:${i.isStale ? '1' : '0'}`,
    )
    .join('|');

  return (
    <div className="space-y-6">
      <PageHeader
        title={session.count_number}
        description={t('pages.stockOpname.description')}
        actions={
          <Button variant="outline" size="sm" asChild>
            <Link href="/stock-opname">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>{t('common.back')}</span>
            </Link>
          </Button>
        }
      />

      <StockCountWorkspace
        key={`${session.status}:${workspaceKey}`}
        session={{
          id: session.id,
          countNumber: session.count_number,
          status: session.status as 'draft' | 'counting' | 'posted' | 'cancelled',
          notes: session.notes,
          postedTransactionId: session.posted_transaction_id,
        }}
        items={items}
        timezone={context.settings.timezone}
      />
    </div>
  );
}
