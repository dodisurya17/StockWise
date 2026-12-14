import { ArrowLeft } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/layout/PageHeader';
import { ProductDetailClient } from '@/components/products/ProductDetailClient';
import { Button } from '@/components/ui/button';
import { Link } from '@/lib/i18n/navigation';
import type { StoredBarcodeSymbology } from '@/lib/barcode/barcode-utils';
import { evaluateStockAvailability } from '@/lib/inventory/calculations';
import { requirePageAppContext } from '@/lib/queries/app-context';
import { createSignedImageUrl } from '@/lib/storage/images-server';

export const dynamic = 'force-dynamic';

export default async function ProductDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; id: string }>;
  searchParams: Promise<{ batch?: string }>;
}) {
  const { locale, id } = await params;
  const sp = await searchParams;
  const highlightedBatchId = sp.batch ?? undefined;
  const [context, t] = await Promise.all([
    requirePageAppContext(locale),
    getTranslations({ locale }),
  ]);

  const supabase = context.owner.supabase;

  const { data: product } = await supabase
    .from('products')
    .select(
      'id, sku, name, category_id, base_unit_id, description, purchase_price, selling_price, min_stock_level, tracks_expiry, is_active, image_path',
    )
    .eq('id', id)
    .maybeSingle();

  if (!product) {
    notFound();
  }

  const [
    categoryRes,
    unitsRes,
    balanceRes,
    barcodesRes,
    conversionsRes,
    batchBalancesRes,
    movementsRes,
    openingItemsRes,
    imageUrl,
  ] = await Promise.all([
    product.category_id
      ? supabase.from('categories').select('name').eq('id', product.category_id).maybeSingle()
      : Promise.resolve({ data: null }),
    supabase
      .from('units')
      .select('id, name, symbol, dimension, allows_decimal, is_active')
      .order('name', { ascending: true }),
    supabase
      .from('inventory_balances')
      .select('quantity_on_hand, average_unit_cost, total_value')
      .eq('product_id', id)
      .eq('location_id', context.location.id)
      .maybeSingle(),
    supabase
      .from('product_barcodes')
      .select('id, barcode, symbology, canonical_key, is_primary')
      .eq('product_id', id)
      .order('is_primary', { ascending: false })
      .order('created_at', { ascending: true }),
    supabase
      .from('product_unit_conversions')
      .select('id, from_unit_id, conversion_factor')
      .eq('product_id', id),
    supabase
      .from('batch_inventory_balances')
      .select('batch_id, quantity_on_hand, stock_batches(batch_number, expiry_date)')
      .eq('product_id', id)
      .eq('location_id', context.location.id)
      .gt('quantity_on_hand', 0),
    supabase
      .from('stock_movements')
      .select(
        'id, transaction_id, quantity_delta, unit_cost_snapshot, value_delta, created_at, batch_id, inventory_transactions(transaction_number, transaction_type), stock_batches(batch_number)',
      )
      .eq('product_id', id)
      .eq('location_id', context.location.id)
      .order('created_at', { ascending: false })
      .limit(15),
    supabase
      .from('inventory_transaction_items')
      .select('transaction_id, inventory_transactions!inner(id, transaction_type)')
      .eq('product_id', id)
      .eq('location_id', context.location.id)
      .eq('inventory_transactions.transaction_type', 'opening_stock'),
    createSignedImageUrl(supabase, 'product-images', product.image_path),
  ]);

  // Exclude reversed opening_stock transactions so Owner can record opening stock again after a reversal
  // (matching DB RPC `rpc_create_and_post_inventory_transaction` duplicate-opening check).
  const openingTxIds = Array.from(
    new Set((openingItemsRes.data ?? []).map((row) => row.transaction_id)),
  );
  let hasActiveOpeningStock = false;
  if (openingTxIds.length > 0) {
    const { data: reversedOpeningRows } = await supabase
      .from('inventory_transactions')
      .select('reversal_of_transaction_id')
      .in('reversal_of_transaction_id', openingTxIds);
    const reversedSet = new Set(
      (reversedOpeningRows ?? [])
        .map((r) => r.reversal_of_transaction_id)
        .filter((v): v is string => Boolean(v)),
    );
    hasActiveOpeningStock = openingTxIds.some((txId) => !reversedSet.has(txId));
  }

  const allUnits = unitsRes.data ?? [];
  const unitById = new Map(allUnits.map((u) => [u.id, u]));
  const baseUnit = unitById.get(product.base_unit_id);

  const existingFromUnitIds = new Set((conversionsRes.data ?? []).map((c) => c.from_unit_id));
  const compatibleUnits = allUnits
    .filter(
      (u) =>
        u.is_active &&
        u.id !== product.base_unit_id &&
        u.dimension === (baseUnit?.dimension ?? 'count') &&
        !existingFromUnitIds.has(u.id),
    )
    .map((u) => ({ id: u.id, name: u.name, symbol: u.symbol }));

  const qty = Number(balanceRes.data?.quantity_on_hand ?? 0);
  const avgCost = Number(balanceRes.data?.average_unit_cost ?? 0);
  const totalVal = Number(balanceRes.data?.total_value ?? 0);

  return (
    <div className="space-y-6">
      <PageHeader
        title={product.name}
        description={t('products.productDetail')}
        actions={
          <Button variant="outline" size="sm" asChild>
            <Link href="/products">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>{t('common.back')}</span>
            </Link>
          </Button>
        }
      />

      <ProductDetailClient
        product={{
          id: product.id,
          sku: product.sku,
          name: product.name,
          categoryName: categoryRes.data?.name ?? null,
          baseUnitId: product.base_unit_id,
          baseUnitName: baseUnit?.name ?? '',
          baseUnitSymbol: baseUnit?.symbol ?? '',
          baseUnitDimension: baseUnit?.dimension ?? 'count',
          baseUnitAllowsDecimal: baseUnit?.allows_decimal ?? false,
          description: product.description,
          purchasePrice: Number(product.purchase_price ?? 0),
          sellingPrice: Number(product.selling_price ?? 0),
          minStockLevel: Number(product.min_stock_level ?? 0),
          tracksExpiry: product.tracks_expiry,
          isActive: product.is_active,
          imageUrl,
          quantityOnHand: qty,
          averageUnitCost: avgCost,
          totalValue: totalVal,
          stockStatus: evaluateStockAvailability({
            quantityOnHand: qty,
            minStockLevel: Number(product.min_stock_level ?? 0),
          }).status,
          hasOpeningStock: hasActiveOpeningStock,
        }}
        barcodes={(barcodesRes.data ?? []).map((b) => ({
          id: b.id,
          barcode: b.barcode,
          symbology: (b.symbology ?? 'UNKNOWN') as StoredBarcodeSymbology,
          canonicalKey: b.canonical_key,
          isPrimary: b.is_primary,
        }))}
        conversions={(conversionsRes.data ?? []).map((c) => {
          const u = unitById.get(c.from_unit_id);
          return {
            id: c.id,
            fromUnitId: c.from_unit_id,
            fromUnitName: u?.name ?? '',
            fromUnitSymbol: u?.symbol ?? '',
            conversionFactor: Number(c.conversion_factor),
          };
        })}
        compatibleUnits={compatibleUnits}
        batches={(batchBalancesRes.data ?? []).map((b) => {
          const batchInfo = Array.isArray(b.stock_batches) ? b.stock_batches[0] : b.stock_batches;
          return {
            batchId: b.batch_id,
            batchNumber: batchInfo?.batch_number ?? '',
            expiryDate: batchInfo?.expiry_date ?? null,
            quantityOnHand: Number(b.quantity_on_hand),
          };
        })}
        recentMovements={(movementsRes.data ?? []).map((m) => {
          const tx = Array.isArray(m.inventory_transactions)
            ? m.inventory_transactions[0]
            : m.inventory_transactions;
          const batch = Array.isArray(m.stock_batches) ? m.stock_batches[0] : m.stock_batches;
          return {
            id: m.id,
            transactionId: m.transaction_id,
            transactionNumber: tx?.transaction_number ?? '',
            transactionType: tx?.transaction_type ?? 'stock_in',
            quantityDelta: Number(m.quantity_delta),
            unitCostSnapshot: Number(m.unit_cost_snapshot),
            valueDelta: Number(m.value_delta),
            batchNumber: batch?.batch_number ?? null,
            createdAt: m.created_at,
          };
        })}
        currencyCode={context.settings.currencyCode}
        timezone={context.settings.timezone}
        highlightedBatchId={highlightedBatchId}
        barcodeScannerEnabled={context.enabledFeatures.barcode_scanner}
      />
    </div>
  );
}
