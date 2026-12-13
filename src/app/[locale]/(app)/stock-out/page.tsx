import { getTranslations } from 'next-intl/server';
import { PageHeader } from '@/components/layout/PageHeader';
import { TransactionWorkbench } from '@/components/transactions/TransactionWorkbench';
import { requireAuthenticatedAppContext } from '@/lib/queries/app-context';
import { loadTransactionFormBootstrap } from '@/lib/queries/transaction-form-data';

export const dynamic = 'force-dynamic';

export default async function StockOutPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const [context, t] = await Promise.all([
    requireAuthenticatedAppContext(),
    getTranslations({ locale }),
  ]);

  const bootstrap = await loadTransactionFormBootstrap(context, {
    includeArchivedWithStock: true,
  });

  return (
    <div className="space-y-6">
      <PageHeader title={t('pages.stockOut.title')} description={t('pages.stockOut.description')} />
      <TransactionWorkbench mode="stock_out" bootstrap={bootstrap} />
    </div>
  );
}
