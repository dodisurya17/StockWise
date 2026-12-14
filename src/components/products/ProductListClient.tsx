'use client';

import * as React from 'react';
import { Package, Plus, ScanBarcode } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { BarcodeScannerDialog } from '@/components/barcode/BarcodeScannerDialog';
import { EmptyState } from '@/components/shared/EmptyState';
import { PaginationBar } from '@/components/shared/PaginationBar';
import { SearchInput } from '@/components/shared/SearchInput';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Select } from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  type BarcodeLookupResponse,
  type BarcodeScanMetadata,
  type BarcodeValidationResult,
  type SupportedBarcodeFormat,
  getAuthoritativeSymbology,
  getBarcodeReasonMessageKey,
} from '@/lib/barcode/barcode-utils';
import { useBarcodeLookup } from '@/lib/barcode/use-barcode-lookup';
import { useKeyboardWedge } from '@/lib/barcode/use-keyboard-wedge';
import type { AppLocale } from '@/lib/constants/app';
import { formatCurrency, formatNumber } from '@/lib/i18n/format';
import { Link, useRouter } from '@/lib/i18n/navigation';

export interface ProductListItem {
  id: string;
  sku: string;
  name: string;
  categoryName: string | null;
  baseUnitSymbol: string;
  quantityOnHand: number;
  averageUnitCost: number;
  minStockLevel: number;
  stockStatus: 'in_stock' | 'low_stock' | 'out_of_stock';
  isActive: boolean;
  tracksExpiry: boolean;
  imageUrl: string | null;
}

export interface ProductListClientProps {
  items: ProductListItem[];
  categories: { id: string; name: string }[];
  total: number;
  page: number;
  pageSize: number;
  currencyCode: string;
  barcodeScannerEnabled?: boolean;
  initialFilters: {
    q: string;
    category: string;
    status: string;
    stock: string;
  };
}

