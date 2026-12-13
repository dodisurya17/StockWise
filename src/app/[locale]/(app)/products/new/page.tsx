import { ArrowLeft } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { PageHeader } from '@/components/layout/PageHeader';
import { ProductForm } from '@/components/products/ProductForm';
import { Button } from '@/components/ui/button';
import { Link } from '@/lib/i18n/navigation';
import { requireAuthenticatedAppContext } from '@/lib/queries/app-context';

export const dynamic = 'force-dynamic';

export default async function NewProductPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const [context, t] = await Promise.all([
    requireAuthenticatedAppContext(),
    getTranslations({ locale }),
  ]);

  const [categoriesRes, unitsRes] = await Promise.all([
    context.owner.supabase
      .from('categories')
      .select('id, name')
      .eq('is_active', true)
      .order('name', { ascending: true }),
    context.owner.supabase
      .from('units')
      .select('id, name, symbol')
      .eq('is_active', true)
      .order('name', { ascending: true }),
  ]);

  const units = unitsRes.data ?? [];
  // Preselect configured business default_unit_id (still freely overridable per product)
  const preselectedUnitId =
    units.find((u) => u.id === context.settings.defaultUnitId)?.id ?? units[0]?.id ?? '';

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('products.addProduct')}
        description={t('pages.products.description')}
        actions={
          <Button variant="outline" size="sm" asChild>
            <Link href="/products">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>{t('common.back')}</span>
            </Link>
          </Button>
        }
      />

      <ProductForm
        mode="create"
        expiryFeatureEnabled={context.enabledFeatures.expiry_tracking}
        categories={categoriesRes.data ?? []}
        units={units}
        defaultValues={{
          sku: '',
          name: '',
          categoryId: '',
          baseUnitId: preselectedUnitId,
          description: '',
          purchasePrice: '0',
          sellingPrice: '0',
          minStockLevel: '0',
          tracksExpiry: false,
          primaryBarcode: '',
          imageUrl: null,
        }}
      />
    </div>
  );
}
