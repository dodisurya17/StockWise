import { getTranslations } from 'next-intl/server';
import { PageHeader } from '@/components/layout/PageHeader';
import { TransactionWorkbench } from '@/components/transactions/TransactionWorkbench';
import { requirePageAppContext } from '@/lib/queries/app-context';
import { loadTransactionFormBootstrap } from '@/lib/queries/transaction-form-data';

export const dynamic = 'force-dynamic';

export default async function AdjustmentsPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const [context, t] = await Promise.all([
    requirePageAppContext(locale),
    getTranslations({ locale }),
  ]);

  const bootstrap = await loadTransactionFormBootstrap(context, {
    includeArchivedWithStock: true,
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('pages.adjustments.title')}
        description={t('pages.adjustments.description')}
      />
      <TransactionWorkbench mode="adjustment" bootstrap={bootstrap} />
    </div>
  );
}
