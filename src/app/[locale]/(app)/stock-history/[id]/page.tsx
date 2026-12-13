import { ArrowLeft } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { TransactionDetailClient } from '@/components/history/TransactionDetailClient';
import { PageHeader } from '@/components/layout/PageHeader';
import { Button } from '@/components/ui/button';
import { Link } from '@/lib/i18n/navigation';
import { requireAuthenticatedAppContext } from '@/lib/queries/app-context';

export const dynamic = 'force-dynamic';

export default async function TransactionDetailPage({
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

  const { data: tx } = await supabase
    .from('inventory_transactions')
    .select(
      'id, transaction_number, transaction_type, supplier_id, reference_number, reason_code, notes, posted_at, reversal_of_transaction_id',
    )
    .eq('id', id)
    .maybeSingle();

  if (!tx) {
    notFound();
  }

  const [supplierRes, reversalOfRes, reversedByRes, itemsRes, movementsRes, unitsRes] =
    await Promise.all([
      tx.supplier_id
        ? supabase.from('suppliers').select('name').eq('id', tx.supplier_id).maybeSingle()
        : Promise.resolve({ data: null }),
      tx.reversal_of_transaction_id
        ? supabase
            .from('inventory_transactions')
            .select('id, transaction_number')
            .eq('id', tx.reversal_of_transaction_id)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      supabase
        .from('inventory_transactions')
        .select('id, transaction_number')
        .eq('reversal_of_transaction_id', tx.id)
        .maybeSingle(),
      supabase
        .from('inventory_transaction_items')
        .select(
          'id, product_id, entered_quantity, entered_unit_id, conversion_factor_snapshot, base_quantity, movement_direction, unit_cost, products(name, sku, base_unit_id)',
        )
        .eq('transaction_id', tx.id),
      supabase
        .from('stock_movements')
        .select(
          'id, quantity_delta, unit_cost_snapshot, value_delta, products(name, base_unit_id), stock_batches(batch_number)',
        )
        .eq('transaction_id', tx.id),
      supabase.from('units').select('id, symbol'),
    ]);

  const unitSymbolById = new Map((unitsRes.data ?? []).map((u) => [u.id, u.symbol]));

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('history.detailTitle')}
        description={tx.transaction_number}
        actions={
          <Button variant="outline" size="sm" asChild>
            <Link href="/stock-history">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>{t('common.back')}</span>
            </Link>
          </Button>
        }
      />

      <TransactionDetailClient
        data={{
          id: tx.id,
          transactionNumber: tx.transaction_number,
          transactionType: tx.transaction_type,
          supplierName: supplierRes.data?.name ?? null,
          referenceNumber: tx.reference_number,
          reasonCode: tx.reason_code,
          notes: tx.notes,
          postedAt: tx.posted_at,
          reversalOf: reversalOfRes.data
            ? {
                id: reversalOfRes.data.id,
                transactionNumber: reversalOfRes.data.transaction_number,
              }
            : null,
          reversedBy: reversedByRes.data
            ? {
                id: reversedByRes.data.id,
                transactionNumber: reversedByRes.data.transaction_number,
              }
            : null,
          items: (itemsRes.data ?? []).map((item) => {
            const prod = Array.isArray(item.products) ? item.products[0] : item.products;
            return {
              id: item.id,
              productId: item.product_id,
              productName: prod?.name ?? '',
              productSku: prod?.sku ?? '',
              enteredQuantity: Number(item.entered_quantity),
              enteredUnitSymbol: unitSymbolById.get(item.entered_unit_id) ?? '',
              conversionFactorSnapshot: Number(item.conversion_factor_snapshot),
              baseQuantity: Number(item.base_quantity),
              baseUnitSymbol: prod ? (unitSymbolById.get(prod.base_unit_id) ?? '') : '',
              movementDirection: item.movement_direction,
              unitCost: Number(item.unit_cost),
            };
          }),
          movements: (movementsRes.data ?? []).map((mv) => {
            const prod = Array.isArray(mv.products) ? mv.products[0] : mv.products;
            const batch = Array.isArray(mv.stock_batches) ? mv.stock_batches[0] : mv.stock_batches;
            return {
              id: mv.id,
              productName: prod?.name ?? '',
              batchNumber: batch?.batch_number ?? null,
              quantityDelta: Number(mv.quantity_delta),
              unitSymbol: prod ? (unitSymbolById.get(prod.base_unit_id) ?? '') : '',
              unitCostSnapshot: Number(mv.unit_cost_snapshot),
              valueDelta: Number(mv.value_delta),
            };
          }),
          currencyCode: context.settings.currencyCode,
          timezone: context.settings.timezone,
        }}
      />
    </div>
  );
}
