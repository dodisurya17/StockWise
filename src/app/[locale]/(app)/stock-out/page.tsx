import { getTranslations } from 'next-intl/server';
import { PageHeader } from '@/components/layout/PageHeader';
import { TransactionWorkbench } from '@/components/transactions/TransactionWorkbench';
import { resolveStockOutInitialDraft } from '@/lib/inventory/stock-out-prefill';
import { requirePageAppContext } from '@/lib/queries/app-context';
import { loadTransactionFormBootstrap } from '@/lib/queries/transaction-form-data';

export const dynamic = 'force-dynamic';

export default async function StockOutPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ productId?: string; batchId?: string; reason?: string; qty?: string }>;
}) {
  const { locale } = await params;
  const sp = await searchParams;
  const [context, t] = await Promise.all([
    requirePageAppContext(locale),
    getTranslations({ locale }),
  ]);

  const bootstrap = await loadTransactionFormBootstrap(context, {
    includeArchivedWithStock: true,
  });

  // Server-side validation of optional disposal prefill query parameters.
  // URL parameters never act as authorization and non-expired batches are rejected.
  const initialDraft = resolveStockOutInitialDraft(sp, bootstrap);

  return (
    <div className="space-y-6">
      <PageHeader title={t('pages.stockOut.title')} description={t('pages.stockOut.description')} />
      <TransactionWorkbench mode="stock_out" bootstrap={bootstrap} initialDraft={initialDraft} />
    </div>
  );
}
