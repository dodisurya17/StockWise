'use client';

import * as React from 'react';
import { CheckCircle2, Info, Loader2, Plus, ScanBarcode, Trash2 } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { BarcodeScannerDialog } from '@/components/barcode/BarcodeScannerDialog';
import { FormField } from '@/components/shared/FormField';
import { ProductCombobox, type ProductOption } from '@/components/shared/ProductCombobox';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import {
  type PostedTransactionRpcResult,
  createAndPostInventoryTransactionAction,
} from '@/lib/actions/inventory-transactions';
import {
  type BarcodeLookupResponse,
  type BarcodeValidationResult,
  getBarcodeReasonMessageKey,
} from '@/lib/barcode/barcode-utils';
import { useBarcodeLookup } from '@/lib/barcode/use-barcode-lookup';
import { useKeyboardWedge } from '@/lib/barcode/use-keyboard-wedge';
import type { AppLocale } from '@/lib/constants/app';
import { formatCurrency, formatDate, formatNumber } from '@/lib/i18n/format';
import { Link, useRouter } from '@/lib/i18n/navigation';
import {
  type StockOutReasonCode,
  convertToBaseQuantity,
  planFefoAllocations,
} from '@/lib/inventory/calculations';
import { STOCK_OUT_REASON_CODES } from '@/lib/inventory/contracts';
import {
  divideScaled,
  formatScaledDecimal,
  multiplyScaled,
  parseScaledDecimal,
} from '@/lib/inventory/decimal';
import type {
  TransactionFormBootstrap,
  TransactionProductData,
} from '@/lib/queries/transaction-form-data';

const ADJUSTMENT_REASON_CODES = ['correction', 'damaged', 'found', 'shrinkage', 'other'] as const;

interface LineItemDraft {
  rowId: string;
  productId: string;
  enteredQuantity: string;
  enteredUnitId: string;
  movementDirection: 1 | -1;
  costInputMode: 'base' | 'entered';
  costInputValue: string;
  batchId: string;
  batchNumber: string;
  expiryDate: string;
  manufacturedDate: string;
  notes: string;
}

function createEmptyLine(defaultDirection: 1 | -1): LineItemDraft {
  return {
    rowId: crypto.randomUUID(),
    productId: '',
    enteredQuantity: '',
    enteredUnitId: '',
    movementDirection: defaultDirection,
    costInputMode: 'base',
    costInputValue: '',
    batchId: '',
    batchNumber: '',
    expiryDate: '',
    manufacturedDate: '',
    notes: '',
  };
}

export interface TransactionInitialDraft {
  reasonCode?: string;
  productId?: string;
  enteredUnitId?: string;
  enteredQuantity?: string;
  batchId?: string;
  prefillRejectedReason?: 'non_expired_batch' | 'non_expiry_product';
}

export interface TransactionWorkbenchProps {
  mode: 'stock_in' | 'stock_out' | 'adjustment';
  bootstrap: TransactionFormBootstrap;
  initialDraft?: TransactionInitialDraft;
}

