import { ArrowLeft } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/layout/PageHeader';
import { ProductForm } from '@/components/products/ProductForm';
import { Button } from '@/components/ui/button';
import { Link } from '@/lib/i18n/navigation';
import { requireAuthenticatedAppContext } from '@/lib/queries/app-context';
import { createSignedImageUrl } from '@/lib/storage/images-server';

export const dynamic = 'force-dynamic';

export default async function EditProductPage({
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

  const { data: product } = await supabase
    .from('products')
    .select(
      'id, sku, name, category_id, base_unit_id, description, purchase_price, selling_price, min_stock_level, tracks_expiry, image_path',
    )
    .eq('id', id)
    .maybeSingle();

  if (!product) {
    notFound();
  }

  const [categoriesRes, unitsRes, movCheck, batchCheck, imageUrl] = await Promise.all([
    supabase.from('categories').select('id, name').order('name', { ascending: true }),
    supabase
      .from('units')
      .select('id, name, symbol')
      .or(`is_active.eq.true,id.eq.${product.base_unit_id}`)
      .order('name', { ascending: true }),
    supabase.from('stock_movements').select('id').eq('product_id', id).limit(1),
    supabase.from('stock_batches').select('id').eq('product_id', id).limit(1),
    createSignedImageUrl(supabase, 'product-images', product.image_path),
  ]);

  const hasHistory = (movCheck.data?.length ?? 0) > 0 || (batchCheck.data?.length ?? 0) > 0;

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('products.editProduct')}
        description={product.name}
        actions={
          <Button variant="outline" size="sm" asChild>
            <Link href={`/products/${product.id}`}>
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>{t('common.back')}</span>
            </Link>
          </Button>
        }
      />

      <ProductForm
        mode="edit"
        productId={product.id}
        hasHistory={hasHistory}
        expiryFeatureEnabled={context.enabledFeatures.expiry_tracking}
        categories={categoriesRes.data ?? []}
        units={unitsRes.data ?? []}
        defaultValues={{
          sku: product.sku,
          name: product.name,
          categoryId: product.category_id ?? '',
          baseUnitId: product.base_unit_id,
          description: product.description ?? '',
          purchasePrice: String(product.purchase_price ?? 0),
          sellingPrice: String(product.selling_price ?? 0),
          minStockLevel: String(product.min_stock_level ?? 0),
          tracksExpiry: product.tracks_expiry,
          primaryBarcode: '',
          imageUrl,
        }}
      />
    </div>
  );
}
