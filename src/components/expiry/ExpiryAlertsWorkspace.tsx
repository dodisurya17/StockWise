'use client';

import * as React from 'react';
import {
  AlertTriangle,
  ArrowUpFromLine,
  CalendarClock,
  CheckCircle2,
  Clock,
  ExternalLink,
  Loader2,
  Lock,
  Trash2,
} from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { EmptyState } from '@/components/shared/EmptyState';
import { FormField } from '@/components/shared/FormField';
import { PaginationBar } from '@/components/shared/PaginationBar';
import { SearchInput } from '@/components/shared/SearchInput';
import { StatCard } from '@/components/shared/StatCard';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import {
  type PostedTransactionRpcResult,
  createAndPostInventoryTransactionAction,
} from '@/lib/actions/inventory-transactions';
import type { AppLocale } from '@/lib/constants/app';
import type { SystemOperationStatus } from '@/lib/constants/features';
import { formatCurrency, formatDate, formatNumber } from '@/lib/i18n/format';
import { Link, useRouter } from '@/lib/i18n/navigation';
import { type ExpiryCategoryFilter, matchesExpiryCategory } from '@/lib/inventory/calculations';
import type { ExpiryBatchSnapshot } from '@/lib/queries/inventory-metrics';

const PAGE_SIZE = 20;

const CATEGORY_TABS: readonly ExpiryCategoryFilter[] = [
  'all',
  'expired',
  'due_1d',
  'due_7d',
  'due_14d',
  'due_30d',
  'safe',
];

export interface ExpiryAlertsWorkspaceProps {
  batches: ExpiryBatchSnapshot[];
  businessDate: string;
  timezone: string;
  currencyCode: string;
  maintenance: SystemOperationStatus;
  initialCategory?: ExpiryCategoryFilter;
}

