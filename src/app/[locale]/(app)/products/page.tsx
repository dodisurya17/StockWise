import { Plus } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { PageHeader } from '@/components/layout/PageHeader';
import { ProductListClient, type ProductListItem } from '@/components/products/ProductListClient';
import { Button } from '@/components/ui/button';
import { Link } from '@/lib/i18n/navigation';
import { evaluateStockAvailability } from '@/lib/inventory/calculations';
import { requirePageAppContext } from '@/lib/queries/app-context';
import { createSignedImageUrl } from '@/lib/storage/images-server';

export const dynamic = 'force-dynamic';

const PAGE_SIZE = 20;

export default async function ProductsPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{
    q?: string;
    category?: string;
    status?: string;
    stock?: string;
    page?: string;
  }>;
}) {
  const { locale } = await params;
  const sp = await searchParams;
  const [context, t] = await Promise.all([
    requirePageAppContext(locale),
    getTranslations({ locale }),
  ]);

  const q = (sp.q ?? '').trim().toLowerCase();
  const categoryFilter = sp.category ?? '';
  const statusFilter = sp.status ?? 'active';
  const stockFilter = sp.stock ?? '';
  const page = Math.max(1, Number(sp.page ?? '1') || 1);

  const [productsRes, categoriesRes, unitsRes, balancesRes, barcodesRes] = await Promise.all([
    context.owner.supabase
      .from('products')
      .select(
        'id, sku, name, category_id, base_unit_id, min_stock_level, tracks_expiry, is_active, image_path',
      )
      .order('name', { ascending: true }),
    context.owner.supabase.from('categories').select('id, name').order('name', { ascending: true }),
    context.owner.supabase.from('units').select('id, symbol'),
    context.owner.supabase
      .from('inventory_balances')
      .select('product_id, quantity_on_hand, average_unit_cost')
      .eq('location_id', context.location.id),
    context.owner.supabase.from('product_barcodes').select('product_id, barcode'),
  ]);

  const categoryNameById = new Map((categoriesRes.data ?? []).map((c) => [c.id, c.name]));
  const unitSymbolById = new Map((unitsRes.data ?? []).map((u) => [u.id, u.symbol]));
  const balanceByProduct = new Map((balancesRes.data ?? []).map((b) => [b.product_id, b]));
  const barcodesByProduct = new Map<string, string[]>();
  for (const bc of barcodesRes.data ?? []) {
    const arr = barcodesByProduct.get(bc.product_id) ?? [];
    arr.push(bc.barcode.toLowerCase());
    barcodesByProduct.set(bc.product_id, arr);
  }

  const enriched = (productsRes.data ?? []).map((p) => {
    const bal = balanceByProduct.get(p.id);
    const qty = Number(bal?.quantity_on_hand ?? 0);
    const avgCost = Number(bal?.average_unit_cost ?? 0);
    const minStock = Number(p.min_stock_level ?? 0);
    const stockStatus = evaluateStockAvailability({
      quantityOnHand: qty,
      minStockLevel: minStock,
    }).status;
    return {
      raw: p,
      quantityOnHand: qty,
      averageUnitCost: avgCost,
      minStockLevel: minStock,
      stockStatus,
      barcodes: barcodesByProduct.get(p.id) ?? [],
    };
  });

  const filtered = enriched.filter((entry) => {
    if (statusFilter === 'active' && !entry.raw.is_active) return false;
    if (statusFilter === 'archived' && entry.raw.is_active) return false;
    if (categoryFilter && entry.raw.category_id !== categoryFilter) return false;
    if (stockFilter && entry.stockStatus !== stockFilter) return false;
    if (q) {
      const matchName = entry.raw.name.toLowerCase().includes(q);
      const matchSku = entry.raw.sku.toLowerCase().includes(q);
      const matchBarcode = entry.barcodes.some((b) => b.includes(q));
      if (!matchName && !matchSku && !matchBarcode) return false;
    }
    return true;
  });

  const total = filtered.length;
  const pageSlice = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const items: ProductListItem[] = await Promise.all(
    pageSlice.map(async (entry) => ({
      id: entry.raw.id,
      sku: entry.raw.sku,
      name: entry.raw.name,
      categoryName: entry.raw.category_id
        ? (categoryNameById.get(entry.raw.category_id) ?? null)
        : null,
      baseUnitSymbol: unitSymbolById.get(entry.raw.base_unit_id) ?? '',
      quantityOnHand: entry.quantityOnHand,
      averageUnitCost: entry.averageUnitCost,
      minStockLevel: entry.minStockLevel,
      stockStatus: entry.stockStatus,
      isActive: entry.raw.is_active,
      tracksExpiry: entry.raw.tracks_expiry,
      imageUrl: await createSignedImageUrl(
        context.owner.supabase,
        'product-images',
        entry.raw.image_path,
      ),
    })),
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('pages.products.title')}
        description={t('pages.products.description')}
        actions={
          <Button asChild>
            <Link href="/products/new">
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>{t('products.addProduct')}</span>
            </Link>
          </Button>
        }
      />

      <ProductListClient
        items={items}
        categories={categoriesRes.data ?? []}
        total={total}
        page={page}
        pageSize={PAGE_SIZE}
        currencyCode={context.settings.currencyCode}
        barcodeScannerEnabled={context.enabledFeatures.barcode_scanner}
        initialFilters={{
          q: sp.q ?? '',
          category: categoryFilter,
          status: statusFilter,
          stock: stockFilter,
        }}
      />
    </div>
  );
}
