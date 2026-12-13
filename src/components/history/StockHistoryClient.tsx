'use client';

import * as React from 'react';
import { History } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { DateRangePicker } from '@/components/shared/DateRangePicker';
import { EmptyState } from '@/components/shared/EmptyState';
import { PaginationBar } from '@/components/shared/PaginationBar';
import { SearchInput } from '@/components/shared/SearchInput';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Badge } from '@/components/ui/badge';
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { AppLocale } from '@/lib/constants/app';
import { formatCurrency, formatDateTime, formatNumber } from '@/lib/i18n/format';
import { Link, useRouter } from '@/lib/i18n/navigation';
import { INVENTORY_TRANSACTION_TYPES } from '@/lib/inventory/contracts';

export interface HistoryTransactionRow {
  id: string;
  transactionNumber: string;
  transactionType: string;
  referenceNumber: string | null;
  reasonCode: string | null;
  supplierName: string | null;
  postedAt: string;
  itemCount: number;
  isReversed: boolean;
  reversalOfId: string | null;
}

export interface HistoryMovementRow {
  id: string;
  transactionId: string;
  transactionNumber: string;
  transactionType: string;
  productId: string;
  productName: string;
  productSku: string;
  unitSymbol: string;
  batchNumber: string | null;
  quantityDelta: number;
  unitCostSnapshot: number;
  valueDelta: number;
  createdAt: string;
}

export interface StockHistoryClientProps {
  activeTab: 'transactions' | 'movements';
  transactions: HistoryTransactionRow[];
  transactionsTotal: number;
  movements: HistoryMovementRow[];
  movementsTotal: number;
  page: number;
  pageSize: number;
  currencyCode: string;
  timezone: string;
  initialFilters: {
    q: string;
    type: string;
    from: string;
    to: string;
  };
}

