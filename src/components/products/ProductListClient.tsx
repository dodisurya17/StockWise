'use client';

import * as React from 'react';
import { Package, Plus } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { EmptyState } from '@/components/shared/EmptyState';
import { PaginationBar } from '@/components/shared/PaginationBar';
import { SearchInput } from '@/components/shared/SearchInput';
import { StatusBadge } from '@/components/shared/StatusBadge';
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
  initialFilters,
}: ProductListClientProps) {
  const t = useTranslations();
  const locale = useLocale() as AppLocale;
  const router = useRouter();

  const [q, setQ] = React.useState(initialFilters.q);
  const [category, setCategory] = React.useState(initialFilters.category);
  const [status, setStatus] = React.useState(initialFilters.status);
  const [stock, setStock] = React.useState(initialFilters.stock);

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
    const timer = setTimeout(() => {
      if (q !== initialFilters.q) {
        pushFilters({ q, page: 1 });
      }
    }, 300);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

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
        <SearchInput
          value={q}
          onChange={setQ}
          placeholder={t('products.searchPlaceholder')}
          ariaLabel={t('products.searchPlaceholder')}
          clearLabel={t('common.clearSearch')}
          className="lg:col-span-2"
        />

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
