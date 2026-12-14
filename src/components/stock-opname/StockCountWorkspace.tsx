'use client';

import * as React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  Save,
  ScanBarcode,
  XCircle,
} from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { BarcodeScannerDialog } from '@/components/barcode/BarcodeScannerDialog';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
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
import {
  type BarcodeLookupResponse,
  type BarcodeValidationResult,
  getBarcodeReasonMessageKey,
} from '@/lib/barcode/barcode-utils';
import { useBarcodeLookup } from '@/lib/barcode/use-barcode-lookup';
import { useKeyboardWedge } from '@/lib/barcode/use-keyboard-wedge';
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
  barcodeScannerEnabled?: boolean;
}

export function StockCountWorkspace({
  session,
  items: baseItems,
  timezone,
  barcodeScannerEnabled = false,
}: StockCountWorkspaceProps) {
  const t = useTranslations();
  const locale = useLocale() as AppLocale;
  const router = useRouter();

  const editable = session.status === 'draft' || session.status === 'counting';

  const [drafts, setDrafts] = React.useState<Record<string, { qty: string; notes: string }>>(() => {
    const map: Record<string, { qty: string; notes: string }> = {};
    for (const item of baseItems) {
      map[item.id] = {
        qty: item.countedQuantity === null ? '' : String(item.countedQuantity),
        notes: item.notes ?? '',
      };
    }
    return map;
  });

  const [staleIds, setStaleIds] = React.useState<Set<string>>(
    () => new Set(baseItems.filter((i) => i.isStale).map((i) => i.id)),
  );
  // Rows the server returned for a scanned product that the page's size-limited item load lacked.
  const [fetchedItems, setFetchedItems] = React.useState<StockCountItemView[]>([]);
  const items = React.useMemo(() => {
    const known = new Set(baseItems.map((i) => i.id));
    return [...baseItems, ...fetchedItems.filter((i) => !known.has(i.id))];
  }, [baseItems, fetchedItems]);
  // Mirrors `items` synchronously so consecutive scans see rows merged by the previous scan.
  const itemsRef = React.useRef(items);
  React.useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  const pendingFocusRef = React.useRef<string | null>(null);
  const [idemKey, setIdemKey] = React.useState(() => crypto.randomUUID());
  const [saving, setSaving] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [postOpen, setPostOpen] = React.useState(false);
  const [cancelOpen, setCancelOpen] = React.useState(false);
  const [posting, setPosting] = React.useState(false);
  const [scannerOpen, setScannerOpen] = React.useState(false);
  const [scanIncrementMode, setScanIncrementMode] = React.useState(false);
  const [highlightedItemIds, setHighlightedItemIds] = React.useState<Set<string>>(() => new Set());
  const [scanFeedback, setScanFeedback] = React.useState<{
    tone: 'success' | 'warning' | 'error';
    message: string;
  } | null>(null);
  const qtyInputRefs = React.useRef<Record<string, HTMLInputElement | null>>({});
  // Mirrors `drafts` synchronously so a scan resolved after an `await` increments the latest count.
  const draftsRef = React.useRef(drafts);
  React.useEffect(() => {
    draftsRef.current = drafts;
  }, [drafts]);

  function handleBarcodeRejected(validation: BarcodeValidationResult) {
    setScanFeedback({
      tone: 'error',
      message: t(getBarcodeReasonMessageKey(validation.reason), {
        identifier: validation.aimIdentifier ?? '',
      }),
    });
  }

  function applyBarcodeLookup(lookup: BarcodeLookupResponse) {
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
      setHighlightedItemIds(new Set());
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
      setHighlightedItemIds(new Set());
      setScanFeedback({
        tone: 'warning',
        message: t('barcode.opnameNotFound', { barcode: lookup.normalized }),
      });
      return;
    }
    if (lookup.status === 'duplicate') {
      setHighlightedItemIds(new Set());
      setScanFeedback({
        tone: 'warning',
        message: t('barcode.duplicateMatches', {
          barcode: lookup.normalized,
          count: lookup.matches.length,
        }),
      });
      return;
    }

    // PostgreSQL resolved the product and the server returned its rows in THIS session by id.
    // Merge any row the page did not load, so a scan is never "not found" because of that limit.
    const details = lookup.details?.kind === 'stock_count' ? lookup.details : null;
    const knownIds = new Set(itemsRef.current.map((i) => i.id));
    const newRows = (details?.items ?? []).filter((row) => !knownIds.has(row.id));
    if (newRows.length > 0) {
      itemsRef.current = [...itemsRef.current, ...newRows];
      setFetchedItems((prev) => [
        ...prev,
        ...newRows.filter((r) => !prev.some((p) => p.id === r.id)),
      ]);
      const nextDrafts = { ...draftsRef.current };
      for (const row of newRows) {
        if (!nextDrafts[row.id]) {
          nextDrafts[row.id] = {
            qty: row.countedQuantity === null ? '' : String(row.countedQuantity),
            notes: row.notes ?? '',
          };
        }
      }
      draftsRef.current = nextDrafts;
      setDrafts(nextDrafts);
      const staleRows = newRows.filter((row) => row.isStale).map((row) => row.id);
      if (staleRows.length > 0) {
        setStaleIds((prev) => new Set([...prev, ...staleRows]));
      }
    }

    const matchingRows = itemsRef.current.filter(
      (item) => item.productId === lookup.match.productId,
    );
    if (matchingRows.length === 0) {
      setHighlightedItemIds(new Set());
      setScanFeedback({
        tone: 'warning',
        message: t('barcode.opnameNotFound', { barcode: lookup.normalized }),
      });
      return;
    }

    setHighlightedItemIds(new Set(matchingRows.map((r) => r.id)));

    const firstRow = matchingRows[0];
    if (firstRow) {
      const targetInput = qtyInputRefs.current[firstRow.id];
      if (targetInput) {
        targetInput.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        targetInput.focus();
      } else {
        // A row merged by this scan is not rendered yet; focus it right after the next render.
        pendingFocusRef.current = firstRow.id;
      }
    }

    // Multiple batches for this product in Stock Opname:
    // Highlight all matching batch rows and require explicit per-batch counting (NEVER guess batch!).
    if (matchingRows.length > 1) {
      setScanFeedback({
        tone: 'warning',
        message: t('barcode.opnameMultiBatchPrompt', {
          name: lookup.match.name,
          sku: lookup.match.sku,
          count: matchingRows.length,
        }),
      });
      return;
    }

    if (firstRow && scanIncrementMode) {
      const latestDrafts = draftsRef.current;
      const currentRaw = (latestDrafts[firstRow.id]?.qty ?? '').trim();
      const currentVal = currentRaw === '' ? 0 : Number(currentRaw);
      const nextVal = Number.isNaN(currentVal) || currentVal < 0 ? 1 : currentVal + 1;
      const nextDrafts = {
        ...latestDrafts,
        [firstRow.id]: {
          notes: latestDrafts[firstRow.id]?.notes ?? '',
          qty: String(nextVal),
        },
      };
      draftsRef.current = nextDrafts;
      setDrafts(nextDrafts);
      setIdemKey(crypto.randomUUID());
      setScanFeedback({
        tone: 'success',
        message: t('barcode.opnameMatchedIncremented', {
          name: firstRow.productName,
          sku: firstRow.productSku,
          qty: String(nextVal),
          unit: firstRow.unitSymbol,
        }),
      });
      return;
    }

    setScanFeedback({
      tone: 'success',
      message: t('barcode.opnameMatchedFocused', {
        name: lookup.match.name,
        sku: lookup.match.sku,
      }),
    });
  }

  React.useEffect(() => {
    const rowId = pendingFocusRef.current;
    const target = rowId ? qtyInputRefs.current[rowId] : null;
    if (rowId && target) {
      pendingFocusRef.current = null;
      target.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      target.focus();
    }
  }, [items]);

  const handleBarcodeScanned = useBarcodeLookup(
    { kind: 'stock_count', stockCountId: session.id },
    applyBarcodeLookup,
    (messageKey) => {
      setHighlightedItemIds(new Set());
      setScanFeedback({ tone: 'error', message: t(messageKey) });
    },
  );

  useKeyboardWedge({
    enabled: editable && barcodeScannerEnabled && !scannerOpen && !saving && !posting,
    onScan: handleBarcodeScanned,
    onRejected: handleBarcodeRejected,
  });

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
            {barcodeScannerEnabled ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving || posting}
                onClick={() => setScannerOpen(true)}
                data-testid="opname-scan-barcode"
              >
                <ScanBarcode className="h-4 w-4" aria-hidden="true" />
                <span>{t('barcode.scanButton')}</span>
              </Button>
            ) : null}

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

      {editable && barcodeScannerEnabled ? (
        <div className="border-border bg-secondary/30 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2 text-xs">
          <div className="flex items-center gap-2">
            <Checkbox
              id="opname-scan-increment-mode"
              data-testid="opname-scan-increment-toggle"
              checked={scanIncrementMode}
              onChange={(e) => setScanIncrementMode(e.target.checked)}
              disabled={saving || posting}
            />
            <Label htmlFor="opname-scan-increment-mode" className="cursor-pointer text-xs">
              {t('barcode.opnameIncrementMode')}
            </Label>
          </div>
          <span className="text-muted-foreground">{t('barcode.hidListeningHint')}</span>
        </div>
      ) : null}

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
          data-testid="opname-scan-feedback"
        >
          <AlertDescription>{scanFeedback.message}</AlertDescription>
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
                const isHighlighted = highlightedItemIds.has(item.id);

                return (
                  <TableRow
                    key={item.id}
                    data-testid={`opname-row-${item.id}`}
                    data-highlighted={isHighlighted ? 'true' : 'false'}
                    className={
                      isHighlighted
                        ? 'bg-primary/10 ring-primary/30 ring-1 ring-inset'
                        : isStale
                          ? 'bg-amber-50/70'
                          : undefined
                    }
                  >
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
                            ref={(el) => {
                              qtyInputRefs.current[item.id] = el;
                            }}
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
      {editable && barcodeScannerEnabled ? (
        <BarcodeScannerDialog
          open={scannerOpen}
          onOpenChange={setScannerOpen}
          onScan={handleBarcodeScanned}
        />
      ) : null}
    </div>
  );
}