export function TransactionWorkbench({ mode, bootstrap, initialDraft }: TransactionWorkbenchProps) {
  const t = useTranslations();
  const locale = useLocale() as AppLocale;
  const router = useRouter();

  const defaultDirection: 1 | -1 = mode === 'stock_out' ? -1 : 1;

  const [idempotencyKey, setIdempotencyKey] = React.useState(() => crypto.randomUUID());
  const [supplierId, setSupplierId] = React.useState('');
  const [referenceNumber, setReferenceNumber] = React.useState('');
  const [reasonCode, setReasonCode] = React.useState(
    initialDraft?.reasonCode ??
      (mode === 'stock_out' ? 'sale' : mode === 'adjustment' ? 'correction' : ''),
  );
  const [notes, setNotes] = React.useState('');
  const [lines, setLines] = React.useState<LineItemDraft[]>(() => {
    const first = createEmptyLine(defaultDirection);
    if (!initialDraft) {
      return [first];
    }
    return [
      {
        ...first,
        productId: initialDraft.productId ?? '',
        enteredUnitId: initialDraft.enteredUnitId ?? '',
        enteredQuantity: initialDraft.enteredQuantity ?? '',
        batchId: initialDraft.batchId ?? '',
      },
    ];
  });
  // Mirrors `lines` synchronously so a scan resolved after an `await` builds on the latest draft.
  const linesRef = React.useRef(lines);
  React.useEffect(() => {
    linesRef.current = lines;
  }, [lines]);
  const [pending, setPending] = React.useState(false);
  const [serverError, setServerError] = React.useState<string | null>(null);
  const [postedResult, setPostedResult] = React.useState<PostedTransactionRpcResult | null>(null);
  const [scannerOpen, setScannerOpen] = React.useState(false);
  const [scanFeedback, setScanFeedback] = React.useState<{
    tone: 'success' | 'warning' | 'error';
    message: string;
  } | null>(null);
  const qtyInputRefs = React.useRef<Record<string, HTMLInputElement | null>>({});
  const batchSelectRefs = React.useRef<Record<string, HTMLSelectElement | null>>({});

  // Products a scan resolved on the server that the (size-limited) pre-loaded list did not contain.
  const [scannedProducts, setScannedProducts] = React.useState<TransactionProductData[]>([]);
  const products = React.useMemo(() => {
    const known = new Set(bootstrap.products.map((p) => p.id));
    return [...bootstrap.products, ...scannedProducts.filter((p) => !known.has(p.id))];
  }, [bootstrap.products, scannedProducts]);

  const productById = React.useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  const productOptions: ProductOption[] = React.useMemo(
    () =>
      products.map((p) => ({
        id: p.id,
        sku: p.sku,
        name: p.name,
        barcodes: p.barcodes,
        baseUnitSymbol: p.baseUnitSymbol,
        quantityOnHand: formatNumber(Number(p.quantityOnHand), locale, {
          maximumFractionDigits: 4,
        }),
        tracksExpiry: p.tracksExpiry,
        isActive: p.isActive,
      })),
    [products, locale],
  );

  function updateLine(rowId: string, patch: Partial<LineItemDraft>) {
    setLines((prev) => prev.map((line) => (line.rowId === rowId ? { ...line, ...patch } : line)));
    setIdempotencyKey(crypto.randomUUID());
  }

  function handleSelectProduct(rowId: string, productId: string) {
    const product = productById.get(productId);
    const autoBatchId =
      mode === 'adjustment' && product?.tracksExpiry && product.batches.length === 1
        ? (product.batches[0]?.batchId ?? '')
        : '';
    updateLine(rowId, {
      productId,
      enteredUnitId: product?.baseUnitId ?? '',
      costInputMode: 'base',
      costInputValue:
        mode === 'stock_in'
          ? (product?.purchasePrice ?? '0')
          : mode === 'adjustment'
            ? Number(product?.averageUnitCost ?? 0) > 0
              ? (product?.averageUnitCost ?? '')
              : (product?.purchasePrice ?? '0')
            : '',
      batchId: autoBatchId,
      batchNumber: '',
      expiryDate: '',
    });
  }

  function handleBarcodeRejected(validation: BarcodeValidationResult) {
    setScanFeedback({
      tone: 'error',
      message: t(getBarcodeReasonMessageKey(validation.reason), {
        identifier: validation.aimIdentifier ?? '',
      }),
    });
  }

  function applyBarcodeLookup(lookup: BarcodeLookupResponse) {
    const lines = linesRef.current;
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
      setScanFeedback({
        tone: 'warning',
        message: t('barcode.notFound', { barcode: lookup.normalized }),
      });
      return;
    }
    if (lookup.status === 'duplicate') {
      setScanFeedback({
        tone: 'warning',
        message: t('barcode.duplicateMatches', {
          barcode: lookup.normalized,
          count: lookup.matches.length,
        }),
      });
      return;
    }

    // PostgreSQL resolved this product; the server returned its detail by id. It is never searched
    // for again in the (size-limited) pre-loaded product list.
    const details = lookup.details?.kind === 'transaction' ? lookup.details : null;
    const product = details?.product ?? null;
    if (!product) {
      const { name, sku } = lookup.match;
      setScanFeedback(
        details?.unavailable === 'archived'
          ? {
              tone: 'error',
              message:
                mode === 'stock_in'
                  ? t('barcode.archivedBlockedOnStockIn', { name, sku })
                  : t('barcode.archivedNoStock', { name, sku }),
            }
          : { tone: 'warning', message: t('barcode.notFound', { barcode: lookup.normalized }) },
      );
      return;
    }
    setScannedProducts((prev) =>
      prev.some((p) => p.id === product.id)
        ? prev.map((p) => (p.id === product.id ? product : p))
        : [...prev, product],
    );

    if (mode === 'stock_in' && !product.isActive) {
      setScanFeedback({
        tone: 'error',
        message: t('barcode.archivedBlockedOnStockIn', { name: product.name, sku: product.sku }),
      });
      return;
    }

    if (mode === 'stock_out' && reasonCode === 'expired' && !product.tracksExpiry) {
      setScanFeedback({
        tone: 'error',
        message: t('errors.expiredDisposalProductNotTracked'),
      });
      return;
    }

    const requiresManualBatchSelection =
      (mode === 'stock_out' && reasonCode === 'expired' && product.tracksExpiry) ||
      (mode === 'adjustment' && product.tracksExpiry && product.batches.length > 1);

    // Repeated scan of a product already present in the draft:
    // Focus the existing row instead of creating duplicate rows or silently incrementing quantity.
    const existingIdx = lines.findIndex((l) => l.productId === product.id);
    if (existingIdx !== -1) {
      const existingLine = lines[existingIdx];
      if (existingLine) {
        const batchEl = batchSelectRefs.current[existingLine.rowId];
        const qtyEl = qtyInputRefs.current[existingLine.rowId];
        const focusTarget =
          requiresManualBatchSelection && !existingLine.batchId && batchEl ? batchEl : qtyEl;
        if (focusTarget) {
          focusTarget.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
          focusTarget.focus();
        }
      }

      if (mode === 'stock_out' && reasonCode === 'expired' && product.tracksExpiry) {
        setScanFeedback({
          tone: 'warning',
          message: t('barcode.selectExpiredBatchPrompt', { name: product.name, sku: product.sku }),
        });
      } else if (mode === 'adjustment' && product.tracksExpiry && product.batches.length > 1) {
        setScanFeedback({
          tone: 'warning',
          message: t('barcode.selectBatchPrompt', {
            name: product.name,
            sku: product.sku,
            count: product.batches.length,
          }),
        });
      } else {
        setScanFeedback({
          tone: 'success',
          message: t('barcode.focusedExistingRow', {
            name: product.name,
            sku: product.sku,
            row: existingIdx + 1,
          }),
        });
      }
      return;
    }

    const defaultCostValue =
      mode === 'stock_in'
        ? product.purchasePrice
        : mode === 'adjustment'
          ? Number(product.averageUnitCost) > 0
            ? product.averageUnitCost
            : product.purchasePrice
          : '';

    const defaultBatchId =
      mode === 'adjustment' && product.tracksExpiry && product.batches.length === 1
        ? (product.batches[0]?.batchId ?? '')
        : '';

    const emptyIdx = lines.findIndex((l) => !l.productId);
    const targetRowId =
      emptyIdx !== -1 && lines[emptyIdx] ? lines[emptyIdx].rowId : crypto.randomUUID();

    const populatedLine: LineItemDraft = {
      ...(emptyIdx !== -1 && lines[emptyIdx]
        ? lines[emptyIdx]
        : { ...createEmptyLine(defaultDirection), rowId: targetRowId }),
      productId: product.id,
      enteredUnitId: product.baseUnitId,
      enteredQuantity: requiresManualBatchSelection ? '' : '1',
      costInputMode: 'base',
      costInputValue: defaultCostValue,
      batchId: defaultBatchId,
      batchNumber: '',
      expiryDate: '',
    };

    const nextLines =
      emptyIdx !== -1
        ? lines.map((line, idx) => (idx === emptyIdx ? populatedLine : line))
        : [...lines, populatedLine];
    linesRef.current = nextLines;
    setLines(nextLines);

    setIdempotencyKey(crypto.randomUUID());

    // Only prompt for manual batch selection in workflows where a manual batch selector exists
    if (mode === 'stock_out' && reasonCode === 'expired' && product.tracksExpiry) {
      setScanFeedback({
        tone: 'warning',
        message: t('barcode.selectExpiredBatchPrompt', { name: product.name, sku: product.sku }),
      });
    } else if (mode === 'adjustment' && product.tracksExpiry && product.batches.length > 1) {
      setScanFeedback({
        tone: 'warning',
        message: t('barcode.selectBatchPrompt', {
          name: product.name,
          sku: product.sku,
          count: product.batches.length,
        }),
      });
    } else if (mode === 'stock_out' && reasonCode !== 'expired' && product.tracksExpiry) {
      setScanFeedback({
        tone: 'success',
        message: t('barcode.matchedProductFefo', { name: product.name, sku: product.sku }),
      });
    } else {
      setScanFeedback({
        tone: 'success',
        message: t('barcode.matchedProduct', { name: product.name, sku: product.sku }),
      });
    }
  }

  const handleBarcodeScanned = useBarcodeLookup(
    { kind: 'transaction', mode },
    applyBarcodeLookup,
    (messageKey) => setScanFeedback({ tone: 'error', message: t(messageKey) }),
  );

  useKeyboardWedge({
    enabled: Boolean(bootstrap.barcodeScannerEnabled) && !scannerOpen && !pending,
    onScan: handleBarcodeScanned,
    onRejected: handleBarcodeRejected,
  });

  function computeLinePreview(line: LineItemDraft) {
    const product = productById.get(line.productId);
    if (!product || !line.enteredQuantity.trim()) {
      return null;
    }

    const unit = product.units.find((u) => u.unitId === line.enteredUnitId) ?? product.units[0];
    if (!unit) return null;

    let baseQtyStr: string | null = null;
    let conversionError: string | null = null;

    try {
      const converted = convertToBaseQuantity({
        enteredQuantity: line.enteredQuantity,
        conversionFactor: unit.conversionFactor,
        enteredUnitAllowsDecimal: unit.allowsDecimal,
        enteredUnitDimension: unit.dimension,
        baseUnitDimension: product.baseUnitDimension,
      });
      baseQtyStr = converted.baseQuantity;
    } catch {
      conversionError = unit.allowsDecimal
        ? t('validation.positiveNumber')
        : t('errors.integerUnitRequired');
    }

    let baseUnitCostStr: string | undefined;
    let estimatedLineTotal: number | null = null;

    if (
      baseQtyStr &&
      (mode === 'stock_in' || (mode === 'adjustment' && line.movementDirection === 1))
    ) {
      try {
        const rawCost = line.costInputValue.trim();
        if (rawCost !== '') {
          if (line.costInputMode === 'entered' && !unit.isBase) {
            const costScaled = parseScaledDecimal(rawCost, 4);
            const factorScaled = parseScaledDecimal(unit.conversionFactor, 6);
            const perBaseScaled = divideScaled(costScaled, 4, factorScaled, 6, 4);
            baseUnitCostStr = formatScaledDecimal(perBaseScaled, 4);
          } else {
            const costScaled = parseScaledDecimal(rawCost, 4);
            baseUnitCostStr = formatScaledDecimal(costScaled, 4);
          }
          const lineTotalScaled = multiplyScaled(
            parseScaledDecimal(baseQtyStr, 4),
            4,
            parseScaledDecimal(baseUnitCostStr, 4),
            4,
            4,
          );
          estimatedLineTotal = Number(formatScaledDecimal(lineTotalScaled, 4));
        }
      } catch {
        // Handled by submit validation
      }
    }

    let fefoPreview: ReturnType<typeof planFefoAllocations> | null = null;
    let fefoError: string | null = null;

    if (mode === 'stock_out' && baseQtyStr && product.tracksExpiry) {
      if (reasonCode === 'expired') {
        const selectedExpiredBatch = line.batchId
          ? product.batches.find(
              (b) =>
                b.batchId === line.batchId &&
                b.expiryDate < bootstrap.businessDate &&
                Number(b.quantityOnHand) > 0,
            )
          : undefined;
        if (selectedExpiredBatch) {
          try {
            fefoPreview = planFefoAllocations({
              batches: [selectedExpiredBatch],
              requestedBaseQuantity: baseQtyStr,
              businessDate: bootstrap.businessDate,
              reasonCode: 'expired',
            });
          } catch {
            fefoError = t('transactions.fefoInsufficient', {
              available: formatNumber(Number(selectedExpiredBatch.quantityOnHand), locale, {
                maximumFractionDigits: 4,
              }),
              unit: product.baseUnitSymbol,
            });
          }
        }
      } else {
        try {
          fefoPreview = planFefoAllocations({
            batches: product.batches,
            requestedBaseQuantity: baseQtyStr,
            businessDate: bootstrap.businessDate,
            reasonCode: (reasonCode || 'sale') as StockOutReasonCode,
          });
        } catch {
          const avail = product.batches
            .filter((b) => b.expiryDate >= bootstrap.businessDate)
            .reduce((acc, b) => acc + Number(b.quantityOnHand), 0);
          fefoError = t('transactions.fefoInsufficient', {
            available: formatNumber(avail, locale, { maximumFractionDigits: 4 }),
            unit: product.baseUnitSymbol,
          });
        }
      }
    }

    return {
      product,
      unit,
      baseQtyStr,
      conversionError,
      baseUnitCostStr,
      estimatedLineTotal,
      fefoPreview,
      fefoError,
    };
  }

  const grandEstimatedTotal = React.useMemo(() => {
    let sum = 0;
    for (const line of lines) {
      const p = computeLinePreview(line);
      if (p?.estimatedLineTotal) {
        sum += p.estimatedLineTotal;
      }
    }
    return sum;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lines, reasonCode]);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setServerError(null);
    setPostedResult(null);

    if (mode === 'adjustment' && !notes.trim()) {
      setServerError(t('transactions.adjustmentNotesRequired'));
      return;
    }

    const builtItems = [];
    for (const line of lines) {
      const product = productById.get(line.productId);
      if (!product) {
        setServerError(t('errors.validationFailed'));
        return;
      }

      const preview = computeLinePreview(line);
      if (preview?.conversionError) {
        setServerError(preview.conversionError);
        return;
      }

      if (mode === 'stock_out' && reasonCode === 'expired') {
        if (!product.tracksExpiry) {
          setServerError(t('errors.expiredDisposalProductNotTracked'));
          return;
        }
        if (!line.batchId) {
          setServerError(t('errors.expiredDisposalBatchRequired'));
          return;
        }
        const selectedBatch = product.batches.find((b) => b.batchId === line.batchId);
        if (
          !selectedBatch ||
          selectedBatch.expiryDate >= bootstrap.businessDate ||
          Number(selectedBatch.quantityOnHand) <= 0
        ) {
          setServerError(t('errors.expiredDisposalNotExpired'));
          return;
        }
        if (
          preview?.baseQtyStr &&
          Number(preview.baseQtyStr) > Number(selectedBatch.quantityOnHand)
        ) {
          setServerError(t('expiry.disposalExceedsBatch'));
          return;
        }
      }

      const unitCost =
        mode === 'stock_in'
          ? (preview?.baseUnitCostStr ?? line.costInputValue)
          : mode === 'adjustment' && line.movementDirection === 1
            ? preview?.baseUnitCostStr ||
              (line.costInputValue.trim() ? line.costInputValue : undefined)
            : undefined;

      const isIncomingBatch =
        product.tracksExpiry &&
        (mode === 'stock_in' || (mode === 'adjustment' && line.movementDirection === 1));
      const isOutgoingAdjustmentBatch =
        product.tracksExpiry && mode === 'adjustment' && line.movementDirection === -1;
      const isTargetedExpiredStockOutBatch =
        product.tracksExpiry &&
        mode === 'stock_out' &&
        reasonCode === 'expired' &&
        Boolean(line.batchId);

      builtItems.push({
        product_id: line.productId,
        entered_quantity: line.enteredQuantity.trim(),
        entered_unit_id: line.enteredUnitId || product.baseUnitId,
        ...(mode === 'adjustment' ? { movement_direction: line.movementDirection } : {}),
        ...(unitCost !== undefined && unitCost !== '' ? { unit_cost: unitCost } : {}),
        ...(isIncomingBatch
          ? {
              batch_number: line.batchNumber.trim() || undefined,
              expiry_date: line.expiryDate || undefined,
              manufactured_date: line.manufacturedDate || undefined,
            }
          : {}),
        ...((isOutgoingAdjustmentBatch || isTargetedExpiredStockOutBatch) && line.batchId
          ? { batch_id: line.batchId }
          : {}),
        ...(line.notes.trim() ? { notes: line.notes.trim() } : {}),
      });
    }

    setPending(true);
    try {
      const res = await createAndPostInventoryTransactionAction({
        transaction_type: mode,
        idempotency_key: idempotencyKey,
        ...(mode === 'stock_in' && supplierId ? { supplier_id: supplierId } : {}),
        ...(referenceNumber.trim() ? { reference_number: referenceNumber.trim() } : {}),
        ...(mode !== 'stock_in' && reasonCode ? { reason_code: reasonCode } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        items: builtItems,
      });

      if (!res.ok) {
        setServerError(t(res.messageKey));
        toast.error(t(res.messageKey));
        return;
      }

      setPostedResult(res.data);
      toast.success(
        res.data.idempotent_replay
          ? t('transactions.idempotentReplayNotice', { number: res.data.transaction_number })
          : t('transactions.postedSuccess', { number: res.data.transaction_number }),
      );

      // Reset form & generate fresh idempotency key for the next distinct transaction
      setSupplierId('');
      setReferenceNumber('');
      setNotes('');
      setLines([createEmptyLine(defaultDirection)]);
      setIdempotencyKey(crypto.randomUUID());
      router.refresh();
    } catch {
      setServerError(t('errors.internal'));
      toast.error(t('errors.internal'));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="space-y-6">
      {postedResult ? (
        <Alert variant="success">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <div className="flex flex-1 flex-wrap items-center justify-between gap-2">
            <div>
              <AlertTitle>
                {t('transactions.postedSuccess', { number: postedResult.transaction_number })}
              </AlertTitle>
            </div>
            <Button variant="outline" size="sm" asChild>
              <Link href={`/stock-history/${postedResult.transaction_id}`}>
                {t('transactions.viewPostedTransaction')}
              </Link>
            </Button>
          </div>
        </Alert>
      ) : null}

      {serverError ? (
        <Alert variant="destructive">
          <AlertDescription>{serverError}</AlertDescription>
        </Alert>
      ) : null}

      {mode === 'stock_out' && reasonCode === 'sale' ? (
        <Alert variant="info">
          <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <AlertDescription>{t('transactions.stockOutSaleNote')}</AlertDescription>
        </Alert>
      ) : null}

      {mode === 'stock_out' && reasonCode === 'expired' ? (
        <Alert variant="warning" role="status">
          <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <AlertDescription>{t('transactions.expiredDisposalNote')}</AlertDescription>
        </Alert>
      ) : null}

      {initialDraft?.prefillRejectedReason ? (
        <Alert variant="destructive" role="alert" data-testid="stock-out-prefill-rejected">
          <AlertDescription>
            {initialDraft.prefillRejectedReason === 'non_expiry_product'
              ? t('errors.expiredDisposalProductNotTracked')
              : t('errors.expiredDisposalNotExpired')}
          </AlertDescription>
        </Alert>
      ) : null}

      <form onSubmit={handleSubmit} className="space-y-6" noValidate>
        <Card>
          <CardContent className="grid grid-cols-1 gap-4 pt-6 sm:grid-cols-2 lg:grid-cols-3">
            {mode === 'stock_in' ? (
              <FormField id="tx-supplier" label={t('transactions.supplier')}>
                <Select
                  id="tx-supplier"
                  value={supplierId}
                  onChange={(e) => {
                    setSupplierId(e.target.value);
                    setIdempotencyKey(crypto.randomUUID());
                  }}
                  disabled={pending}
                >
                  <option value="">{t('transactions.selectSupplier')}</option>
                  {bootstrap.suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </Select>
              </FormField>
            ) : null}

            {mode === 'stock_out' ? (
              <FormField id="tx-reason" label={t('transactions.reasonCode')} required>
                <Select
                  id="tx-reason"
                  value={reasonCode}
                  onChange={(e) => {
                    const nextReason = e.target.value;
                    setReasonCode(nextReason);
                    setLines((prev) =>
                      prev.map((l) => {
                        if (nextReason !== 'expired') {
                          return { ...l, batchId: '' };
                        }
                        const prod = productById.get(l.productId);
                        const isStillValidExpired = Boolean(
                          prod?.tracksExpiry &&
                          prod.batches.some(
                            (b) =>
                              b.batchId === l.batchId &&
                              b.expiryDate < bootstrap.businessDate &&
                              Number(b.quantityOnHand) > 0,
                          ),
                        );
                        return isStillValidExpired ? l : { ...l, batchId: '' };
                      }),
                    );
                    setIdempotencyKey(crypto.randomUUID());
                  }}
                  disabled={pending}
                  required
                >
                  {STOCK_OUT_REASON_CODES.map((rc) => (
                    <option key={rc} value={rc}>
                      {t(`transactions.reasons.${rc}`)}
                    </option>
                  ))}
                </Select>
              </FormField>
            ) : null}

            {mode === 'adjustment' ? (
              <FormField id="tx-adj-reason" label={t('transactions.reasonCode')} required>
                <Select
                  id="tx-adj-reason"
                  value={reasonCode}
                  onChange={(e) => {
                    setReasonCode(e.target.value);
                    setIdempotencyKey(crypto.randomUUID());
                  }}
                  disabled={pending}
                  required
                >
                  {ADJUSTMENT_REASON_CODES.map((rc) => (
                    <option key={rc} value={rc}>
                      {t(`transactions.reasons.${rc}`)}
                    </option>
                  ))}
                </Select>
              </FormField>
            ) : null}

            <FormField id="tx-ref" label={t('transactions.referenceNumber')}>
              <Input
                id="tx-ref"
                value={referenceNumber}
                onChange={(e) => {
                  setReferenceNumber(e.target.value);
                  setIdempotencyKey(crypto.randomUUID());
                }}
                placeholder={t('transactions.referencePlaceholder')}
                disabled={pending}
              />
            </FormField>

            <FormField
              id="tx-notes"
              label={t('common.notes')}
              required={mode === 'adjustment'}
              className="sm:col-span-2 lg:col-span-3"
            >
              <Textarea
                id="tx-notes"
                value={notes}
                onChange={(e) => {
                  setNotes(e.target.value);
                  setIdempotencyKey(crypto.randomUUID());
                }}
                required={mode === 'adjustment'}
                disabled={pending}
              />
            </FormField>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base">{t('transactions.lineItems')}</CardTitle>
            <div className="flex flex-wrap items-center gap-2">
              {bootstrap.barcodeScannerEnabled ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() => setScannerOpen(true)}
                  data-testid="transaction-scan-barcode"
                >
                  <ScanBarcode className="h-4 w-4" aria-hidden="true" />
                  <span>{t('barcode.scanButton')}</span>
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={() => {
                  setLines((prev) => [...prev, createEmptyLine(defaultDirection)]);
                  setIdempotencyKey(crypto.randomUUID());
                }}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>{t('common.addRow')}</span>
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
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
                data-testid="transaction-scan-feedback"
              >
                <AlertDescription>{scanFeedback.message}</AlertDescription>
              </Alert>
            ) : null}
            {lines.map((line, index) => {
              const product = productById.get(line.productId);
              const preview = computeLinePreview(line);
              const currentQtyNum = Number(product?.quantityOnHand ?? 0);
              const baseQtyNum = preview?.baseQtyStr ? Number(preview.baseQtyStr) : null;
              const signedDelta =
                baseQtyNum !== null
                  ? mode === 'stock_out'
                    ? -baseQtyNum
                    : mode === 'adjustment'
                      ? line.movementDirection * baseQtyNum
                      : baseQtyNum
                  : null;
              const afterQty = signedDelta !== null ? currentQtyNum + signedDelta : null;

              return (
                <div
                  key={line.rowId}
                  className="border-border bg-secondary/20 space-y-3 rounded-lg border p-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground text-xs font-semibold">
                      #{index + 1}
                    </span>
                    {lines.length > 1 ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={pending}
                        onClick={() => {
                          setLines((prev) => prev.filter((item) => item.rowId !== line.rowId));
                          setIdempotencyKey(crypto.randomUUID());
                        }}
                        className="text-destructive hover:text-destructive h-8"
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                        <span className="sr-only">{t('common.removeRow')}</span>
                      </Button>
                    ) : null}
                  </div>

                  <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
                    <div className={mode === 'adjustment' ? 'md:col-span-5' : 'md:col-span-6'}>
                      <FormField
                        id={`line-product-${line.rowId}`}
                        label={t('transactions.product')}
                        required
                      >
                        <ProductCombobox
                          id={`line-product-${line.rowId}`}
                          options={productOptions}
                          value={line.productId}
                          onChange={(pid) => handleSelectProduct(line.rowId, pid)}
                          placeholder={t('transactions.selectProduct')}
                          searchPlaceholder={t('transactions.searchProductPlaceholder')}
                          emptyMessage={t('transactions.noProductMatch')}
                          stockLabel={t('transactions.stock')}
                          closeLabel={t('common.close')}
                          disabled={pending}
                        />
                      </FormField>
                    </div>

                    {mode === 'adjustment' ? (
                      <div className="md:col-span-2">
                        <FormField
                          id={`line-dir-${line.rowId}`}
                          label={t('transactions.direction')}
                          required
                        >
                          <Select
                            id={`line-dir-${line.rowId}`}
                            value={String(line.movementDirection)}
                            onChange={(e) =>
                              updateLine(line.rowId, {
                                movementDirection: e.target.value === '-1' ? -1 : 1,
                              })
                            }
                            disabled={pending}
                          >
                            <option value="1">{t('transactions.directionIn')}</option>
                            <option value="-1">{t('transactions.directionOut')}</option>
                          </Select>
                        </FormField>
                      </div>
                    ) : null}

                    <div className="md:col-span-2">
                      <FormField
                        id={`line-qty-${line.rowId}`}
                        label={t('transactions.quantity')}
                        required
                        error={preview?.conversionError ?? undefined}
                      >
                        <Input
                          ref={(el) => {
                            qtyInputRefs.current[line.rowId] = el;
                          }}
                          id={`line-qty-${line.rowId}`}
                          type="number"
                          min="0.0001"
                          step="0.0001"
                          value={line.enteredQuantity}
                          onChange={(e) =>
                            updateLine(line.rowId, { enteredQuantity: e.target.value })
                          }
                          required
                          disabled={pending}
                        />
                      </FormField>
                    </div>

                    <div className={mode === 'adjustment' ? 'md:col-span-3' : 'md:col-span-4'}>
                      <FormField
                        id={`line-unit-${line.rowId}`}
                        label={t('transactions.unit')}
                        required
                      >
                        <Select
                          id={`line-unit-${line.rowId}`}
                          value={line.enteredUnitId}
                          onChange={(e) =>
                            updateLine(line.rowId, { enteredUnitId: e.target.value })
                          }
                          disabled={pending || !product}
                        >
                          {product ? (
                            product.units.map((u) => (
                              <option key={u.unitId} value={u.unitId}>
                                {u.name} ({u.symbol}){!u.isBase ? ` · ×${u.conversionFactor}` : ''}
                              </option>
                            ))
                          ) : (
                            <option value="">—</option>
                          )}
                        </Select>
                      </FormField>
                    </div>
                  </div>

                  {/* Cost input for Stock In or Positive Adjustment */}
                  {product &&
                  (mode === 'stock_in' ||
                    (mode === 'adjustment' && line.movementDirection === 1)) ? (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      {!preview?.unit.isBase ? (
                        <FormField
                          id={`line-cost-mode-${line.rowId}`}
                          label={t('transactions.costInputMode')}
                        >
                          <Select
                            id={`line-cost-mode-${line.rowId}`}
                            value={line.costInputMode}
                            onChange={(e) =>
                              updateLine(line.rowId, {
                                costInputMode: e.target.value === 'entered' ? 'entered' : 'base',
                              })
                            }
                            disabled={pending}
                          >
                            <option value="base">
                              {t('transactions.costPerBaseUnit')} ({product.baseUnitSymbol})
                            </option>
                            <option value="entered">
                              {t('transactions.costPerEnteredUnit')} ({preview?.unit.symbol})
                            </option>
                          </Select>
                        </FormField>
                      ) : null}

                      <FormField
                        id={`line-cost-${line.rowId}`}
                        label={
                          line.costInputMode === 'entered' && !preview?.unit.isBase
                            ? `${t('transactions.costPerEnteredUnit')} (${preview?.unit.symbol})`
                            : `${t('transactions.unitCost')} (${product.baseUnitSymbol})`
                        }
                        required={mode === 'stock_in'}
                      >
                        <Input
                          id={`line-cost-${line.rowId}`}
                          type="number"
                          min="0"
                          step="0.01"
                          value={line.costInputValue}
                          onChange={(e) =>
                            updateLine(line.rowId, { costInputValue: e.target.value })
                          }
                          required={mode === 'stock_in'}
                          disabled={pending}
                        />
                      </FormField>
                    </div>
                  ) : null}

                  {/* Batch inputs for expiry-tracked products */}
                  {product?.tracksExpiry &&
                  (mode === 'stock_in' ||
                    (mode === 'adjustment' && line.movementDirection === 1)) ? (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <FormField
                        id={`line-batch-no-${line.rowId}`}
                        label={t('transactions.batchNumber')}
                        required
                      >
                        <Input
                          id={`line-batch-no-${line.rowId}`}
                          value={line.batchNumber}
                          onChange={(e) => updateLine(line.rowId, { batchNumber: e.target.value })}
                          required
                          disabled={pending}
                        />
                      </FormField>
                      <FormField
                        id={`line-exp-${line.rowId}`}
                        label={t('transactions.expiryDate')}
                        required
                      >
                        <Input
                          id={`line-exp-${line.rowId}`}
                          type="date"
                          value={line.expiryDate}
                          onChange={(e) => updateLine(line.rowId, { expiryDate: e.target.value })}
                          required
                          disabled={pending}
                        />
                      </FormField>
                      <FormField
                        id={`line-mfg-${line.rowId}`}
                        label={t('transactions.manufacturedDate')}
                      >
                        <Input
                          id={`line-mfg-${line.rowId}`}
                          type="date"
                          value={line.manufacturedDate}
                          onChange={(e) =>
                            updateLine(line.rowId, { manufacturedDate: e.target.value })
                          }
                          disabled={pending}
                        />
                      </FormField>
                    </div>
                  ) : null}

                  {mode === 'stock_out' && reasonCode === 'expired' && product ? (
                    !product.tracksExpiry ? (
                      <Alert variant="destructive" role="alert">
                        <AlertDescription>
                          {t('errors.expiredDisposalProductNotTracked')}
                        </AlertDescription>
                      </Alert>
                    ) : (
                      (() => {
                        const expiredBatches = product.batches.filter(
                          (b) =>
                            b.expiryDate < bootstrap.businessDate && Number(b.quantityOnHand) > 0,
                        );
                        if (expiredBatches.length === 0) {
                          return (
                            <Alert
                              variant="warning"
                              role="status"
                              data-testid="no-expired-batches-alert"
                            >
                              <AlertDescription>
                                {t('transactions.noExpiredBatchesAvailable')}
                              </AlertDescription>
                            </Alert>
                          );
                        }
                        return (
                          <FormField
                            id={`line-disposal-batch-${line.rowId}`}
                            label={t('transactions.disposalBatchSelect')}
                            required
                          >
                            <Select
                              ref={(el) => {
                                batchSelectRefs.current[line.rowId] = el;
                              }}
                              id={`line-disposal-batch-${line.rowId}`}
                              data-testid="expired-disposal-batch-select"
                              value={line.batchId}
                              onChange={(e) => updateLine(line.rowId, { batchId: e.target.value })}
                              disabled={pending}
                              required
                            >
                              <option value="">
                                {t('transactions.selectExpiredBatchPlaceholder')}
                              </option>
                              {expiredBatches.map((b) => (
                                <option key={b.batchId} value={b.batchId}>
                                  {b.batchNumber} · Exp{' '}
                                  {formatDate(b.expiryDate, {
                                    locale,
                                    timeZone: bootstrap.timezone,
                                  })}{' '}
                                  · {b.quantityOnHand} {product.baseUnitSymbol}
                                </option>
                              ))}
                            </Select>
                          </FormField>
                        );
                      })()
                    )
                  ) : null}

                  {product?.tracksExpiry &&
                  mode === 'adjustment' &&
                  line.movementDirection === -1 ? (
                    <FormField
                      id={`line-batch-sel-${line.rowId}`}
                      label={t('transactions.batchSelect')}
                      required
                    >
                      <Select
                        ref={(el) => {
                          batchSelectRefs.current[line.rowId] = el;
                        }}
                        id={`line-batch-sel-${line.rowId}`}
                        value={line.batchId}
                        onChange={(e) => updateLine(line.rowId, { batchId: e.target.value })}
                        required
                        disabled={pending}
                      >
                        <option value="">—</option>
                        {product.batches.map((b) => (
                          <option key={b.batchId} value={b.batchId}>
                            {b.batchNumber} · Exp {b.expiryDate} · {b.quantityOnHand}{' '}
                            {product.baseUnitSymbol}
                          </option>
                        ))}
                      </Select>
                    </FormField>
                  ) : null}

                  {/* Live non-authoritative preview row */}
                  {preview && product && preview.baseQtyStr ? (
                    <div className="border-border bg-card space-y-1.5 rounded-md border px-3 py-2 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2 tabular-nums">
                        <span className="text-muted-foreground">
                          {t('transactions.previewBaseQty', {
                            qty: formatNumber(Number(preview.baseQtyStr), locale, {
                              maximumFractionDigits: 4,
                            }),
                            unit: product.baseUnitSymbol,
                          })}
                        </span>
                        {preview.estimatedLineTotal !== null ? (
                          <span className="text-foreground font-medium">
                            {t('transactions.previewLineTotal', {
                              total: formatCurrency(preview.estimatedLineTotal, {
                                locale,
                                currency: bootstrap.currencyCode,
                              }),
                            })}
                          </span>
                        ) : null}
                      </div>

                      {afterQty !== null && signedDelta !== null ? (
                        <p
                          className={`tabular-nums ${
                            afterQty < 0
                              ? 'text-destructive font-semibold'
                              : 'text-muted-foreground'
                          }`}
                        >
                          {t('transactions.previewBeforeAfter', {
                            before: formatNumber(currentQtyNum, locale, {
                              maximumFractionDigits: 4,
                            }),
                            delta: `${signedDelta >= 0 ? '+' : ''}${formatNumber(
                              signedDelta,
                              locale,
                              {
                                maximumFractionDigits: 4,
                              },
                            )}`,
                            after: formatNumber(afterQty, locale, { maximumFractionDigits: 4 }),
                            unit: product.baseUnitSymbol,
                          })}
                        </p>
                      ) : null}

                      {preview.fefoPreview ? (
                        <div className="space-y-1 pt-1">
                          <p className="text-foreground font-medium">
                            {t('transactions.fefoPreviewTitle')}
                          </p>
                          <div className="flex flex-wrap gap-1.5">
                            {preview.fefoPreview.map((alloc) => (
                              <Badge
                                key={alloc.batchId}
                                variant={alloc.isExpired ? 'warning' : 'info'}
                              >
                                {alloc.batchNumber} ({alloc.expiryDate}): {alloc.allocatedQuantity}{' '}
                                {product.baseUnitSymbol}
                              </Badge>
                            ))}
                          </div>
                        </div>
                      ) : null}

                      {preview.fefoError ? (
                        <p className="text-destructive font-medium">{preview.fefoError}</p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </CardContent>
        </Card>

        <div className="bg-card border-border flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between">
          {mode === 'stock_in' ? (
            <div>
              <p className="text-muted-foreground text-xs">
                {t('transactions.totalEstimatedValue')}
              </p>
              <p className="text-foreground text-lg font-semibold tabular-nums">
                {formatCurrency(grandEstimatedTotal, {
                  locale,
                  currency: bootstrap.currencyCode,
                })}
              </p>
            </div>
          ) : (
            <div />
          )}

          <Button type="submit" size="lg" disabled={pending}>
            {pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
            <span>
              {pending
                ? t('transactions.submitting')
                : mode === 'stock_in'
                  ? t('transactions.submitStockIn')
                  : mode === 'stock_out'
                    ? t('transactions.submitStockOut')
                    : t('transactions.submitAdjustment')}
            </span>
          </Button>
        </div>
      </form>

      {bootstrap.barcodeScannerEnabled ? (
        <BarcodeScannerDialog
          open={scannerOpen}
          onOpenChange={setScannerOpen}
          onScan={handleBarcodeScanned}
        />
      ) : null}
    </div>
  );
}