export function ProductListClient({
  items,
  categories,
  total,
  page,
  pageSize,
  currencyCode,
  barcodeScannerEnabled = false,
  initialFilters,
}: ProductListClientProps) {
  const t = useTranslations();
  const locale = useLocale() as AppLocale;
  const router = useRouter();

  const [q, setQ] = React.useState(initialFilters.q);
  const [category, setCategory] = React.useState(initialFilters.category);
  const [status, setStatus] = React.useState(initialFilters.status);
  const [stock, setStock] = React.useState(initialFilters.stock);
  const [scannerOpen, setScannerOpen] = React.useState(false);
  const skipNextDebounceRef = React.useRef(false);
  // The product a scan resolved to, fetched by id from the server. The list below is built from a
  // size-limited, pre-loaded catalog, so the resolved product may not be part of it.
  const [scannedProduct, setScannedProduct] = React.useState<ProductListItem | null>(null);
  const [scanFeedback, setScanFeedback] = React.useState<{
    tone: 'success' | 'warning' | 'error';
    message: string;
    unknownBarcode?: string;
    unknownSymbology?: SupportedBarcodeFormat;
    matchedProductId?: string;
  } | null>(null);

  function pushFilters(next: {
    q?: string;
    category?: string;
    status?: string;
    stock?: string;
    page?: number;
  }) {
    const params = new URLSearchParams();
    const nextQ = next.q ?? q;
    const nextCat = next.category ?? category;
    const nextStatus = next.status ?? status;
    const nextStock = next.stock ?? stock;
    const nextPage = next.page ?? 1;

    if (nextQ.trim()) params.set('q', nextQ.trim());
    if (nextCat) params.set('category', nextCat);
    if (nextStatus && nextStatus !== 'active') params.set('status', nextStatus);
    if (nextStock) params.set('stock', nextStock);
    if (nextPage > 1) params.set('page', String(nextPage));

    const qs = params.toString();
    router.push(qs ? `/products?${qs}` : '/products');
  }

  React.useEffect(() => {
    if (skipNextDebounceRef.current) {
      skipNextDebounceRef.current = false;
      return;
    }
    const timer = setTimeout(() => {
      if (q !== initialFilters.q) {
        pushFilters({ q, page: 1 });
      }
    }, 300);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  function handleBarcodeRejected(validation: BarcodeValidationResult) {
    setScanFeedback({
      tone: 'error',
      message: t(getBarcodeReasonMessageKey(validation.reason), {
        identifier: validation.aimIdentifier ?? '',
      }),
    });
  }

  function applyBarcodeLookup(lookup: BarcodeLookupResponse, metadata?: BarcodeScanMetadata) {
    setScannedProduct(
      lookup.status === 'matched' && lookup.details?.kind === 'products'
        ? lookup.details.product
        : null,
    );
    if (lookup.status === 'invalid') {
      setScanFeedback({
        tone: 'error',
        message: t(getBarcodeReasonMessageKey(lookup.reason), {
          identifier: lookup.aimIdentifier ?? '',
        }),
      });
      return;
    }
    if (lookup.status === 'ambiguous') {
      setScanFeedback({
        tone: 'warning',
        message: t('barcode.ambiguousScanPrompt', {
          barcode: lookup.normalized,
          count: lookup.matches.length,
        }),
      });
      return;
    }
    if (lookup.status === 'not_found') {
      const explicitSymbology = getAuthoritativeSymbology(metadata) ?? undefined;
      setScanFeedback({
        tone: 'warning',
        message: t('barcode.notFoundCreatePrompt', { barcode: lookup.normalized }),
        unknownBarcode: lookup.normalized,
        unknownSymbology: explicitSymbology,
      });
      return;
    }
    if (lookup.status === 'duplicate') {
      skipNextDebounceRef.current = true;
      setStatus('all');
      setQ(lookup.normalized);
      pushFilters({ q: lookup.normalized, status: 'all', page: 1 });
      setScanFeedback({
        tone: 'warning',
        message: t('barcode.duplicateMatches', {
          barcode: lookup.normalized,
          count: lookup.matches.length,
        }),
      });
      return;
    }

    skipNextDebounceRef.current = true;
    setStatus('all');
    setQ(lookup.match.barcode);
    pushFilters({ q: lookup.match.barcode, status: 'all', page: 1 });
    setScanFeedback({
      tone: 'success',
      message: t('barcode.matchedProduct', {
        name: lookup.match.name,
        sku: lookup.match.sku,
      }),
      matchedProductId: lookup.match.productId,
    });
  }

  const handleBarcodeScanned = useBarcodeLookup(
    { kind: 'products' },
    applyBarcodeLookup,
    (messageKey) => {
      setScannedProduct(null);
      setScanFeedback({ tone: 'error', message: t(messageKey) });
    },
  );

  // Shown only when the resolved product is not already in the rendered list.
  const scannedOutsideList =
    scannedProduct && !items.some((item) => item.id === scannedProduct.id) ? scannedProduct : null;

  useKeyboardWedge({
    enabled: barcodeScannerEnabled && !scannerOpen,
    onScan: handleBarcodeScanned,
    onRejected: handleBarcodeRejected,
  });

  const start = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const end = Math.min(page * pageSize, total);

  function renderStockBadge(item: ProductListItem) {
    if (item.stockStatus === 'out_of_stock') {
      return <StatusBadge tone="danger" label={t('status.outOfStock')} />;
    }
    if (item.stockStatus === 'low_stock') {
      return <StatusBadge tone="warning" label={t('status.lowStock')} />;
    }
    return <StatusBadge tone="success" label={t('status.inStock')} />;
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-5">
        <div className="flex items-center gap-2 lg:col-span-2">
          <SearchInput
            value={q}
            onChange={setQ}
            placeholder={t('products.searchPlaceholder')}
            ariaLabel={t('products.searchPlaceholder')}
            clearLabel={t('common.clearSearch')}
            className="flex-1"
          />
          {barcodeScannerEnabled ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setScannerOpen(true)}
              data-testid="products-scan-barcode"
              className="h-10 shrink-0"
            >
              <ScanBarcode className="h-4 w-4" aria-hidden="true" />
              <span className="hidden sm:inline">{t('barcode.scanButton')}</span>
              <span className="sr-only sm:hidden">{t('barcode.scanButton')}</span>
            </Button>
          ) : null}
        </div>

        <Select
          aria-label={t('products.category')}
          value={category}
          onChange={(e) => {
            setCategory(e.target.value);
            pushFilters({ category: e.target.value, page: 1 });
          }}
        >
          <option value="">
            {t('common.all')} {t('products.category')}
          </option>
          {categories.map((cat) => (
            <option key={cat.id} value={cat.id}>
              {cat.name}
            </option>
          ))}
        </Select>

        <Select
          aria-label={t('products.stockStatus')}
          value={stock}
          onChange={(e) => {
            setStock(e.target.value);
            pushFilters({ stock: e.target.value, page: 1 });
          }}
        >
          <option value="">
            {t('common.all')} {t('products.stockStatus')}
          </option>
          <option value="in_stock">{t('status.inStock')}</option>
          <option value="low_stock">{t('status.lowStock')}</option>
          <option value="out_of_stock">{t('status.outOfStock')}</option>
        </Select>

        <Select
          aria-label={t('common.status')}
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
            pushFilters({ status: e.target.value, page: 1 });
          }}
        >
          <option value="active">{t('common.active')}</option>
          <option value="archived">{t('common.archived')}</option>
          <option value="all">{t('common.all')}</option>
        </Select>
      </div>

      {scanFeedback ? (
        <Alert
          variant={
            scanFeedback.tone === 'error'
              ? 'destructive'
              : scanFeedback.tone === 'warning'
                ? 'warning'
                : 'success'
          }
          role={scanFeedback.tone === 'error' ? 'alert' : 'status'}
          data-testid="products-scan-feedback"
        >
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{scanFeedback.message}</span>
            {scanFeedback.unknownBarcode ? (
              <Button variant="outline" size="sm" asChild>
                <Link
                  href={
                    scanFeedback.unknownSymbology
                      ? `/products/new?barcode=${encodeURIComponent(scanFeedback.unknownBarcode)}&symbology=${encodeURIComponent(scanFeedback.unknownSymbology)}`
                      : `/products/new?barcode=${encodeURIComponent(scanFeedback.unknownBarcode)}`
                  }
                >
                  {t('barcode.createProductWithBarcode')}
                </Link>
              </Button>
            ) : scanFeedback.matchedProductId ? (
              <Button variant="outline" size="sm" asChild>
                <Link href={`/products/${scanFeedback.matchedProductId}`}>
                  {t('expiry.viewProduct')}
                </Link>
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {scannedOutsideList ? (
        <div
          className="border-border bg-card flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3 text-sm"
          data-testid="products-scan-result-card"
        >
          <div className="min-w-0 space-y-0.5">
            <p className="truncate font-medium">{scannedOutsideList.name}</p>
            <p className="text-muted-foreground text-xs">{scannedOutsideList.sku}</p>
            <p className="text-muted-foreground text-xs">
              {t('barcode.scannedProductOutsideList')}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {renderStockBadge(scannedOutsideList)}
            <Button variant="outline" size="sm" asChild>
              <Link href={`/products/${scannedOutsideList.id}`}>{t('expiry.viewProduct')}</Link>
            </Button>
          </div>
        </div>
      ) : null}

      {barcodeScannerEnabled ? (
        <BarcodeScannerDialog
          open={scannerOpen}
          onOpenChange={setScannerOpen}
          onScan={handleBarcodeScanned}
        />
      ) : null}

      {items.length === 0 ? (
        <EmptyState
          icon={<Package className="h-5 w-5" aria-hidden="true" />}
          title={t('products.emptyTitle')}
          description={t('products.emptyDescription')}
          action={
            <Button asChild>
              <Link href="/products/new">
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>{t('products.addProduct')}</span>
              </Link>
            </Button>
          }
        />
      ) : (
        <Card>
          <CardContent className="p-0">
            <div className="hidden md:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('products.name')}</TableHead>
                    <TableHead>{t('products.category')}</TableHead>
                    <TableHead className="text-right">{t('products.currentStock')}</TableHead>
                    <TableHead className="text-right">{t('products.averageCost')}</TableHead>
                    <TableHead>{t('products.stockStatus')}</TableHead>
                    <TableHead className="text-right">{t('common.actions')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.map((item) => (
                    <TableRow key={item.id}>
                      <TableCell>
                        <div className="flex items-center gap-3">
                          {item.imageUrl ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              src={item.imageUrl}
                              alt=""
                              className="border-border h-10 w-10 shrink-0 rounded-md border object-cover"
                            />
                          ) : (
                            <div className="bg-secondary text-muted-foreground flex h-10 w-10 shrink-0 items-center justify-center rounded-md">
                              <Package className="h-4 w-4" aria-hidden="true" />
                            </div>
                          )}
                          <div className="min-w-0">
                            <Link
                              href={`/products/${item.id}`}
                              className="text-foreground hover:text-primary block truncate font-medium hover:underline"
                            >
                              {item.name}
                            </Link>
                            <p className="text-muted-foreground font-mono text-xs">{item.sku}</p>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {item.categoryName ?? '—'}
                      </TableCell>
                      <TableCell className="text-right font-medium tabular-nums">
                        {formatNumber(item.quantityOnHand, locale, { maximumFractionDigits: 4 })}{' '}
                        {item.baseUnitSymbol}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatCurrency(item.averageUnitCost, { locale, currency: currencyCode })}
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {renderStockBadge(item)}
                          {!item.isActive ? (
                            <StatusBadge tone="neutral" label={t('common.archived')} />
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell className="text-right">
                        <Button variant="ghost" size="sm" asChild>
                          <Link href={`/products/${item.id}`}>{t('common.viewDetail')}</Link>
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            <div className="divide-border divide-y md:hidden">
              {items.map((item) => (
                <Link
                  key={item.id}
                  href={`/products/${item.id}`}
                  className="hover:bg-secondary/40 block space-y-2 p-4 transition-colors"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-foreground truncate font-medium">{item.name}</p>
                      <p className="text-muted-foreground font-mono text-xs">{item.sku}</p>
                    </div>
                    {renderStockBadge(item)}
                  </div>
                  <div className="text-muted-foreground flex items-center justify-between text-xs tabular-nums">
                    <span>
                      {t('products.currentStock')}:{' '}
                      <strong className="text-foreground">
                        {formatNumber(item.quantityOnHand, locale, { maximumFractionDigits: 4 })}{' '}
                        {item.baseUnitSymbol}
                      </strong>
                    </span>
                    <span>
                      {formatCurrency(item.averageUnitCost, { locale, currency: currencyCode })}
                    </span>
                  </div>
                </Link>
              ))}
            </div>

            <PaginationBar
              page={page}
              pageSize={pageSize}
              total={total}
              onPageChange={(nextPage) => pushFilters({ page: nextPage })}
              prevLabel={t('common.previous')}
              nextLabel={t('common.next')}
              summaryText={t('common.paginationSummary', { start, end, total })}
            />
          </CardContent>
        </Card>
      )}
    </div>
  );
}
