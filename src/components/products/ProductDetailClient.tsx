'use client';

import * as React from 'react';
import {
  Archive,
  ArchiveRestore,
  ArrowDownToLine,
  ArrowUpFromLine,
  Loader2,
  Package,
  Pencil,
  Plus,
  ScanBarcode,
  SlidersHorizontal,
  Star,
  Trash2,
} from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { BarcodeScannerDialog } from '@/components/barcode/BarcodeScannerDialog';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { FormField } from '@/components/shared/FormField';
import { StatCard } from '@/components/shared/StatCard';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { createAndPostInventoryTransactionAction } from '@/lib/actions/inventory-transactions';
import {
  addProductBarcodeAction,
  classifyLegacyBarcodeAction,
  addProductConversionAction,
  deleteProductBarcodeAction,
  deleteProductConversionAction,
  setPrimaryBarcodeAction,
  setProductActiveAction,
} from '@/lib/actions/products';
import {
  BARCODE_SYMBOLOGY_LABELS,
  type StoredBarcodeSymbology,
  type SupportedBarcodeFormat,
  computeBarcodeCanonicalKey,
  getAuthoritativeSymbology,
  getIdentityCandidates,
  validateBarcodeFormat,
} from '@/lib/barcode/barcode-utils';
import type { AppLocale } from '@/lib/constants/app';
import { formatCurrency, formatDate, formatDateTime, formatNumber } from '@/lib/i18n/format';
import { Link, useRouter } from '@/lib/i18n/navigation';

export interface ProductDetailProps {
  product: {
    id: string;
    sku: string;
    name: string;
    categoryName: string | null;
    baseUnitId: string;
    baseUnitName: string;
    baseUnitSymbol: string;
    baseUnitDimension: string;
    baseUnitAllowsDecimal: boolean;
    description: string | null;
    purchasePrice: number;
    sellingPrice: number;
    minStockLevel: number;
    tracksExpiry: boolean;
    isActive: boolean;
    imageUrl: string | null;
    quantityOnHand: number;
    averageUnitCost: number;
    totalValue: number;
    stockStatus: 'in_stock' | 'low_stock' | 'out_of_stock';
    hasOpeningStock: boolean;
  };
  barcodes: {
    id: string;
    barcode: string;
    symbology?: StoredBarcodeSymbology;
    canonicalKey?: string;
    isPrimary: boolean;
  }[];
  conversions: {
    id: string;
    fromUnitId: string;
    fromUnitName: string;
    fromUnitSymbol: string;
    conversionFactor: number;
  }[];
  compatibleUnits: { id: string; name: string; symbol: string }[];
  batches: {
    batchId: string;
    batchNumber: string;
    expiryDate: string | null;
    quantityOnHand: number;
  }[];
  recentMovements: {
    id: string;
    transactionId: string;
    transactionNumber: string;
    transactionType: string;
    quantityDelta: number;
    unitCostSnapshot: number;
    valueDelta: number;
    batchNumber: string | null;
    createdAt: string;
  }[];
  currencyCode: string;
  timezone: string;
  highlightedBatchId?: string;
  barcodeScannerEnabled?: boolean;
}

