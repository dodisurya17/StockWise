'use client';

import * as React from 'react';
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, Save, XCircle } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  cancelStockCountSessionAction,
  postStockCountSessionAction,
  refreshStaleStockCountItemsAction,
  saveStockCountItemsAction,
} from '@/lib/actions/stock-counts';
import type { AppLocale } from '@/lib/constants/app';
import { formatDate, formatNumber } from '@/lib/i18n/format';
import { Link, useRouter } from '@/lib/i18n/navigation';

export interface StockCountItemView {
  id: string;
  productId: string;
  productName: string;
  productSku: string;
  unitSymbol: string;
  allowsDecimal: boolean;
  batchNumber: string | null;
  expiryDate: string | null;
  systemQuantitySnapshot: number;
  countedQuantity: number | null;
  notes: string | null;
  isStale: boolean;
}

export interface StockCountWorkspaceProps {
  session: {
    id: string;
    countNumber: string;
    status: 'draft' | 'counting' | 'posted' | 'cancelled';
    notes: string | null;
    postedTransactionId: string | null;
  };
  items: StockCountItemView[];
  timezone: string;
}

export function StockCountWorkspace({ session, items, timezone }: StockCountWorkspaceProps) {
  const t = useTranslations();
  const locale = useLocale() as AppLocale;
  const router = useRouter();

  const editable = session.status === 'draft' || session.status === 'counting';

  const [drafts, setDrafts] = React.useState<Record<string, { qty: string; notes: string }>>(() => {
    const map: Record<string, { qty: string; notes: string }> = {};
    for (const item of items) {
      map[item.id] = {
        qty: item.countedQuantity === null ? '' : String(item.countedQuantity),
        notes: item.notes ?? '',
      };
    }
    return map;
  });

  const [staleIds, setStaleIds] = React.useState<Set<string>>(
    () => new Set(items.filter((i) => i.isStale).map((i) => i.id)),
  );
  const [idemKey, setIdemKey] = React.useState(() => crypto.randomUUID());
  const [saving, setSaving] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [postOpen, setPostOpen] = React.useState(false);
  const [cancelOpen, setCancelOpen] = React.useState(false);
  const [posting, setPosting] = React.useState(false);

  const itemErrors = React.useMemo(() => {
    const map: Record<string, string> = {};
    for (const item of items) {
      const raw = (drafts[item.id]?.qty ?? '').trim();
      if (raw === '') continue;
      const val = Number(raw);
      if (Number.isNaN(val) || val < 0) {
        map[item.id] = t('validation.nonNegativeNumber');
      } else if (!item.allowsDecimal && !Number.isInteger(val)) {
        map[item.id] = t('errors.integerUnitRequired');
      }
    }
    return map;
  }, [drafts, items, t]);

  const hasValidationErrors = Object.keys(itemErrors).length > 0;

  const summary = React.useMemo(() => {
    let counted = 0;
    let surplus = 0;
    let deficit = 0;
    let matched = 0;

    for (const item of items) {
      const raw = drafts[item.id]?.qty ?? '';
      if (raw.trim() === '') continue;
      const val = Number(raw);
      if (Number.isNaN(val) || val < 0) continue;
      counted += 1;
      const diff = val - item.systemQuantitySnapshot;
      if (diff > 0) surplus += 1;
      else if (diff < 0) deficit += 1;
      else matched += 1;
    }

    return { counted, total: items.length, surplus, deficit, matched };
  }, [drafts, items]);

  async function saveCurrentDrafts(
    options: { refresh?: boolean; showToast?: boolean } = {},
  ): Promise<boolean> {
    const { refresh = true, showToast = true } = options;

    if (hasValidationErrors) {
      toast.error(t('errors.integerUnitRequired'));
      return false;
    }

    setSaving(true);
    try {
      const payload = items.map((item) => ({
        id: item.id,
        countedQuantity: drafts[item.id]?.qty.trim() === '' ? null : (drafts[item.id]?.qty ?? null),
        notes: drafts[item.id]?.notes ?? '',
      }));

      const res = await saveStockCountItemsAction({
        stockCountId: session.id,
        items: payload,
      });

      if (!res.ok) {
        toast.error(t(res.messageKey));
        return false;
      }

      if (showToast) {
        toast.success(t('stockOpname.savedToast'));
      }
      if (refresh) {
        router.refresh();
      }
      return true;
    } catch {
      toast.error(t('errors.internal'));
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handleRefreshStale() {
    setRefreshing(true);
    try {
      const res = await refreshStaleStockCountItemsAction(session.id);
      if (!res.ok) {
        toast.error(t(res.messageKey));
        return;
      }
      setStaleIds(new Set());
      setIdemKey(crypto.randomUUID());
      toast.success(t('stockOpname.staleRefreshedToast'));
      router.refresh();
    } catch {
      toast.error(t('errors.internal'));
    } finally {
      setRefreshing(false);
    }
  }

  async function handlePost() {
    if (hasValidationErrors) {
      setPostOpen(false);
      toast.error(t('errors.integerUnitRequired'));
      return;
    }

    setPosting(true);
    try {
      // Save without triggering router.refresh() mid-flight so StockCountWorkspace does not remount
      // before rpc_post_stock_count completes.
      const saved = await saveCurrentDrafts({ refresh: false, showToast: false });
      if (!saved) {
        return;
      }

      const res = await postStockCountSessionAction({
        stock_count_id: session.id,
        idempotency_key: idemKey,
      });

      if (!res.ok) {
        setPostOpen(false);
        if (res.code === 'STOCK_COUNT_VERSION_CONFLICT') {
          const ids = Array.isArray(res.meta?.staleItemIds)
            ? (res.meta?.staleItemIds as string[])
            : [];
          setStaleIds(new Set(ids));
        }
        // Keep idemKey intact so safe retries after transient failures reuse the same key.
        toast.error(t(res.messageKey));
        return;
      }

      setPostOpen(false);
      setIdemKey(crypto.randomUUID());
      toast.success(t('stockOpname.postedToast'));
      router.refresh();
    } catch {
      toast.error(t('errors.internal'));
    } finally {
      setPosting(false);
    }
  }

  async function handleCancel() {
    setPosting(true);
    try {
      const res = await cancelStockCountSessionAction(session.id);
      if (!res.ok) {
        toast.error(t(res.messageKey));
        return;
      }
      setCancelOpen(false);
      toast.success(t('stockOpname.cancelledToast'));
      router.refresh();
    } catch {
      toast.error(t('errors.internal'));
    } finally {
      setPosting(false);
    }
  }

  const allCounted = summary.counted === summary.total && summary.total > 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge
            tone={
              session.status === 'posted'
                ? 'success'
                : session.status === 'cancelled'
                  ? 'neutral'
                  : 'info'
            }
            label={t(`status.${session.status}`)}
          />
          <span className="text-muted-foreground text-sm tabular-nums">
            {t('stockOpname.progress', { counted: summary.counted, total: summary.total })}
          </span>
        </div>

        {editable ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving || posting || hasValidationErrors}
              onClick={() => void saveCurrentDrafts()}
            >
              {saving ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Save className="h-4 w-4" aria-hidden="true" />
              )}
              <span>{saving ? t('stockOpname.savingDraft') : t('stockOpname.saveDraft')}</span>
            </Button>

            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving || posting}
              onClick={() => setCancelOpen(true)}
              className="text-destructive hover:text-destructive"
            >
              <XCircle className="h-4 w-4" aria-hidden="true" />
              <span>{t('stockOpname.cancelSession')}</span>
            </Button>

            <Button
              type="button"
              size="sm"
              disabled={
                !allCounted || staleIds.size > 0 || hasValidationErrors || saving || posting
              }
              onClick={() => setPostOpen(true)}
            >
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
              <span>{t('stockOpname.postOpname')}</span>
            </Button>
          </div>
        ) : null}
      </div>

      {session.status === 'posted' ? (
        <Alert variant="success">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {session.postedTransactionId
                ? t('stockOpname.postedToast')
                : t('stockOpname.zeroVarianceNote')}
            </span>
            {session.postedTransactionId ? (
              <Button variant="outline" size="sm" asChild>
                <Link href={`/stock-history/${session.postedTransactionId}`}>
                  {t('transactions.viewPostedTransaction')}
                </Link>
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {editable && staleIds.size > 0 ? (
        <Alert variant="warning">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div className="flex flex-1 flex-wrap items-center justify-between gap-3">
            <div>
              <AlertTitle>{t('stockOpname.staleConflictTitle')}</AlertTitle>
              <AlertDescription>
                {t('stockOpname.staleConflictDescription', { count: staleIds.size })}
              </AlertDescription>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={refreshing}
              onClick={() => void handleRefreshStale()}
            >
              {refreshing ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
              )}
              <span>{t('stockOpname.refreshStaleButton')}</span>
            </Button>
          </div>
        </Alert>
      ) : null}

      {editable && !allCounted ? (
        <Alert variant="info">
          <AlertDescription>{t('stockOpname.uncountedWarning')}</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('transactions.product')}</TableHead>
                <TableHead>{t('transactions.batchNumber')}</TableHead>
                <TableHead className="text-right">{t('stockOpname.systemSnapshot')}</TableHead>
                <TableHead className="w-40 text-right">
                  {t('stockOpname.countedQuantity')}
                </TableHead>
                <TableHead className="text-right">{t('stockOpname.variance')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((item) => {
                const draft = drafts[item.id] ?? { qty: '', notes: '' };
                const parsedQty = draft.qty.trim() === '' ? null : Number(draft.qty);
                const variance =
                  parsedQty !== null && !Number.isNaN(parsedQty)
                    ? parsedQty - item.systemQuantitySnapshot
                    : null;
                const isStale = staleIds.has(item.id);

                return (
                  <TableRow key={item.id} className={isStale ? 'bg-amber-50/70' : undefined}>
                    <TableCell>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-foreground font-medium">{item.productName}</span>
                        {isStale ? (
                          <Badge variant="warning">{t('stockOpname.staleBadge')}</Badge>
                        ) : null}
                      </div>
                      <p className="text-muted-foreground font-mono text-xs">{item.productSku}</p>
                    </TableCell>
                    <TableCell className="text-xs">
                      {item.batchNumber ? (
                        <div>
                          <span className="font-mono">{item.batchNumber}</span>
                          {item.expiryDate ? (
                            <p className="text-muted-foreground">
                              {formatDate(item.expiryDate, { locale, timeZone: timezone })}
                            </p>
                          ) : null}
                        </div>
                      ) : (
                        '—'
                      )}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatNumber(item.systemQuantitySnapshot, locale, {
                        maximumFractionDigits: 4,
                      })}{' '}
                      {item.unitSymbol}
                    </TableCell>
                    <TableCell className="text-right">
                      {editable ? (
                        <div className="space-y-1">
                          <Input
                            type="number"
                            min="0"
                            step={item.allowsDecimal ? '0.0001' : '1'}
                            value={draft.qty}
                            onChange={(e) => {
                              setDrafts((prev) => ({
                                ...prev,
                                [item.id]: { ...draft, qty: e.target.value },
                              }));
                              setIdemKey(crypto.randomUUID());
                            }}
                            aria-label={
                              item.batchNumber
                                ? `${t('stockOpname.countedQuantity')} ${item.productName} (${item.batchNumber})`
                                : `${t('stockOpname.countedQuantity')} ${item.productName}`
                            }
                            aria-invalid={Boolean(itemErrors[item.id])}
                            className="h-9 min-w-24 text-right tabular-nums"
                            disabled={saving || posting}
                          />
                          {itemErrors[item.id] ? (
                            <p role="alert" className="text-destructive text-left text-xs">
                              {itemErrors[item.id]}
                            </p>
                          ) : null}
                        </div>
                      ) : (
                        <span className="font-medium tabular-nums">
                          {item.countedQuantity !== null
                            ? `${formatNumber(item.countedQuantity, locale, { maximumFractionDigits: 4 })} ${item.unitSymbol}`
                            : '—'}
                        </span>
                      )}
                    </TableCell>
                    <TableCell
                      className={`text-right font-medium tabular-nums ${
                        variance === null
                          ? 'text-muted-foreground'
                          : variance > 0
                            ? 'text-emerald-700'
                            : variance < 0
                              ? 'text-red-700'
                              : 'text-muted-foreground'
                      }`}
                    >
                      {variance === null
                        ? '—'
                        : `${variance > 0 ? '+' : ''}${formatNumber(variance, locale, { maximumFractionDigits: 4 })} ${item.unitSymbol}`}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={postOpen}
        onOpenChange={setPostOpen}
        title={t('stockOpname.postConfirmTitle')}
        description={t('stockOpname.postConfirmDescription')}
        confirmLabel={posting ? t('stockOpname.posting') : t('stockOpname.postOpname')}
        cancelLabel={t('common.cancel')}
        pending={posting || saving}
        onConfirm={handlePost}
      >
        <ul className="bg-secondary/60 space-y-1 rounded-md p-3 text-xs font-medium">
          <li className="text-emerald-700">
            {t('stockOpname.summarySurplus', { count: summary.surplus })}
          </li>
          <li className="text-red-700">
            {t('stockOpname.summaryDeficit', { count: summary.deficit })}
          </li>
          <li className="text-muted-foreground">
            {t('stockOpname.summaryMatched', { count: summary.matched })}
          </li>
        </ul>
      </ConfirmDialog>

      <ConfirmDialog
        open={cancelOpen}
        onOpenChange={setCancelOpen}
        title={t('stockOpname.cancelConfirmTitle')}
        description={t('stockOpname.cancelConfirmDescription')}
        confirmLabel={t('stockOpname.cancelSession')}
        cancelLabel={t('common.cancel')}
        destructive
        pending={posting || saving}
        onConfirm={handleCancel}
      />
    </div>
  );
}