export function ExpiryAlertsWorkspace({
  batches,
  businessDate,
  timezone,
  currencyCode,
  maintenance,
  initialCategory = 'all',
}: ExpiryAlertsWorkspaceProps) {
  const t = useTranslations();
  const locale = useLocale() as AppLocale;
  const router = useRouter();

  const [category, setCategory] = React.useState<ExpiryCategoryFilter>(initialCategory);
  const [search, setSearch] = React.useState('');
  const [page, setPage] = React.useState(1);

  // Guided expired disposal dialog state
  const [disposalTarget, setDisposalTarget] = React.useState<ExpiryBatchSnapshot | null>(null);
  const [disposalQty, setDisposalQty] = React.useState('');
  const [disposalNotes, setDisposalNotes] = React.useState('');
  const [disposalKey, setDisposalKey] = React.useState('');
  const [disposalPending, setDisposalPending] = React.useState(false);
  const [disposalError, setDisposalError] = React.useState<string | null>(null);
  const [postedDisposal, setPostedDisposal] = React.useState<PostedTransactionRpcResult | null>(
    null,
  );

  const maintenanceLocked = maintenance.state !== 'idle';

  const counts = React.useMemo(() => {
    const expired = batches.filter((b) => matchesExpiryCategory(b.daysUntilExpiry, 'expired'));
    return {
      all: batches.length,
      expired: expired.length,
      expiredValue: expired.reduce((sum, b) => sum + b.estimatedValue, 0),
      due_1d: batches.filter((b) => matchesExpiryCategory(b.daysUntilExpiry, 'due_1d')).length,
      due_7d: batches.filter((b) => matchesExpiryCategory(b.daysUntilExpiry, 'due_7d')).length,
      due_14d: batches.filter((b) => matchesExpiryCategory(b.daysUntilExpiry, 'due_14d')).length,
      due_30d: batches.filter((b) => matchesExpiryCategory(b.daysUntilExpiry, 'due_30d')).length,
      safe: batches.filter((b) => matchesExpiryCategory(b.daysUntilExpiry, 'safe')).length,
    };
  }, [batches]);

  const filteredBatches = React.useMemo(() => {
    const q = search.trim().toLowerCase();
    return batches.filter((batch) => {
      if (!matchesExpiryCategory(batch.daysUntilExpiry, category)) {
        return false;
      }
      if (!q) {
        return true;
      }
      return (
        batch.productName.toLowerCase().includes(q) ||
        batch.productSku.toLowerCase().includes(q) ||
        batch.batchNumber.toLowerCase().includes(q)
      );
    });
  }, [batches, category, search]);

  const totalPages = Math.max(1, Math.ceil(filteredBatches.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = React.useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredBatches.slice(start, start + PAGE_SIZE);
  }, [filteredBatches, safePage]);

  function openDisposalDialog(batch: ExpiryBatchSnapshot) {
    setDisposalTarget(batch);
    setDisposalQty(batch.quantityOnHandText);
    setDisposalNotes('');
    setDisposalError(null);
    setDisposalKey(crypto.randomUUID());
  }

  function closeDisposalDialog(open: boolean) {
    if (!open && !disposalPending) {
      setDisposalTarget(null);
      setDisposalError(null);
    }
  }

  async function handleConfirmDisposal(event: React.FormEvent) {
    event.preventDefault();
    if (!disposalTarget || disposalPending || maintenanceLocked) {
      return;
    }

    const trimmedQty = disposalQty.trim();
    const numericQty = Number(trimmedQty);
    if (!trimmedQty || Number.isNaN(numericQty) || numericQty <= 0) {
      setDisposalError(t('expiry.disposalInvalidQty'));
      return;
    }
    if (numericQty > disposalTarget.quantityOnHand) {
      setDisposalError(t('expiry.disposalExceedsBatch'));
      return;
    }

    setDisposalPending(true);
    setDisposalError(null);

    try {
      const res = await createAndPostInventoryTransactionAction({
        transaction_type: 'stock_out',
        idempotency_key: disposalKey,
        reason_code: 'expired',
        ...(disposalNotes.trim() ? { notes: disposalNotes.trim() } : {}),
        items: [
          {
            product_id: disposalTarget.productId,
            entered_quantity: trimmedQty,
            entered_unit_id: disposalTarget.baseUnitId,
            batch_id: disposalTarget.batchId,
          },
        ],
      });

      if (!res.ok) {
        const message = t(res.messageKey);
        setDisposalError(message);
        toast.error(message);
        return;
      }

      setPostedDisposal(res.data);
      setDisposalTarget(null);
      toast.success(
        t('expiry.disposalSuccess', {
          number: res.data.transaction_number,
        }),
      );
      router.refresh();
    } catch {
      const fallback = t('errors.internal');
      setDisposalError(fallback);
      toast.error(fallback);
    } finally {
      setDisposalPending(false);
    }
  }

  function renderStatusBadge(batch: ExpiryBatchSnapshot) {
    if (batch.daysUntilExpiry < 0) {
      return (
        <StatusBadge
          tone="danger"
          label={t('expiry.statusExpiredDaysAgo', { days: Math.abs(batch.daysUntilExpiry) })}
        />
      );
    }
    if (batch.daysUntilExpiry === 0) {
      return <StatusBadge tone="danger" label={t('expiry.statusToday')} />;
    }
    if (batch.daysUntilExpiry === 1) {
      return <StatusBadge tone="warning" label={t('expiry.statusTomorrow')} />;
    }
    if (batch.daysUntilExpiry <= 30) {
      return (
        <StatusBadge
          tone={batch.daysUntilExpiry <= 7 ? 'warning' : 'info'}
          label={t('expiry.statusDaysRemaining', { days: batch.daysUntilExpiry })}
        />
      );
    }
    return (
      <StatusBadge
        tone="success"
        label={t('expiry.statusDaysRemaining', { days: batch.daysUntilExpiry })}
      />
    );
  }

  function buildStockOutDisposalHref(batch: ExpiryBatchSnapshot) {
    const params = new URLSearchParams({
      productId: batch.productId,
      batchId: batch.batchId,
      reason: 'expired',
      qty: batch.quantityOnHandText,
    });
    return `/stock-out?${params.toString()}`;
  }

  return (
    <div className="space-y-6">
      <p className="text-muted-foreground text-xs" data-testid="expiry-business-date">
        {t('expiry.businessDateCaption', {
          date: formatDate(businessDate, { locale, timeZone: timezone }),
          timezone,
        })}
      </p>

      {postedDisposal ? (
        <Alert variant="success" role="status" data-testid="expiry-disposal-success">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div className="flex flex-1 flex-wrap items-center justify-between gap-2">
            <AlertTitle>
              {t('expiry.disposalSuccess', { number: postedDisposal.transaction_number })}
            </AlertTitle>
            <Button variant="outline" size="sm" asChild>
              <Link href={`/stock-history/${postedDisposal.transaction_id}`}>
                {t('transactions.viewPostedTransaction')}
              </Link>
            </Button>
          </div>
        </Alert>
      ) : null}

      {/* Summary KPI Row */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <StatCard
          label={t('expiry.summary.expired')}
          value={formatNumber(counts.expired, locale)}
          helper={t('expiry.summary.expiredValueHelper', {
            value: formatCurrency(counts.expiredValue, { locale, currency: currencyCode }),
          })}
          icon={<AlertTriangle className="h-5 w-5" />}
          tone="danger"
        />
        <StatCard
          label={t('expiry.summary.due1d')}
          value={formatNumber(counts.due_1d, locale)}
          icon={<Clock className="h-5 w-5" />}
          tone="warning"
        />
        <StatCard
          label={t('expiry.summary.due7d')}
          value={formatNumber(counts.due_7d, locale)}
          icon={<CalendarClock className="h-5 w-5" />}
          tone="warning"
        />
        <StatCard
          label={t('expiry.summary.due14d')}
          value={formatNumber(counts.due_14d, locale)}
          icon={<CalendarClock className="h-5 w-5" />}
          tone="info"
        />
        <StatCard
          label={t('expiry.summary.due30d')}
          value={formatNumber(counts.due_30d, locale)}
          icon={<CalendarClock className="h-5 w-5" />}
          tone="default"
        />
      </div>

      {/* Category Filter Tabs + Search */}
      <div className="space-y-4">
        <Tabs
          value={category}
          onValueChange={(value) => {
            setCategory(value as ExpiryCategoryFilter);
            setPage(1);
          }}
        >
          <TabsList className="flex h-auto flex-wrap justify-start gap-1">
            {CATEGORY_TABS.map((key) => (
              <TabsTrigger key={key} value={key} data-testid={`expiry-tab-${key}`}>
                <span>{t(`expiry.tabs.${key}`)}</span>
                <span className="text-muted-foreground ml-1.5 text-xs tabular-nums">
                  ({counts[key]})
                </span>
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>

        <div className="max-w-md">
          <SearchInput
            value={search}
            onChange={(value) => {
              setSearch(value);
              setPage(1);
            }}
            placeholder={t('expiry.searchPlaceholder')}
            ariaLabel={t('expiry.searchPlaceholder')}
            clearLabel={t('common.clearSearch')}
          />
        </div>
      </div>

      {/* Empty States or Batch Listing */}
      {batches.length === 0 ? (
        <EmptyState
          icon={<CalendarClock className="h-6 w-6" aria-hidden="true" />}
          title={t('expiry.emptyTitle')}
          description={t('expiry.emptyDescription')}
          action={
            <Button asChild size="sm">
              <Link href="/stock-in">{t('nav.stockIn')}</Link>
            </Button>
          }
        />
      ) : filteredBatches.length === 0 ? (
        <EmptyState
          icon={<CalendarClock className="h-6 w-6" aria-hidden="true" />}
          title={t('expiry.emptyFilterTitle')}
          description={t('expiry.emptyFilterDescription')}
        />
      ) : (
        <>
          {/* Desktop Table */}
          <Card className="hidden md:block">
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('transactions.product')}</TableHead>
                    <TableHead>{t('transactions.batchNumber')}</TableHead>
                    <TableHead>{t('transactions.expiryDate')}</TableHead>
                    <TableHead className="text-right">{t('expiry.batchQuantity')}</TableHead>
                    <TableHead className="text-right">{t('expiry.estimatedValue')}</TableHead>
                    <TableHead>{t('common.status')}</TableHead>
                    <TableHead className="text-right">{t('common.actions')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {pageItems.map((batch) => (
                    <TableRow key={batch.batchId} data-testid={`expiry-row-${batch.batchNumber}`}>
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
                      <TableCell>
                        <Link
                          href={`/products/${batch.productId}?batch=${batch.batchId}#batches`}
                          className="text-primary font-mono text-xs font-medium hover:underline"
                        >
                          {batch.batchNumber}
                        </Link>
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        {formatDate(batch.expiryDate, { locale, timeZone: timezone })}
                      </TableCell>
                      <TableCell className="text-right font-medium whitespace-nowrap tabular-nums">
                        {formatNumber(batch.quantityOnHand, locale, { maximumFractionDigits: 4 })}{' '}
                        {batch.unitSymbol}
                      </TableCell>
                      <TableCell className="text-right whitespace-nowrap tabular-nums">
                        {formatCurrency(batch.estimatedValue, { locale, currency: currencyCode })}
                      </TableCell>
                      <TableCell>{renderStatusBadge(batch)}</TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          {batch.daysUntilExpiry < 0 ? (
                            <>
                              <Button
                                type="button"
                                variant="destructive"
                                size="sm"
                                disabled={maintenanceLocked}
                                onClick={() => openDisposalDialog(batch)}
                                data-testid={`dispose-batch-${batch.batchNumber}`}
                              >
                                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>{t('expiry.disposeExpired')}</span>
                              </Button>
                              <Button variant="outline" size="sm" asChild>
                                <Link href={buildStockOutDisposalHref(batch)}>
                                  <ArrowUpFromLine className="h-3.5 w-3.5" aria-hidden="true" />
                                  <span className="sr-only">{t('expiry.openInStockOut')}</span>
                                </Link>
                              </Button>
                            </>
                          ) : (
                            <Button variant="outline" size="sm" asChild>
                              <Link
                                href={`/products/${batch.productId}?batch=${batch.batchId}#batches`}
                              >
                                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>{t('expiry.viewBatch')}</span>
                              </Link>
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          {/* Mobile Responsive Cards (360px-safe, zero horizontal overflow) */}
          <div className="space-y-3 md:hidden">
            {pageItems.map((batch) => (
              <Card key={batch.batchId} data-testid={`expiry-card-${batch.batchNumber}`}>
                <CardContent className="space-y-3 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <Link
                        href={`/products/${batch.productId}`}
                        className="text-foreground block truncate text-sm font-semibold hover:underline"
                      >
                        {batch.productName}
                      </Link>
                      <p className="text-muted-foreground truncate font-mono text-xs">
                        {batch.productSku}
                      </p>
                    </div>
                    <div className="shrink-0">{renderStatusBadge(batch)}</div>
                  </div>

                  <dl className="grid grid-cols-2 gap-2 text-xs">
                    <div>
                      <dt className="text-muted-foreground">{t('transactions.batchNumber')}</dt>
                      <dd className="mt-0.5 font-mono font-medium">
                        <Link
                          href={`/products/${batch.productId}?batch=${batch.batchId}#batches`}
                          className="text-primary hover:underline"
                        >
                          {batch.batchNumber}
                        </Link>
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">{t('transactions.expiryDate')}</dt>
                      <dd className="text-foreground mt-0.5 font-medium">
                        {formatDate(batch.expiryDate, { locale, timeZone: timezone })}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">{t('expiry.batchQuantity')}</dt>
                      <dd className="text-foreground mt-0.5 font-semibold tabular-nums">
                        {formatNumber(batch.quantityOnHand, locale, { maximumFractionDigits: 4 })}{' '}
                        {batch.unitSymbol}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">{t('expiry.estimatedValue')}</dt>
                      <dd className="text-foreground mt-0.5 font-medium tabular-nums">
                        {formatCurrency(batch.estimatedValue, { locale, currency: currencyCode })}
                      </dd>
                    </div>
                  </dl>

                  <div className="flex flex-wrap gap-2 pt-1">
                    {batch.daysUntilExpiry < 0 ? (
                      <>
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          className="flex-1"
                          disabled={maintenanceLocked}
                          onClick={() => openDisposalDialog(batch)}
                          data-testid={`dispose-batch-mobile-${batch.batchNumber}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{t('expiry.disposeExpired')}</span>
                        </Button>
                        <Button variant="outline" size="sm" asChild>
                          <Link href={buildStockOutDisposalHref(batch)}>
                            {t('expiry.openInStockOut')}
                          </Link>
                        </Button>
                      </>
                    ) : (
                      <Button variant="outline" size="sm" className="w-full" asChild>
                        <Link href={`/products/${batch.productId}?batch=${batch.batchId}#batches`}>
                          {t('expiry.viewBatch')}
                        </Link>
                      </Button>
                    )}
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>

          <PaginationBar
            page={safePage}
            pageSize={PAGE_SIZE}
            total={filteredBatches.length}
            onPageChange={setPage}
            prevLabel={t('common.previous')}
            nextLabel={t('common.next')}
            summaryText={t('common.paginationSummary', {
              start: (safePage - 1) * PAGE_SIZE + 1,
              end: Math.min(safePage * PAGE_SIZE, filteredBatches.length),
              total: filteredBatches.length,
            })}
          />
        </>
      )}

      {/* Guided Expired Disposal Dialog */}
      <Dialog open={Boolean(disposalTarget)} onOpenChange={closeDisposalDialog}>
        <DialogContent closeLabel={t('common.close')}>
          <DialogHeader>
            <DialogTitle>{t('expiry.disposalDialogTitle')}</DialogTitle>
            <DialogDescription>{t('expiry.disposalDialogDescription')}</DialogDescription>
          </DialogHeader>

          {disposalTarget ? (
            <form onSubmit={handleConfirmDisposal} className="space-y-4" noValidate>
              <div className="border-border bg-secondary/40 rounded-md border p-3 text-xs">
                <p className="text-foreground font-semibold">
                  {disposalTarget.productName}{' '}
                  <span className="text-muted-foreground font-mono">
                    ({disposalTarget.productSku})
                  </span>
                </p>
                <p className="text-muted-foreground mt-1 font-mono">
                  {t('transactions.batchNumber')}: {disposalTarget.batchNumber} ·{' '}
                  {t('transactions.expiryDate')}:{' '}
                  {formatDate(disposalTarget.expiryDate, { locale, timeZone: timezone })}
                </p>
              </div>

              {maintenanceLocked ? (
                <Alert variant="warning" role="status">
                  <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <AlertDescription>{t('expiry.disposalMaintenanceLocked')}</AlertDescription>
                </Alert>
              ) : null}

              {disposalError ? (
                <Alert variant="destructive" role="alert" data-testid="expiry-disposal-error">
                  <AlertDescription>{disposalError}</AlertDescription>
                </Alert>
              ) : null}

              <FormField
                id="expiry-disposal-qty"
                label={t('expiry.disposalQuantityLabel', { unit: disposalTarget.unitSymbol })}
                description={t('expiry.disposalQuantityHelper', {
                  available: formatNumber(disposalTarget.quantityOnHand, locale, {
                    maximumFractionDigits: 4,
                  }),
                  unit: disposalTarget.unitSymbol,
                })}
                required
              >
                <Input
                  id="expiry-disposal-qty"
                  type="number"
                  min="0.0001"
                  max={disposalTarget.quantityOnHandText}
                  step="0.0001"
                  value={disposalQty}
                  onChange={(e) => {
                    setDisposalQty(e.target.value);
                    setDisposalKey(crypto.randomUUID());
                  }}
                  required
                  disabled={disposalPending || maintenanceLocked}
                />
              </FormField>

              <FormField id="expiry-disposal-notes" label={t('expiry.disposalNotesLabel')}>
                <Textarea
                  id="expiry-disposal-notes"
                  value={disposalNotes}
                  onChange={(e) => {
                    setDisposalNotes(e.target.value);
                    setDisposalKey(crypto.randomUUID());
                  }}
                  placeholder={t('expiry.disposalNotesPlaceholder')}
                  disabled={disposalPending || maintenanceLocked}
                />
              </FormField>

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => closeDisposalDialog(false)}
                  disabled={disposalPending}
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  type="submit"
                  variant="destructive"
                  disabled={disposalPending || maintenanceLocked}
                  data-testid="confirm-expired-disposal"
                >
                  {disposalPending ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : null}
                  <span>
                    {disposalPending ? t('expiry.disposalSubmitting') : t('expiry.disposalSubmit')}
                  </span>
                </Button>
              </DialogFooter>
            </form>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
