import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpFromLine,
  ClipboardCheck,
  Clock,
  Layers,
  Package,
  Plus,
  SlidersHorizontal,
  Wallet,
  XCircle,
} from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { StockMovementChart } from '@/components/dashboard/StockMovementChart';
import { PageHeader } from '@/components/layout/PageHeader';
import { EmptyState } from '@/components/shared/EmptyState';
import { StatCard } from '@/components/shared/StatCard';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { AppLocale } from '@/lib/constants/app';
import { formatCurrency, formatDate, formatDateTime, formatNumber } from '@/lib/i18n/format';
import { Link } from '@/lib/i18n/navigation';
import { requirePageAppContext } from '@/lib/queries/app-context';
import { loadCanonicalInventoryMetrics } from '@/lib/queries/inventory-metrics';

export const dynamic = 'force-dynamic';

export default async function DashboardPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const appLocale = locale as AppLocale;
  const [context, t] = await Promise.all([
    requirePageAppContext(locale),
    getTranslations({ locale }),
  ]);

  const metrics = await loadCanonicalInventoryMetrics(context);
  const currency = context.settings.currencyCode;
  const timeZone = context.settings.timezone;
  const urgentExpiryBatches = context.enabledFeatures.expiry_tracking
    ? metrics.expiryBatches.filter((b) => b.bucket !== 'safe').slice(0, 6)
    : [];

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('pages.dashboard.title')}
        description={t('pages.dashboard.description')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" asChild>
              <Link href="/stock-in">
                <ArrowDownToLine className="h-4 w-4" aria-hidden="true" />
                <span>{t('nav.stockIn')}</span>
              </Link>
            </Button>
            <Button size="sm" variant="outline" asChild>
              <Link href="/stock-out">
                <ArrowUpFromLine className="h-4 w-4" aria-hidden="true" />
                <span>{t('nav.stockOut')}</span>
              </Link>
            </Button>
          </div>
        }
      />

      {metrics.activeProductCount === 0 ? (
        <EmptyState
          icon={<Package className="h-6 w-6" aria-hidden="true" />}
          title={t('dashboard.firstTimeCtaTitle')}
          description={t('dashboard.firstTimeCtaDescription')}
          action={
            <Button asChild>
              <Link href="/products/new">
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>{t('products.addProduct')}</span>
              </Link>
            </Button>
          }
        />
      ) : null}

      {/* KPI Row — never sums heterogeneous units into a single misleading quantity */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
        <StatCard
          label={t('dashboard.activeProducts')}
          value={formatNumber(metrics.activeProductCount, appLocale)}
          helper={t('dashboard.stockOverviewHelper', {
            inStock: metrics.inStockCount,
            lowStock: metrics.lowStockCount,
            outOfStock: metrics.outOfStockCount,
          })}
          icon={<Package className="h-5 w-5" />}
          tone="info"
        />

        <StatCard
          label={t('dashboard.inventoryValuation')}
          value={formatCurrency(metrics.totalInventoryValue, { locale: appLocale, currency })}
          helper={t('dashboard.valuationHelper')}
          icon={<Wallet className="h-5 w-5" />}
          tone="success"
        />

        <StatCard
          label={t('dashboard.lowStock')}
          value={formatNumber(metrics.lowStockCount, appLocale)}
          icon={<AlertTriangle className="h-5 w-5" />}
          tone="warning"
        />

        <StatCard
          label={t('dashboard.outOfStock')}
          value={formatNumber(metrics.outOfStockCount, appLocale)}
          icon={<XCircle className="h-5 w-5" />}
          tone="danger"
        />

        <StatCard
          label={t('dashboard.stockStatusOverview')}
          value={`${metrics.inStockCount} / ${metrics.activeProductCount}`}
          helper={t('dashboard.stockOverviewHelper', {
            inStock: metrics.inStockCount,
            lowStock: metrics.lowStockCount,
            outOfStock: metrics.outOfStockCount,
          })}
          icon={<Layers className="h-5 w-5" />}
        />

        {context.enabledFeatures.expiry_tracking ? (
          <StatCard
            label={t('dashboard.expiryAlerts')}
            value={formatNumber(
              metrics.expiredBatchCount + metrics.expiringSoonBatchCount,
              appLocale,
            )}
            helper={t('dashboard.expiryAlertsHelper', {
              expired: metrics.expiredBatchCount,
              soon: metrics.expiringSoonBatchCount,
              days: metrics.maxExpiryWarningDays,
            })}
            icon={<Clock className="h-5 w-5" />}
            tone={metrics.expiredBatchCount > 0 ? 'danger' : 'warning'}
          />
        ) : null}
      </div>

      {/* Quick Actions */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-sm">{t('dashboard.quickActions')}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" asChild>
            <Link href="/products/new">
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>{t('products.addProduct')}</span>
            </Link>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link href="/stock-in">
              <ArrowDownToLine className="h-4 w-4" aria-hidden="true" />
              <span>{t('nav.stockIn')}</span>
            </Link>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link href="/stock-out">
              <ArrowUpFromLine className="h-4 w-4" aria-hidden="true" />
              <span>{t('nav.stockOut')}</span>
            </Link>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link href="/adjustments">
              <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
              <span>{t('nav.adjustments')}</span>
            </Link>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link href="/stock-opname/new">
              <ClipboardCheck className="h-4 w-4" aria-hidden="true" />
              <span>{t('stockOpname.createSession')}</span>
            </Link>
          </Button>
          {context.enabledFeatures.expiry_tracking ? (
            <Button variant="outline" size="sm" asChild>
              <Link href="/expiry">
                <Clock className="h-4 w-4" aria-hidden="true" />
                <span>{t('nav.expiryAlerts')}</span>
              </Link>
            </Button>
          ) : null}
        </CardContent>
      </Card>

      {/* Actionable Expiry Summary Widget (only when expiry_tracking is enabled) */}
      {context.enabledFeatures.expiry_tracking ? (
        <Card data-testid="dashboard-expiry-widget">
          <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <CardTitle className="text-base">{t('dashboard.expiryWidgetTitle')}</CardTitle>
              <p className="text-muted-foreground text-xs">{t('dashboard.expiryWidgetSubtitle')}</p>
              <div className="flex flex-wrap gap-1.5 text-xs">
                <Badge variant={metrics.expiredBatchCount > 0 ? 'destructive' : 'secondary'}>
                  {t('expiry.summary.expired')}: {metrics.expiredBatchCount}
                </Badge>
                <Badge variant={metrics.due1dBatchCount > 0 ? 'warning' : 'secondary'}>
                  {t('expiry.summary.due1d')}: {metrics.due1dBatchCount}
                </Badge>
                <Badge variant={metrics.due7dBatchCount > 0 ? 'warning' : 'secondary'}>
                  {t('expiry.summary.due7d')}: {metrics.due7dBatchCount}
                </Badge>
                <Badge variant="secondary">
                  {t('expiry.summary.due14d')}: {metrics.due14dBatchCount}
                </Badge>
                <Badge variant="secondary">
                  {t('expiry.summary.due30d')}: {metrics.due30dBatchCount}
                </Badge>
              </div>
            </div>
            <Button variant="outline" size="sm" asChild className="shrink-0">
              <Link href="/expiry">{t('dashboard.expiryWidgetViewAll')}</Link>
            </Button>
          </CardHeader>
          <CardContent className="p-0">
            {urgentExpiryBatches.length === 0 ? (
              <p className="text-muted-foreground p-5 text-sm">
                {t('dashboard.expiryWidgetEmpty')}
              </p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('transactions.product')}</TableHead>
                    <TableHead>{t('transactions.batchNumber')}</TableHead>
                    <TableHead>{t('transactions.expiryDate')}</TableHead>
                    <TableHead className="text-right">{t('expiry.batchQuantity')}</TableHead>
                    <TableHead>{t('common.status')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {urgentExpiryBatches.map((batch) => (
                    <TableRow key={batch.batchId}>
                      <TableCell>
                        <Link
                          href={`/products/${batch.productId}`}
                          className="text-foreground font-medium hover:underline"
                        >
                          {batch.productName}
                        </Link>
                        <p className="text-muted-foreground font-mono text-xs">
                          {batch.productSku}
                        </p>
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        <Link
                          href={`/products/${batch.productId}?batch=${batch.batchId}#batches`}
                          className="text-primary hover:underline"
                        >
                          {batch.batchNumber}
                        </Link>
                      </TableCell>
                      <TableCell className="text-xs whitespace-nowrap">
                        {formatDate(batch.expiryDate, { locale: appLocale, timeZone })}
                      </TableCell>
                      <TableCell className="text-right font-medium whitespace-nowrap tabular-nums">
                        {formatNumber(batch.quantityOnHand, appLocale, {
                          maximumFractionDigits: 4,
                        })}{' '}
                        {batch.unitSymbol}
                      </TableCell>
                      <TableCell>
                        <StatusBadge
                          tone={
                            batch.daysUntilExpiry <= 0
                              ? 'danger'
                              : batch.daysUntilExpiry <= 7
                                ? 'warning'
                                : 'info'
                          }
                          label={
                            batch.daysUntilExpiry < 0
                              ? t('expiry.statusExpiredDaysAgo', {
                                  days: Math.abs(batch.daysUntilExpiry),
                                })
                              : batch.daysUntilExpiry === 0
                                ? t('expiry.statusToday')
                                : batch.daysUntilExpiry === 1
                                  ? t('expiry.statusTomorrow')
                                  : t('expiry.statusDaysRemaining', {
                                      days: batch.daysUntilExpiry,
                                    })
                          }
                        />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      ) : null}

      {/* Lazy-loaded Recharts Stock Movement Chart */}
      <StockMovementChart data={metrics.dailyMovements} />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Low & Out of Stock */}
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <CardTitle className="text-base">{t('dashboard.lowStockWidgetTitle')}</CardTitle>
            <Button variant="ghost" size="sm" asChild>
              <Link href="/reports?report=low_stock">{t('nav.reports')}</Link>
            </Button>
          </CardHeader>
          <CardContent className="p-0">
            {metrics.lowAndOutProducts.length === 0 ? (
              <p className="text-muted-foreground p-5 text-sm">
                {t('dashboard.lowStockWidgetEmpty')}
              </p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('products.name')}</TableHead>
                    <TableHead className="text-right">{t('products.currentStock')}</TableHead>
                    <TableHead>{t('common.status')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {metrics.lowAndOutProducts.map((p) => (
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
                      <TableCell className="text-right font-medium tabular-nums">
                        {formatNumber(p.quantityOnHand, appLocale, { maximumFractionDigits: 4 })}{' '}
                        {p.baseUnitSymbol}
                      </TableCell>
                      <TableCell>
                        <StatusBadge
                          tone={p.stockStatus === 'out_of_stock' ? 'danger' : 'warning'}
                          label={
                            p.stockStatus === 'out_of_stock'
                              ? t('status.outOfStock')
                              : t('status.lowStock')
                          }
                        />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>

        {/* Recent Transactions */}
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <CardTitle className="text-base">{t('dashboard.recentTransactionsTitle')}</CardTitle>
            <Button variant="ghost" size="sm" asChild>
              <Link href="/stock-history">{t('nav.stockHistory')}</Link>
            </Button>
          </CardHeader>
          <CardContent className="p-0">
            {metrics.recentTransactions.length === 0 ? (
              <p className="text-muted-foreground p-5 text-sm">
                {t('dashboard.recentTransactionsEmpty')}
              </p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('history.transactionNumber')}</TableHead>
                    <TableHead>{t('history.transactionType')}</TableHead>
                    <TableHead>{t('history.postedAt')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {metrics.recentTransactions.map((tx) => (
                    <TableRow key={tx.id}>
                      <TableCell className="font-mono text-xs font-medium">
                        <Link
                          href={`/stock-history/${tx.id}`}
                          className="text-primary hover:underline"
                        >
                          {tx.transactionNumber}
                        </Link>
                      </TableCell>
                      <TableCell>
                        <Badge variant={tx.transactionType === 'reversal' ? 'warning' : 'info'}>
                          {t(`transactions.types.${tx.transactionType}`)}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-muted-foreground text-xs">
                        {formatDateTime(tx.postedAt, { locale: appLocale, timeZone })}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Top Moving Products */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('dashboard.topMovingTitle')}</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {metrics.topMovingProducts.length === 0 ? (
            <p className="text-muted-foreground p-5 text-sm">{t('dashboard.topMovingEmpty')}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('products.name')}</TableHead>
                  <TableHead className="text-right">{t('transactions.quantity')}</TableHead>
                  <TableHead className="text-right">{t('history.movementsTab')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {metrics.topMovingProducts.map((item) => (
                  <TableRow key={item.productId}>
                    <TableCell>
                      <Link
                        href={`/products/${item.productId}`}
                        className="text-foreground font-medium hover:underline"
                      >
                        {item.productName}
                      </Link>
                      <p className="text-muted-foreground font-mono text-xs">{item.productSku}</p>
                    </TableCell>
                    <TableCell className="text-right font-medium tabular-nums">
                      {formatNumber(item.outgoingQuantity, appLocale, { maximumFractionDigits: 4 })}{' '}
                      {item.unitSymbol}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{item.movementCount}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
