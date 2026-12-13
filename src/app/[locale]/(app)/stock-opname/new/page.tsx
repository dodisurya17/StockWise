import { ArrowLeft } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { PageHeader } from '@/components/layout/PageHeader';
import { CreateStockCountForm } from '@/components/stock-opname/CreateStockCountForm';
import { Button } from '@/components/ui/button';
import { Link } from '@/lib/i18n/navigation';
import { requireAuthenticatedAppContext } from '@/lib/queries/app-context';

export const dynamic = 'force-dynamic';

export default async function NewStockOpnamePage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const [context, t] = await Promise.all([
    requireAuthenticatedAppContext(),
    getTranslations({ locale }),
  ]);

  const [categoriesRes, productsRes] = await Promise.all([
    context.owner.supabase
      .from('categories')
      .select('id, name')
      .eq('is_active', true)
      .order('name', { ascending: true }),
    context.owner.supabase
      .from('products')
      .select('id, sku, name')
      .eq('is_active', true)
      .order('name', { ascending: true }),
  ]);

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('stockOpname.newSessionTitle')}
        description={t('stockOpname.newSessionDescription')}
        actions={
          <Button variant="outline" size="sm" asChild>
            <Link href="/stock-opname">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>{t('common.back')}</span>
            </Link>
          </Button>
        }
      />

      <CreateStockCountForm
        categories={categoriesRes.data ?? []}
        products={productsRes.data ?? []}
      />
    </div>
  );
}