export function ProductDetailClient({
  product,
  barcodes,
  conversions,
  compatibleUnits,
  batches,
  recentMovements,
  currencyCode,
  timezone,
  highlightedBatchId,
  barcodeScannerEnabled = false,
}: ProductDetailProps) {
  const t = useTranslations();
  const locale = useLocale() as AppLocale;
  const router = useRouter();

  const [archiveOpen, setArchiveOpen] = React.useState(false);
  const [openingOpen, setOpeningOpen] = React.useState(false);
  const [barcodeScannerOpen, setBarcodeScannerOpen] = React.useState(false);
  const [pending, setPending] = React.useState(false);

  // Barcode form
  const [newBarcode, setNewBarcode] = React.useState('');
  const [newBarcodeSymbology, setNewBarcodeSymbology] = React.useState<'' | SupportedBarcodeFormat>(
    '',
  );

  // Scanner-reported symbology is locked: the manual select never overrides it.
  const [symbologyFromScanner, setSymbologyFromScanner] = React.useState(false);
  const [classifyChoice, setClassifyChoice] = React.useState<
    Record<string, '' | SupportedBarcodeFormat>
  >({});

  // Every symbology this payload could legitimately be; more than one requires an explicit choice.
  const newBarcodeOptions = React.useMemo<SupportedBarcodeFormat[]>(() => {
    if (!newBarcode.trim()) {
      return [];
    }
    const validation = validateBarcodeFormat(newBarcode, { source: 'manual' });
    if (!validation.valid || validation.aimIdentifier) {
      return [];
    }
    return getIdentityCandidates(validation.normalized);
  }, [newBarcode]);
  const newBarcodeNeedsSymbology =
    newBarcodeOptions.length > 1 && !(symbologyFromScanner && newBarcodeSymbology);

  // Conversion form
  const [fromUnitId, setFromUnitId] = React.useState(compatibleUnits[0]?.id ?? '');
  const [conversionFactor, setConversionFactor] = React.useState('');

  // Opening stock dialog state (uses UUID idempotency key per attempt)
  const [openingIdemKey, setOpeningIdemKey] = React.useState(() => crypto.randomUUID());
  const [openingQty, setOpeningQty] = React.useState('');
  const [openingCost, setOpeningCost] = React.useState(
    product.purchasePrice > 0 ? String(product.purchasePrice) : '0',
  );
  const [openingBatchNumber, setOpeningBatchNumber] = React.useState('');
  const [openingExpiryDate, setOpeningExpiryDate] = React.useState('');
  const [openingNotes, setOpeningNotes] = React.useState('');

  async function handleToggleArchive() {
    setPending(true);
    const res = await setProductActiveAction(product.id, !product.isActive);
    setPending(false);
    if (!res.ok) {
      toast.error(t(res.messageKey));
      return;
    }
    toast.success(t(res.messageKey ?? 'products.updatedToast'));
    setArchiveOpen(false);
    router.refresh();
  }

  async function handleAddBarcode(event: React.FormEvent) {
    event.preventDefault();
    if (!newBarcode.trim()) return;
    if (newBarcodeNeedsSymbology && !newBarcodeSymbology) {
      toast.error(t('barcode.ambiguousSelectRequired'));
      return;
    }
    setPending(true);
    const res = await addProductBarcodeAction({
      productId: product.id,
      barcode: newBarcode.trim(),
      symbology: newBarcodeSymbology || undefined,
      isPrimary: barcodes.length === 0,
    });
    setPending(false);
    if (!res.ok) {
      const barcodeErr = res.fieldErrors?.barcode?.[0];
      toast.error(t(barcodeErr ?? res.messageKey));
      return;
    }
    setNewBarcode('');
    setNewBarcodeSymbology('');
    toast.success(t('products.barcodeAdded'));
    router.refresh();
  }

  async function handleClassifyBarcode(barcodeId: string) {
    const symbology = classifyChoice[barcodeId];
    if (!symbology) return;
    setPending(true);
    const res = await classifyLegacyBarcodeAction({ barcodeId, symbology });
    setPending(false);
    if (!res.ok) {
      const fieldKey = res.fieldErrors?.symbology?.[0] ?? res.fieldErrors?.barcode?.[0];
      toast.error(t(fieldKey ?? res.messageKey));
      return;
    }
    setClassifyChoice((prev) => ({ ...prev, [barcodeId]: '' }));
    toast.success(t(res.messageKey ?? 'products.updatedToast'));
    router.refresh();
  }

  async function handleSetPrimaryBarcode(barcodeId: string) {
    setPending(true);
    const res = await setPrimaryBarcodeAction(product.id, barcodeId);
    setPending(false);
    if (!res.ok) {
      toast.error(t(res.messageKey));
      return;
    }
    router.refresh();
  }

  async function handleDeleteBarcode(barcodeId: string) {
    setPending(true);
    const res = await deleteProductBarcodeAction(barcodeId);
    setPending(false);
    if (!res.ok) {
      toast.error(t(res.messageKey));
      return;
    }
    toast.success(t('products.barcodeRemoved'));
    router.refresh();
  }

  async function handleAddConversion(event: React.FormEvent) {
    event.preventDefault();
    if (!fromUnitId || !conversionFactor) return;
    setPending(true);
    const res = await addProductConversionAction({
      productId: product.id,
      fromUnitId,
      conversionFactor,
    });
    setPending(false);
    if (!res.ok) {
      toast.error(t(res.messageKey));
      return;
    }
    setConversionFactor('');
    toast.success(t('products.conversionAdded'));
    router.refresh();
  }

  async function handleDeleteConversion(conversionId: string) {
    setPending(true);
    const res = await deleteProductConversionAction(conversionId);
    setPending(false);
    if (!res.ok) {
      toast.error(t(res.messageKey));
      return;
    }
    toast.success(t('products.conversionRemoved'));
    router.refresh();
  }

  async function handlePostOpeningStock(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    try {
      const res = await createAndPostInventoryTransactionAction({
        transaction_type: 'opening_stock',
        idempotency_key: openingIdemKey,
        notes: openingNotes.trim() || undefined,
        items: [
          {
            product_id: product.id,
            entered_quantity: openingQty,
            entered_unit_id: product.baseUnitId,
            unit_cost: openingCost || '0',
            ...(product.tracksExpiry
              ? {
                  batch_number: openingBatchNumber.trim() || undefined,
                  expiry_date: openingExpiryDate || undefined,
                }
              : {}),
          },
        ],
      });

      if (!res.ok) {
        // Keep openingIdemKey intact so retrying the identical payload remains idempotent.
        toast.error(t(res.messageKey));
        return;
      }

      toast.success(
        res.data.idempotent_replay
          ? t('transactions.idempotentReplayNotice', { number: res.data.transaction_number })
          : t('transactions.postedSuccess', { number: res.data.transaction_number }),
      );
      setOpeningOpen(false);
      setOpeningQty('');
      setOpeningBatchNumber('');
      setOpeningExpiryDate('');
      setOpeningNotes('');
      setOpeningIdemKey(crypto.randomUUID());
      router.refresh();
    } catch {
      toast.error(t('errors.internal'));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardContent className="flex flex-col gap-5 p-5 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-4">
            {product.imageUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={product.imageUrl}
                alt={product.name}
                className="border-border h-20 w-20 shrink-0 rounded-lg border object-cover"
              />
            ) : (
              <div className="bg-secondary text-muted-foreground flex h-20 w-20 shrink-0 items-center justify-center rounded-lg">
                <Package className="h-8 w-8" aria-hidden="true" />
              </div>
            )}
            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-muted-foreground font-mono text-xs">{product.sku}</span>
                <StatusBadge
                  tone={
                    product.stockStatus === 'out_of_stock'
                      ? 'danger'
                      : product.stockStatus === 'low_stock'
                        ? 'warning'
                        : 'success'
                  }
                  label={
                    product.stockStatus === 'out_of_stock'
                      ? t('status.outOfStock')
                      : product.stockStatus === 'low_stock'
                        ? t('status.lowStock')
                        : t('status.inStock')
                  }
                />
                {!product.isActive ? (
                  <StatusBadge tone="neutral" label={t('common.archived')} />
                ) : null}
                {product.tracksExpiry ? <Badge variant="info">FEFO / Batch</Badge> : null}
              </div>
              <p className="text-muted-foreground text-sm">
                {product.categoryName ?? t('common.none')} · {product.baseUnitName} (
                {product.baseUnitSymbol})
              </p>
              {product.description ? (
                <p className="text-muted-foreground max-w-2xl text-sm">{product.description}</p>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {product.isActive && !product.hasOpeningStock ? (
              <Button type="button" size="sm" onClick={() => setOpeningOpen(true)}>
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>{t('products.openingStockButton')}</span>
              </Button>
            ) : null}
            <Button variant="outline" size="sm" asChild>
              <Link href={`/products/${product.id}/edit`}>
                <Pencil className="h-4 w-4" aria-hidden="true" />
                <span>{t('common.edit')}</span>
              </Link>
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => setArchiveOpen(true)}>
              {product.isActive ? (
                <>
                  <Archive className="h-4 w-4" aria-hidden="true" />
                  <span>{t('common.archive')}</span>
                </>
              ) : (
                <>
                  <ArchiveRestore className="h-4 w-4" aria-hidden="true" />
                  <span>{t('common.unarchive')}</span>
                </>
              )}
            </Button>
          </div>
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StatCard
          label={t('products.currentStock')}
          value={`${formatNumber(product.quantityOnHand, locale, { maximumFractionDigits: 4 })} ${product.baseUnitSymbol}`}
          helper={`${t('products.minStockLevel')}: ${formatNumber(product.minStockLevel, locale, { maximumFractionDigits: 4 })} ${product.baseUnitSymbol}`}
        />
        <StatCard
          label={t('products.averageCost')}
          value={formatCurrency(product.averageUnitCost, { locale, currency: currencyCode })}
          helper={`${t('products.purchasePrice')}: ${formatCurrency(product.purchasePrice, { locale, currency: currencyCode })}`}
        />
        <StatCard
          label={t('products.totalValue')}
          value={formatCurrency(product.totalValue, { locale, currency: currencyCode })}
          helper={`${t('products.sellingPrice')}: ${formatCurrency(product.sellingPrice, { locale, currency: currencyCode })}`}
        />
      </div>

      {product.isActive ? (
        <div className="flex flex-wrap gap-2">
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
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Barcodes */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('products.barcodesTitle')}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <form onSubmit={handleAddBarcode} className="space-y-2">
              <div className="flex flex-wrap gap-2">
                <Input
                  value={newBarcode}
                  onChange={(e) => {
                    setNewBarcode(e.target.value);
                    setNewBarcodeSymbology('');
                    setSymbologyFromScanner(false);
                  }}
                  placeholder={t('products.barcodePlaceholder')}
                  aria-label={t('products.addBarcode')}
                  disabled={pending}
                  className="min-w-0 flex-1"
                />
                {barcodeScannerEnabled ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={pending}
                    onClick={() => setBarcodeScannerOpen(true)}
                    data-testid="product-detail-scan-barcode"
                    className="h-10 shrink-0"
                  >
                    <ScanBarcode className="h-4 w-4" aria-hidden="true" />
                    <span className="hidden sm:inline">{t('barcode.scanButton')}</span>
                    <span className="sr-only sm:hidden">{t('barcode.scanButton')}</span>
                  </Button>
                ) : null}
                <Button
                  type="submit"
                  size="sm"
                  disabled={
                    pending ||
                    !newBarcode.trim() ||
                    (newBarcodeNeedsSymbology && !newBarcodeSymbology)
                  }
                >
                  {t('common.create')}
                </Button>
              </div>
              {newBarcodeNeedsSymbology ? (
                <Select
                  data-testid="product-detail-barcode-symbology"
                  aria-label={t('barcode.ambiguousFormatLabel')}
                  value={newBarcodeSymbology}
                  onChange={(e) =>
                    setNewBarcodeSymbology(e.target.value as '' | SupportedBarcodeFormat)
                  }
                  disabled={pending}
                  required
                >
                  <option value="">{t('barcode.ambiguousFormatPlaceholder')}</option>
                  {newBarcodeOptions.map((fmt) => (
                    <option key={fmt} value={fmt}>
                      {BARCODE_SYMBOLOGY_LABELS[fmt]}
                    </option>
                  ))}
                </Select>
              ) : null}
            </form>
            {barcodeScannerEnabled ? (
              <BarcodeScannerDialog
                open={barcodeScannerOpen}
                onOpenChange={setBarcodeScannerOpen}
                requireSymbologyChoice
                onScan={(code, metadata) => {
                  const scannedFormat = getAuthoritativeSymbology(metadata);
                  const scannedCanonical =
                    metadata?.canonicalKey ??
                    (scannedFormat ? computeBarcodeCanonicalKey(code, scannedFormat) : null);

                  const isAlreadyAssigned = barcodes.some((bc) => {
                    if (scannedCanonical && bc.canonicalKey) {
                      return bc.canonicalKey === scannedCanonical;
                    }
                    if (scannedFormat && bc.symbology && bc.symbology !== 'UNKNOWN') {
                      const existingCanonical = computeBarcodeCanonicalKey(
                        bc.barcode,
                        bc.symbology,
                      );
                      return existingCanonical === scannedCanonical;
                    }
                    return bc.barcode === code;
                  });

                  if (isAlreadyAssigned) {
                    toast.error(t('barcode.alreadyAssignedToProduct', { barcode: code }));
                    return;
                  }
                  setNewBarcode(code);
                  setNewBarcodeSymbology(scannedFormat ?? '');
                  setSymbologyFromScanner(scannedFormat !== null);
                }}
              />
            ) : null}

            {barcodes.length === 0 ? (
              <p className="text-muted-foreground text-sm">{t('common.none')}</p>
            ) : (
              <ul className="divide-border divide-y rounded-md border">
                {barcodes.map((bc) => (
                  <li
                    key={bc.id}
                    className="flex items-center justify-between gap-2 px-3 py-2 text-sm"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono">{bc.barcode}</span>
                      {bc.symbology && bc.symbology !== 'UNKNOWN' ? (
                        <Badge variant="outline" data-testid="barcode-symbology-badge">
                          {BARCODE_SYMBOLOGY_LABELS[bc.symbology]}
                        </Badge>
                      ) : (
                        <Badge variant="warning" data-testid="barcode-symbology-unknown">
                          {t('barcode.symbologyUnknown')}
                        </Badge>
                      )}
                      {bc.isPrimary ? (
                        <Badge variant="info">{t('products.primaryBadge')}</Badge>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1">
                      {!bc.symbology || bc.symbology === 'UNKNOWN' ? (
                        <>
                          <Select
                            data-testid={`barcode-classify-select-${bc.id}`}
                            aria-label={`${t('barcode.classifyLegacyLabel')}: ${bc.barcode}`}
                            value={classifyChoice[bc.id] ?? ''}
                            onChange={(e) =>
                              setClassifyChoice((prev) => ({
                                ...prev,
                                [bc.id]: e.target.value as '' | SupportedBarcodeFormat,
                              }))
                            }
                            disabled={pending}
                            className="h-8 w-auto text-xs"
                          >
                            <option value="">{t('barcode.ambiguousFormatPlaceholder')}</option>
                            {getIdentityCandidates(bc.barcode).map((fmt) => (
                              <option key={fmt} value={fmt}>
                                {BARCODE_SYMBOLOGY_LABELS[fmt]}
                              </option>
                            ))}
                          </Select>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={pending || !classifyChoice[bc.id]}
                            onClick={() => void handleClassifyBarcode(bc.id)}
                            data-testid={`barcode-classify-apply-${bc.id}`}
                          >
                            {t('barcode.classifyLegacyAction')}
                          </Button>
                        </>
                      ) : null}
                      {!bc.isPrimary ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={pending}
                          onClick={() => void handleSetPrimaryBarcode(bc.id)}
                          title={t('products.setPrimary')}
                          aria-label={`${t('products.setPrimary')}: ${bc.barcode}`}
                        >
                          <Star className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={pending}
                        onClick={() => void handleDeleteBarcode(bc.id)}
                        aria-label={`${t('common.delete')} ${bc.barcode}`}
                        className="text-destructive hover:text-destructive"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span className="sr-only">{t('common.delete')}</span>
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        {/* Unit Conversions */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('products.conversionsTitle')}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {compatibleUnits.length > 0 ? (
              <form
                onSubmit={handleAddConversion}
                className="grid grid-cols-1 gap-2 sm:grid-cols-3"
              >
                <Select
                  value={fromUnitId}
                  onChange={(e) => setFromUnitId(e.target.value)}
                  aria-label={t('products.fromUnit')}
                  disabled={pending}
                >
                  {compatibleUnits.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name} ({u.symbol})
                    </option>
                  ))}
                </Select>
                <Input
                  type="number"
                  min="0.000001"
                  step="0.000001"
                  value={conversionFactor}
                  onChange={(e) => setConversionFactor(e.target.value)}
                  placeholder={t('products.conversionFactor')}
                  aria-label={t('products.conversionFactor')}
                  disabled={pending}
                />
                <Button
                  type="submit"
                  size="sm"
                  disabled={pending || !fromUnitId || !conversionFactor}
                >
                  {t('products.addConversion')}
                </Button>
              </form>
            ) : null}

            {conversions.length === 0 ? (
              <p className="text-muted-foreground text-sm">{t('products.noConversions')}</p>
            ) : (
              <ul className="divide-border divide-y rounded-md border">
                {conversions.map((conv) => (
                  <li
                    key={conv.id}
                    className="flex items-center justify-between gap-2 px-3 py-2 text-sm"
                  >
                    <span className="tabular-nums">
                      {t('products.conversionPreview', {
                        from: `${conv.fromUnitName} (${conv.fromUnitSymbol})`,
                        factor: formatNumber(conv.conversionFactor, locale, {
                          maximumFractionDigits: 6,
                        }),
                        base: product.baseUnitSymbol,
                      })}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      onClick={() => void handleDeleteConversion(conv.id)}
                      aria-label={`${t('common.delete')} ${conv.fromUnitName}`}
                      className="text-destructive hover:text-destructive"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span className="sr-only">{t('common.delete')}</span>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>

      {product.tracksExpiry ? (
        <Card id="batches">
          <CardHeader>
            <CardTitle className="text-base">{t('products.batchesTitle')}</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            {batches.length === 0 ? (
              <p className="text-muted-foreground p-5 text-sm">{t('products.noBatches')}</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('transactions.batchNumber')}</TableHead>
                    <TableHead>{t('transactions.expiryDate')}</TableHead>
                    <TableHead className="text-right">{t('products.currentStock')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {batches.map((b) => (
                    <TableRow
                      key={b.batchId}
                      className={highlightedBatchId === b.batchId ? 'bg-accent/50' : undefined}
                      data-highlighted={highlightedBatchId === b.batchId ? 'true' : undefined}
                    >
                      <TableCell className="font-mono text-xs">{b.batchNumber}</TableCell>
                      <TableCell>
                        {b.expiryDate
                          ? formatDate(b.expiryDate, { locale, timeZone: timezone })
                          : '—'}
                      </TableCell>
                      <TableCell className="text-right font-medium tabular-nums">
                        {formatNumber(b.quantityOnHand, locale, { maximumFractionDigits: 4 })}{' '}
                        {product.baseUnitSymbol}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('products.recentMovementsTitle')}</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {recentMovements.length === 0 ? (
            <p className="text-muted-foreground p-5 text-sm">{t('history.emptyMovements')}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('history.postedAt')}</TableHead>
                  <TableHead>{t('history.transactionNumber')}</TableHead>
                  <TableHead>{t('history.transactionType')}</TableHead>
                  <TableHead className="text-right">{t('history.quantityDelta')}</TableHead>
                  <TableHead className="text-right">{t('history.valueDelta')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {recentMovements.map((mv) => (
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
                    <TableCell className="text-xs">
                      {t(`transactions.types.${mv.transactionType}`)}
                    </TableCell>
                    <TableCell
                      className={`text-right font-medium tabular-nums ${
                        mv.quantityDelta >= 0 ? 'text-emerald-700' : 'text-red-700'
                      }`}
                    >
                      {mv.quantityDelta >= 0 ? '+' : ''}
                      {formatNumber(mv.quantityDelta, locale, { maximumFractionDigits: 4 })}{' '}
                      {product.baseUnitSymbol}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatCurrency(mv.valueDelta, { locale, currency: currencyCode })}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={archiveOpen}
        onOpenChange={setArchiveOpen}
        title={
          product.isActive ? t('products.archiveConfirmTitle') : t('products.unarchiveConfirmTitle')
        }
        description={
          product.isActive
            ? t('products.archiveConfirmDescription')
            : t('products.unarchiveConfirmDescription')
        }
        confirmLabel={product.isActive ? t('common.archive') : t('common.unarchive')}
        cancelLabel={t('common.cancel')}
        destructive={product.isActive}
        pending={pending}
        onConfirm={handleToggleArchive}
      />

      <Dialog open={openingOpen} onOpenChange={(next) => !pending && setOpeningOpen(next)}>
        <DialogContent closeLabel={t('common.close')}>
          <DialogHeader>
            <DialogTitle>{t('products.openingStockTitle')}</DialogTitle>
            <DialogDescription>{t('products.openingStockDescription')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handlePostOpeningStock} className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <FormField
                id="opening-qty"
                label={`${t('transactions.quantity')} (${product.baseUnitSymbol})`}
                required
              >
                <Input
                  id="opening-qty"
                  type="number"
                  min={product.baseUnitAllowsDecimal ? '0.0001' : '1'}
                  step={product.baseUnitAllowsDecimal ? '0.0001' : '1'}
                  value={openingQty}
                  onChange={(e) => {
                    setOpeningQty(e.target.value);
                    setOpeningIdemKey(crypto.randomUUID());
                  }}
                  required
                  disabled={pending}
                />
              </FormField>

              <FormField id="opening-cost" label={t('transactions.unitCost')} required>
                <Input
                  id="opening-cost"
                  type="number"
                  min="0"
                  step="0.01"
                  value={openingCost}
                  onChange={(e) => {
                    setOpeningCost(e.target.value);
                    setOpeningIdemKey(crypto.randomUUID());
                  }}
                  required
                  disabled={pending}
                />
              </FormField>
            </div>

            {product.tracksExpiry ? (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <FormField id="opening-batch" label={t('transactions.batchNumber')} required>
                  <Input
                    id="opening-batch"
                    value={openingBatchNumber}
                    onChange={(e) => {
                      setOpeningBatchNumber(e.target.value);
                      setOpeningIdemKey(crypto.randomUUID());
                    }}
                    required
                    disabled={pending}
                  />
                </FormField>
                <FormField id="opening-expiry" label={t('transactions.expiryDate')} required>
                  <Input
                    id="opening-expiry"
                    type="date"
                    value={openingExpiryDate}
                    onChange={(e) => {
                      setOpeningExpiryDate(e.target.value);
                      setOpeningIdemKey(crypto.randomUUID());
                    }}
                    required
                    disabled={pending}
                  />
                </FormField>
              </div>
            ) : null}

            <FormField id="opening-notes" label={t('common.notes')}>
              <Input
                id="opening-notes"
                value={openingNotes}
                onChange={(e) => {
                  setOpeningNotes(e.target.value);
                  setOpeningIdemKey(crypto.randomUUID());
                }}
                disabled={pending}
              />
            </FormField>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setOpeningOpen(false)}
                disabled={pending}
              >
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={pending}>
                {pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
                <span>{t('transactions.submitOpeningStock')}</span>
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
