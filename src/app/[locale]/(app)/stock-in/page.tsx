import { getTranslations } from 'next-intl/server';
import { PageHeader } from '@/components/layout/PageHeader';
import { TransactionWorkbench } from '@/components/transactions/TransactionWorkbench';
import { requireAuthenticatedAppContext } from '@/lib/queries/app-context';
import { loadTransactionFormBootstrap } from '@/lib/queries/transaction-form-data';

export const dynamic = 'force-dynamic';

export default async function StockInPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const [context, t] = await Promise.all([
    requireAuthenticatedAppContext(),
    getTranslations({ locale }),
  ]);

  const bootstrap = await loadTransactionFormBootstrap(context, {
    includeArchivedWithStock: false,
  });

  return (
    <div className="space-y-6">
      <PageHeader title={t('pages.stockIn.title')} description={t('pages.stockIn.description')} />
      <TransactionWorkbench mode="stock_in" bootstrap={bootstrap} />
    </div>
  );
}
