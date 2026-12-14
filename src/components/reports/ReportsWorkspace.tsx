'use client';

import * as React from 'react';
import { BarChart3, Lock, Printer } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { DateRangePicker } from '@/components/shared/DateRangePicker';
import { EmptyState } from '@/components/shared/EmptyState';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { AppLocale } from '@/lib/constants/app';
import { formatCurrency, formatDate, formatDateTime, formatNumber } from '@/lib/i18n/format';
import { Link, useRouter } from '@/lib/i18n/navigation';
import type { ExpiryBatchSnapshot, ProductStockSnapshot } from '@/lib/queries/inventory-metrics';

export type ReportTabKey =
  | 'current_stock'
  | 'low_stock'
  | 'out_of_stock'
  | 'stock_movement'
  | 'stock_in'
  | 'stock_out'
  | 'inventory_valuation'
  | 'expiry'
  | 'stock_opname';

export interface ReportMovementRow {
  id: string;
  transactionId: string;
  transactionNumber: string;
  transactionType: string;
  productName: string;
  productSku: string;
  unitSymbol: string;
  quantityDelta: number;
  unitCostSnapshot: number;
  valueDelta: number;
  createdAt: string;
}

export interface ReportOpnameRow {
  id: string;
  countNumber: string;
  status: string;
  itemCount: number;
  varianceItems: number;
  createdAt: string;
  completedAt: string | null;
}

export interface ReportsWorkspaceProps {
  activeReport: ReportTabKey;
  from: string;
  to: string;
  includeArchived: boolean;
  expiryTrackingEnabled: boolean;
  expiryReportBlocked?: boolean;
  currencyCode: string;
  timezone: string;
  products: ProductStockSnapshot[];
  expiryBatches: ExpiryBatchSnapshot[];
  movements: ReportMovementRow[];
  opnames: ReportOpnameRow[];
}