export function StockHistoryClient({
  activeTab,
  transactions,
  transactionsTotal,
  movements,
  movementsTotal,
  page,
  pageSize,
  currencyCode,
  timezone,
  initialFilters,
}: StockHistoryClientProps) {
  const t = useTranslations();
  const locale = useLocale() as AppLocale;
  const router = useRouter();

  const [q, setQ] = React.useState(initialFilters.q);
  const [type, setType] = React.useState(initialFilters.type);
  const [from, setFrom] = React.useState(initialFilters.from);
  const [to, setTo] = React.useState(initialFilters.to);

  function navigate(next: {
    tab?: 'transactions' | 'movements';
    q?: string;
    type?: string;
    from?: string;
    to?: string;
    page?: number;
  }) {
    const params = new URLSearchParams();
    const nextTab = next.tab ?? activeTab;
    const nextQ = next.q ?? q;
    const nextType = next.type ?? type;
    const nextFrom = next.from ?? from;
    const nextTo = next.to ?? to;
    const nextPage = next.page ?? 1;

    if (nextTab === 'movements') params.set('tab', 'movements');
    if (nextQ.trim()) params.set('q', nextQ.trim());
    if (nextType) params.set('type', nextType);
    if (nextFrom) params.set('from', nextFrom);
    if (nextTo) params.set('to', nextTo);
    if (nextPage > 1) params.set('page', String(nextPage));

    const qs = params.toString();
    router.push(qs ? `/stock-history?${qs}` : '/stock-history');
  }

  React.useEffect(() => {
    const timer = setTimeout(() => {
      if (q !== initialFilters.q) {
        navigate({ q, page: 1 });
      }
    }, 300);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const txStart = transactionsTotal === 0 ? 0 : (page - 1) * pageSize + 1;
  const txEnd = Math.min(page * pageSize, transactionsTotal);
  const mvStart = movementsTotal === 0 ? 0 : (page - 1) * pageSize + 1;
  const mvEnd = Math.min(page * pageSize, movementsTotal);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
        <div className="lg:col-span-4">
          <SearchInput
            value={q}
            onChange={setQ}
            placeholder={t('history.searchPlaceholder')}
            ariaLabel={t('history.searchPlaceholder')}
            clearLabel={t('common.clearSearch')}
          />
        </div>
        <div className="lg:col-span-3">
          <Select
            aria-label={t('history.transactionType')}
            value={type}
            onChange={(e) => {
              setType(e.target.value);
              navigate({ type: e.target.value, page: 1 });
            }}
          >
            <option value="">
              {t('common.all')} {t('history.transactionType')}
            </option>
            {INVENTORY_TRANSACTION_TYPES.map((txType) => (
              <option key={txType} value={txType}>
                {t(`transactions.types.${txType}`)}
              </option>
            ))}
          </Select>
        </div>
        <div className="lg:col-span-5">
          <DateRangePicker
            idPrefix="history"
            from={from}
            to={to}
            onFromChange={(val) => {
              setFrom(val);
              navigate({ from: val, page: 1 });
            }}
            onToChange={(val) => {
              setTo(val);
              navigate({ to: val, page: 1 });
            }}
            fromLabel={t('common.fromDate')}
            toLabel={t('common.toDate')}
          />
        </div>
      </div>

      <Tabs
        value={activeTab}
        onValueChange={(next) =>
          navigate({ tab: next === 'movements' ? 'movements' : 'transactions', page: 1 })
        }
      >
        <TabsList>
          <TabsTrigger value="transactions">{t('history.transactionsTab')}</TabsTrigger>
          <TabsTrigger value="movements">{t('history.movementsTab')}</TabsTrigger>
        </TabsList>

        <TabsContent value="transactions">
          {transactions.length === 0 ? (
            <EmptyState
              icon={<History className="h-5 w-5" aria-hidden="true" />}
              title={t('history.emptyTransactions')}
              description={t('states.emptyDescription')}
            />
          ) : (
            <Card>
              <CardContent className="p-0">
                <div className="hidden md:block">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('history.transactionNumber')}</TableHead>
                        <TableHead>{t('history.transactionType')}</TableHead>
                        <TableHead>{t('history.postedAt')}</TableHead>
                        <TableHead>{t('transactions.referenceNumber')}</TableHead>
                        <TableHead className="text-right">{t('history.itemsCount')}</TableHead>
                        <TableHead>{t('common.status')}</TableHead>
                        <TableHead className="text-right">{t('common.actions')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {transactions.map((tx) => (
                        <TableRow key={tx.id}>
                          <TableCell className="font-mono text-xs font-semibold">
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
                            {formatDateTime(tx.postedAt, { locale, timeZone: timezone })}
                          </TableCell>
                          <TableCell className="text-muted-foreground text-xs">
                            {tx.referenceNumber ?? tx.supplierName ?? '—'}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">{tx.itemCount}</TableCell>
                          <TableCell>
                            {tx.isReversed ? (
                              <StatusBadge tone="warning" label={t('status.reversed')} />
                            ) : (
                              <StatusBadge tone="success" label={t('status.posted')} />
                            )}
                          </TableCell>
                          <TableCell className="text-right">
                            <Button variant="ghost" size="sm" asChild>
                              <Link href={`/stock-history/${tx.id}`}>{t('common.viewDetail')}</Link>
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>

                <div className="divide-border divide-y md:hidden">
                  {transactions.map((tx) => (
                    <Link
                      key={tx.id}
                      href={`/stock-history/${tx.id}`}
                      className="hover:bg-secondary/40 block space-y-1.5 p-4 transition-colors"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-primary font-mono text-xs font-semibold">
                          {tx.transactionNumber}
                        </span>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={tx.transactionType === 'reversal' ? 'warning' : 'info'}>
                            {t(`transactions.types.${tx.transactionType}`)}
                          </Badge>
                          {tx.isReversed ? (
                            <StatusBadge tone="warning" label={t('status.reversed')} />
                          ) : (
                            <StatusBadge tone="success" label={t('status.posted')} />
                          )}
                        </div>
                      </div>
                      <p className="text-muted-foreground text-xs">
                        {formatDateTime(tx.postedAt, { locale, timeZone: timezone })} ·{' '}
                        {tx.itemCount} {t('history.itemsCount')}
                      </p>
                    </Link>
                  ))}
                </div>

                <PaginationBar
                  page={page}
                  pageSize={pageSize}
                  total={transactionsTotal}
                  onPageChange={(nextPage) => navigate({ page: nextPage })}
                  prevLabel={t('common.previous')}
                  nextLabel={t('common.next')}
                  summaryText={t('common.paginationSummary', {
                    start: txStart,
                    end: txEnd,
                    total: transactionsTotal,
                  })}
                />
              </CardContent>
            </Card>
          )}
        </TabsContent>

        <TabsContent value="movements">
          {movements.length === 0 ? (
            <EmptyState
              icon={<History className="h-5 w-5" aria-hidden="true" />}
              title={t('history.emptyMovements')}
              description={t('states.emptyDescription')}
            />
          ) : (
            <Card>
              <CardContent className="p-0">
                <div className="hidden md:block">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('history.postedAt')}</TableHead>
                        <TableHead>{t('history.transactionNumber')}</TableHead>
                        <TableHead>{t('transactions.product')}</TableHead>
                        <TableHead>{t('transactions.batchNumber')}</TableHead>
                        <TableHead className="text-right">{t('history.quantityDelta')}</TableHead>
                        <TableHead className="text-right">
                          {t('history.unitCostSnapshot')}
                        </TableHead>
                        <TableHead className="text-right">{t('history.valueDelta')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {movements.map((mv) => (
                        <TableRow key={mv.id}>
                          <TableCell className="text-muted-foreground text-xs">
                            {formatDateTime(mv.createdAt, { locale, timeZone: timezone })}
                          </TableCell>
                          <TableCell className="font-mono text-xs">
                            <Link
                              href={`/stock-history/${mv.transactionId}`}
                              className="text-primary hover:underline"
                            >
                              {mv.transactionNumber}
                            </Link>
                          </TableCell>
                          <TableCell>
                            <Link
                              href={`/products/${mv.productId}`}
                              className="text-foreground font-medium hover:underline"
                            >
                              {mv.productName}
                            </Link>
                            <p className="text-muted-foreground font-mono text-xs">
                              {mv.productSku}
                            </p>
                          </TableCell>
                          <TableCell className="font-mono text-xs">
                            {mv.batchNumber ?? '—'}
                          </TableCell>
                          <TableCell
                            className={`text-right font-medium tabular-nums ${
                              mv.quantityDelta >= 0 ? 'text-emerald-700' : 'text-red-700'
                            }`}
                          >
                            {mv.quantityDelta >= 0 ? '+' : ''}
                            {formatNumber(mv.quantityDelta, locale, {
                              maximumFractionDigits: 4,
                            })}{' '}
                            {mv.unitSymbol}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {formatCurrency(mv.unitCostSnapshot, {
                              locale,
                              currency: currencyCode,
                            })}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {formatCurrency(mv.valueDelta, { locale, currency: currencyCode })}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>

                <div className="divide-border divide-y md:hidden">
                  {movements.map((mv) => (
                    <div key={mv.id} className="space-y-1.5 p-4">
                      <div className="flex items-center justify-between gap-2">
                        <Link
                          href={`/products/${mv.productId}`}
                          className="text-foreground min-w-0 truncate text-sm font-medium hover:underline"
                        >
                          {mv.productName}
                        </Link>
                        <span
                          className={`shrink-0 text-sm font-semibold tabular-nums ${
                            mv.quantityDelta >= 0 ? 'text-emerald-700' : 'text-red-700'
                          }`}
                        >
                          {mv.quantityDelta >= 0 ? '+' : ''}
                          {formatNumber(mv.quantityDelta, locale, {
                            maximumFractionDigits: 4,
                          })}{' '}
                          {mv.unitSymbol}
                        </span>
                      </div>
                      <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                        <Link
                          href={`/stock-history/${mv.transactionId}`}
                          className="text-primary font-mono font-medium hover:underline"
                        >
                          {mv.transactionNumber}
                        </Link>
                        <span>·</span>
                        <span>{formatDateTime(mv.createdAt, { locale, timeZone: timezone })}</span>
                      </div>
                    </div>
                  ))}
                </div>

                <PaginationBar
                  page={page}
                  pageSize={pageSize}
                  total={movementsTotal}
                  onPageChange={(nextPage) => navigate({ page: nextPage })}
                  prevLabel={t('common.previous')}
                  nextLabel={t('common.next')}
                  summaryText={t('common.paginationSummary', {
                    start: mvStart,
                    end: mvEnd,
                    total: movementsTotal,
                  })}
                />
              </CardContent>
            </Card>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