export function ReportsWorkspace({
  activeReport,
  from,
  to,
  includeArchived,
  expiryTrackingEnabled,
  expiryReportBlocked = false,
  currencyCode,
  timezone,
  products,
  expiryBatches,
  movements,
  opnames,
}: ReportsWorkspaceProps) {
  const t = useTranslations();
  const locale = useLocale() as AppLocale;
  const router = useRouter();

  const availableTabs: ReportTabKey[] = [
    'current_stock',
    'low_stock',
    'out_of_stock',
    'stock_movement',
    'stock_in',
    'stock_out',
    'inventory_valuation',
    ...(expiryTrackingEnabled ? (['expiry'] as const) : []),
    'stock_opname',
  ];

  function navigate(next: {
    report?: ReportTabKey;
    from?: string;
    to?: string;
    includeArchived?: boolean;
  }) {
    const params = new URLSearchParams();
    params.set('report', next.report ?? activeReport);
    const nextFrom = next.from ?? from;
    const nextTo = next.to ?? to;
    const nextArch = next.includeArchived ?? includeArchived;
    if (nextFrom) params.set('from', nextFrom);
    if (nextTo) params.set('to', nextTo);
    if (nextArch) params.set('includeArchived', '1');
    router.push(`/reports?${params.toString()}`);
  }

  const visibleStockProducts = React.useMemo(() => {
    if (activeReport === 'low_stock') {
      return products.filter((p) => p.isActive && p.stockStatus === 'low_stock');
    }
    if (activeReport === 'out_of_stock') {
      return products.filter((p) => p.isActive && p.stockStatus === 'out_of_stock');
    }
    if (activeReport === 'inventory_valuation') {
      return products.filter((p) => p.isActive || p.quantityOnHand > 0);
    }
    return products.filter((p) => p.isActive || (includeArchived && p.quantityOnHand > 0));
  }, [activeReport, includeArchived, products]);

  const filteredMovements = React.useMemo(() => {
    if (activeReport === 'stock_in') {
      return movements.filter(
        (m) => m.transactionType === 'stock_in' || m.transactionType === 'opening_stock',
      );
    }
    if (activeReport === 'stock_out') {
      return movements.filter((m) => m.transactionType === 'stock_out');
    }
    return movements;
  }, [activeReport, movements]);

  const grandValuation = React.useMemo(
    () => visibleStockProducts.reduce((sum, p) => sum + p.totalValue, 0),
    [visibleStockProducts],
  );

  const movementTotalValue = React.useMemo(
    () => filteredMovements.reduce((sum, m) => sum + Math.abs(m.valueDelta), 0),
    [filteredMovements],
  );

  const isDateReport =
    activeReport === 'stock_movement' ||
    activeReport === 'stock_in' ||
    activeReport === 'stock_out';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
        <p className="text-muted-foreground text-xs">{t('reports.exportDeferredNote')}</p>
        <Button type="button" variant="outline" size="sm" onClick={() => window.print()}>
          <Printer className="h-4 w-4" aria-hidden="true" />
          <span>{t('common.print')}</span>
        </Button>
      </div>

      <Tabs value={activeReport} onValueChange={(val) => navigate({ report: val as ReportTabKey })}>
        <TabsList className="print:hidden">
          {availableTabs.map((key) => (
            <TabsTrigger key={key} value={key}>
              {t(`reports.tabs.${key}`)}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {isDateReport ? (
        <div className="max-w-md print:hidden">
          <DateRangePicker
            idPrefix="report"
            from={from}
            to={to}
            onFromChange={(val) => navigate({ from: val })}
            onToChange={(val) => navigate({ to: val })}
            fromLabel={t('common.fromDate')}
            toLabel={t('common.toDate')}
          />
        </div>
      ) : null}

      {activeReport === 'current_stock' ? (
        <div className="flex items-center gap-2 print:hidden">
          <Checkbox
            id="rep-include-archived"
            checked={includeArchived}
            onChange={(e) => navigate({ includeArchived: e.target.checked })}
          />
          <Label htmlFor="rep-include-archived" className="text-xs font-normal">
            {t('reports.includeArchivedWithStock')}
          </Label>
        </div>
      ) : null}

      {activeReport === 'inventory_valuation' ? (
        <Alert variant="info">
          <AlertDescription>{t('reports.valuationDisclaimer')}</AlertDescription>
        </Alert>
      ) : null}

      {/* Stock & Valuation Reports */}
      {activeReport === 'current_stock' ||
      activeReport === 'low_stock' ||
      activeReport === 'out_of_stock' ||
      activeReport === 'inventory_valuation' ? (
        visibleStockProducts.length === 0 ? (
          <EmptyState
            icon={<BarChart3 className="h-5 w-5" aria-hidden="true" />}
            title={t('states.emptyTitle')}
            description={t('states.emptyDescription')}
          />
        ) : (
          <Card>
            <CardContent className="p-0">
              {activeReport === 'inventory_valuation' ? (
                <div className="border-border bg-secondary/40 flex items-center justify-between border-b px-4 py-3">
                  <span className="text-muted-foreground text-xs font-semibold uppercase">
                    {t('reports.grandTotalValuation')}
                  </span>
                  <span className="text-foreground text-base font-bold tabular-nums">
                    {formatCurrency(grandValuation, { locale, currency: currencyCode })}
                  </span>
                </div>
              ) : null}
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('products.name')}</TableHead>
                    <TableHead>{t('products.category')}</TableHead>
                    <TableHead className="text-right">{t('products.currentStock')}</TableHead>
                    <TableHead className="text-right">{t('products.averageCost')}</TableHead>
                    <TableHead className="text-right">{t('products.totalValue')}</TableHead>
                    <TableHead>{t('common.status')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visibleStockProducts.map((p) => (
                    <TableRow key={p.id}>
                      <TableCell>
                        <Link
                          href={`/products/${p.id}`}
                          className="text-foreground font-medium hover:underline"
                        >
                          {p.name}
                        </Link>
                        <p className="text-muted-foreground font-mono text-xs">{p.sku}</p>
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {p.categoryName ?? '—'}
                      </TableCell>
                      <TableCell className="text-right font-medium tabular-nums">
                        {formatNumber(p.quantityOnHand, locale, { maximumFractionDigits: 4 })}{' '}
                        {p.baseUnitSymbol}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatCurrency(p.averageUnitCost, { locale, currency: currencyCode })}
                      </TableCell>
                      <TableCell className="text-right font-medium tabular-nums">
                        {formatCurrency(p.totalValue, { locale, currency: currencyCode })}
                      </TableCell>
                      <TableCell>
                        <StatusBadge
                          tone={
                            p.stockStatus === 'out_of_stock'
                              ? 'danger'
                              : p.stockStatus === 'low_stock'
                                ? 'warning'
                                : 'success'
                          }
                          label={
                            p.stockStatus === 'out_of_stock'
                              ? t('status.outOfStock')
                              : p.stockStatus === 'low_stock'
                                ? t('status.lowStock')
                                : t('status.inStock')
                          }
                        />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        )
      ) : null}

      {/* Movement / Stock In / Stock Out Reports */}
      {isDateReport ? (
        filteredMovements.length === 0 ? (
          <EmptyState
            icon={<BarChart3 className="h-5 w-5" aria-hidden="true" />}
            title={t('states.emptyTitle')}
            description={t('history.emptyMovements')}
          />
        ) : (
          <Card>
            <CardContent className="p-0">
              {activeReport === 'stock_in' || activeReport === 'stock_out' ? (
                <div className="border-border bg-secondary/40 flex items-center justify-between border-b px-4 py-3">
                  <span className="text-muted-foreground text-xs font-semibold uppercase">
                    {activeReport === 'stock_in'
                      ? t('reports.totalIncomingValue')
                      : t('reports.totalOutgoingValue')}
                  </span>
                  <span className="text-foreground text-base font-bold tabular-nums">
                    {formatCurrency(movementTotalValue, { locale, currency: currencyCode })}
                  </span>
                </div>
              ) : null}
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('history.postedAt')}</TableHead>
                    <TableHead>{t('history.transactionNumber')}</TableHead>
                    <TableHead>{t('transactions.product')}</TableHead>
                    <TableHead className="text-right">{t('history.quantityDelta')}</TableHead>
                    <TableHead className="text-right">{t('history.valueDelta')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredMovements.map((m) => (
                    <TableRow key={m.id}>
                      <TableCell className="text-muted-foreground text-xs">
                        {formatDateTime(m.createdAt, { locale, timeZone: timezone })}
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        <Link
                          href={`/stock-history/${m.transactionId}`}
                          className="text-primary hover:underline"
                        >
                          {m.transactionNumber}
                        </Link>
                      </TableCell>
                      <TableCell>
                        <p className="text-foreground font-medium">{m.productName}</p>
                        <p className="text-muted-foreground font-mono text-xs">{m.productSku}</p>
                      </TableCell>
                      <TableCell
                        className={`text-right font-medium tabular-nums ${
                          m.quantityDelta >= 0 ? 'text-emerald-700' : 'text-red-700'
                        }`}
                      >
                        {m.quantityDelta >= 0 ? '+' : ''}
                        {formatNumber(m.quantityDelta, locale, { maximumFractionDigits: 4 })}{' '}
                        {m.unitSymbol}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatCurrency(m.valueDelta, { locale, currency: currencyCode })}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        )
      ) : null}

      {/* Expiry Report */}
      {activeReport === 'expiry' ? (
        !expiryTrackingEnabled || expiryReportBlocked ? (
          <Card data-testid="expiry-report-feature-disabled">
            <CardContent className="space-y-4 p-6">
              <Alert variant="warning" role="status">
                <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <div>
                  <AlertTitle>{t('reports.expiryDisabledTitle')}</AlertTitle>
                  <AlertDescription>{t('reports.expiryDisabledDescription')}</AlertDescription>
                </div>
              </Alert>
              <div className="flex flex-wrap gap-2">
                <Button asChild size="sm">
                  <Link href="/settings?tab=modules">{t('reports.manageFeaturesCta')}</Link>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => navigate({ report: 'current_stock' })}
                >
                  {t('reports.backToCurrentStock')}
                </Button>
              </div>
            </CardContent>
          </Card>
        ) : expiryBatches.length === 0 ? (
          <EmptyState
            icon={<BarChart3 className="h-5 w-5" aria-hidden="true" />}
            title={t('states.emptyTitle')}
            description={t('products.noBatches')}
          />
        ) : (
          <Card>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('transactions.product')}</TableHead>
                    <TableHead>{t('transactions.batchNumber')}</TableHead>
                    <TableHead>{t('transactions.expiryDate')}</TableHead>
                    <TableHead className="text-right">{t('products.currentStock')}</TableHead>
                    <TableHead>{t('common.status')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {expiryBatches.map((b) => (
                    <TableRow key={b.batchId}>
                      <TableCell>
                        <Link
                          href={`/products/${b.productId}`}
                          className="text-foreground font-medium hover:underline"
                        >
                          {b.productName}
                        </Link>
                      </TableCell>
                      <TableCell className="font-mono text-xs">{b.batchNumber}</TableCell>
                      <TableCell>
                        {formatDate(b.expiryDate, { locale, timeZone: timezone })}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatNumber(b.quantityOnHand, locale, { maximumFractionDigits: 4 })}{' '}
                        {b.unitSymbol}
                      </TableCell>
                      <TableCell>
                        <StatusBadge
                          tone={
                            b.level === 'expired'
                              ? 'danger'
                              : b.level === 'expiring_soon'
                                ? 'warning'
                                : 'success'
                          }
                          label={
                            b.level === 'expired'
                              ? t('reports.expiredDaysAgo', { days: Math.abs(b.daysUntilExpiry) })
                              : t('reports.daysRemaining', { days: b.daysUntilExpiry })
                          }
                        />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        )
      ) : null}

      {/* Stock Opname Report */}
      {activeReport === 'stock_opname' ? (
        opnames.length === 0 ? (
          <EmptyState
            icon={<BarChart3 className="h-5 w-5" aria-hidden="true" />}
            title={t('stockOpname.emptyTitle')}
            description={t('stockOpname.emptyDescription')}
          />
        ) : (
          <Card>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('stockOpname.countNumber')}</TableHead>
                    <TableHead>{t('common.status')}</TableHead>
                    <TableHead className="text-right">{t('history.itemsCount')}</TableHead>
                    <TableHead className="text-right">{t('stockOpname.variance')}</TableHead>
                    <TableHead>{t('common.date')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {opnames.map((sc) => (
                    <TableRow key={sc.id}>
                      <TableCell className="font-mono text-xs font-medium">
                        <Link
                          href={`/stock-opname/${sc.id}`}
                          className="text-primary hover:underline"
                        >
                          {sc.countNumber}
                        </Link>
                      </TableCell>
                      <TableCell>
                        <StatusBadge
                          tone={
                            sc.status === 'posted'
                              ? 'success'
                              : sc.status === 'cancelled'
                                ? 'neutral'
                                : 'info'
                          }
                          label={t(`status.${sc.status}`)}
                        />
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{sc.itemCount}</TableCell>
                      <TableCell className="text-right tabular-nums">{sc.varianceItems}</TableCell>
                      <TableCell className="text-muted-foreground text-xs">
                        {formatDateTime(sc.createdAt, { locale, timeZone: timezone })}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        )
      ) : null}
    </div>
  );
}
