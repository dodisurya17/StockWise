'use client';

import * as React from 'react';
import { RotateCcw } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { FormField } from '@/components/shared/FormField';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { reverseInventoryTransactionAction } from '@/lib/actions/inventory-transactions';
import type { AppLocale } from '@/lib/constants/app';
import { formatCurrency, formatDateTime, formatNumber } from '@/lib/i18n/format';
import { Link, useRouter } from '@/lib/i18n/navigation';

export interface TransactionDetailData {
  id: string;
  transactionNumber: string;
  transactionType: string;
  supplierName: string | null;
  referenceNumber: string | null;
  reasonCode: string | null;
  notes: string | null;
  postedAt: string;
  reversalOf: { id: string; transactionNumber: string } | null;
  reversedBy: { id: string; transactionNumber: string } | null;
  items: {
    id: string;
    productId: string;
    productName: string;
    productSku: string;
    enteredQuantity: number;
    enteredUnitSymbol: string;
    conversionFactorSnapshot: number;
    baseQuantity: number;
    baseUnitSymbol: string;
    movementDirection: number;
    unitCost: number;
  }[];
  movements: {
    id: string;
    productName: string;
    batchNumber: string | null;
    quantityDelta: number;
    unitSymbol: string;
    unitCostSnapshot: number;
    valueDelta: number;
  }[];
  currencyCode: string;
  timezone: string;
}

export function TransactionDetailClient({ data }: { data: TransactionDetailData }) {
  const t = useTranslations();
  const locale = useLocale() as AppLocale;
  const router = useRouter();

  const [reverseOpen, setReverseOpen] = React.useState(false);
  const [reasonCode, setReasonCode] = React.useState('');
  const [notes, setNotes] = React.useState('');
  const [idemKey, setIdemKey] = React.useState(() => crypto.randomUUID());
  const [pending, setPending] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);

  const canReverse = data.transactionType !== 'reversal' && !data.reversedBy;

  async function handleReverse() {
    if (!reasonCode.trim()) {
      setErrorMsg(t('validation.required'));
      return;
    }

    setErrorMsg(null);
    setPending(true);
    try {
      const res = await reverseInventoryTransactionAction({
        original_transaction_id: data.id,
        idempotency_key: idemKey,
        reason_code: reasonCode.trim(),
        notes: notes.trim() || undefined,
      });

      if (!res.ok) {
        // Keep idemKey intact so retrying the same reversal payload stays idempotent.
        setErrorMsg(t(res.messageKey));
        toast.error(t(res.messageKey));
        return;
      }

      toast.success(
        res.data.idempotent_replay
          ? t('transactions.idempotentReplayNotice', { number: res.data.transaction_number })
          : t('history.reverseSuccessToast', { number: res.data.transaction_number }),
      );
      setIdemKey(crypto.randomUUID());
      setReverseOpen(false);
      router.push(`/stock-history/${res.data.transaction_id}`);
      router.refresh();
    } catch {
      setErrorMsg(t('errors.internal'));
      toast.error(t('errors.internal'));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="space-y-6">
      {data.reversedBy ? (
        <Alert variant="warning">
          <AlertDescription>
            <Link href={`/stock-history/${data.reversedBy.id}`} className="font-medium underline">
              {t('history.reversedByLink', { number: data.reversedBy.transactionNumber })}
            </Link>
          </AlertDescription>
        </Alert>
      ) : null}

      {data.reversalOf ? (
        <Alert variant="info">
          <AlertDescription>
            <Link href={`/stock-history/${data.reversalOf.id}`} className="font-medium underline">
              {t('history.reversalOfLink', { number: data.reversalOf.transactionNumber })}
            </Link>
          </AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="font-mono text-base">{data.transactionNumber}</CardTitle>
            <Badge variant={data.transactionType === 'reversal' ? 'warning' : 'info'}>
              {t(`transactions.types.${data.transactionType}`)}
            </Badge>
            <StatusBadge
              tone={data.reversedBy ? 'warning' : 'success'}
              label={data.reversedBy ? t('status.reversed') : t('status.posted')}
            />
          </div>

          {canReverse ? (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={() => {
                setErrorMsg(null);
                setReverseOpen(true);
              }}
            >
              <RotateCcw className="h-4 w-4" aria-hidden="true" />
              <span>{t('history.reverseButton')}</span>
            </Button>
          ) : null}
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-1 gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <dt className="text-muted-foreground text-xs">{t('history.postedAt')}</dt>
              <dd className="text-foreground font-medium">
                {formatDateTime(data.postedAt, { locale, timeZone: data.timezone })}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground text-xs">{t('transactions.referenceNumber')}</dt>
              <dd className="text-foreground font-medium">{data.referenceNumber ?? '—'}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground text-xs">{t('transactions.supplier')}</dt>
              <dd className="text-foreground font-medium">{data.supplierName ?? '—'}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground text-xs">{t('transactions.reasonCode')}</dt>
              <dd className="text-foreground font-medium">{data.reasonCode ?? '—'}</dd>
            </div>
            {data.notes ? (
              <div className="sm:col-span-2 lg:col-span-4">
                <dt className="text-muted-foreground text-xs">{t('common.notes')}</dt>
                <dd className="text-foreground">{data.notes}</dd>
              </div>
            ) : null}
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('transactions.lineItems')}</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('transactions.product')}</TableHead>
                <TableHead className="text-right">{t('transactions.quantity')}</TableHead>
                <TableHead className="text-right">{t('products.baseUnit')}</TableHead>
                <TableHead className="text-right">{t('history.unitCostSnapshot')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.items.map((item) => (
                <TableRow key={item.id}>
                  <TableCell>
                    <Link
                      href={`/products/${item.productId}`}
                      className="text-foreground font-medium hover:underline"
                    >
                      {item.productName}
                    </Link>
                    <p className="text-muted-foreground font-mono text-xs">{item.productSku}</p>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {item.movementDirection > 0 ? '+' : '-'}
                    {formatNumber(item.enteredQuantity, locale, { maximumFractionDigits: 4 })}{' '}
                    {item.enteredUnitSymbol}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatNumber(item.baseQuantity, locale, { maximumFractionDigits: 4 })}{' '}
                    {item.baseUnitSymbol}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatCurrency(item.unitCost, { locale, currency: data.currencyCode })}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('history.allocationsTitle')}</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('transactions.product')}</TableHead>
                <TableHead>{t('transactions.batchNumber')}</TableHead>
                <TableHead className="text-right">{t('history.quantityDelta')}</TableHead>
                <TableHead className="text-right">{t('history.unitCostSnapshot')}</TableHead>
                <TableHead className="text-right">{t('history.valueDelta')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.movements.map((mv) => (
                <TableRow key={mv.id}>
                  <TableCell className="font-medium">{mv.productName}</TableCell>
                  <TableCell className="font-mono text-xs">{mv.batchNumber ?? '—'}</TableCell>
                  <TableCell
                    className={`text-right font-medium tabular-nums ${
                      mv.quantityDelta >= 0 ? 'text-emerald-700' : 'text-red-700'
                    }`}
                  >
                    {mv.quantityDelta >= 0 ? '+' : ''}
                    {formatNumber(mv.quantityDelta, locale, { maximumFractionDigits: 4 })}{' '}
                    {mv.unitSymbol}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatCurrency(mv.unitCostSnapshot, { locale, currency: data.currencyCode })}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatCurrency(mv.valueDelta, { locale, currency: data.currencyCode })}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={reverseOpen}
        onOpenChange={setReverseOpen}
        title={t('history.reverseDialogTitle')}
        description={t('history.reverseDialogDescription')}
        confirmLabel={t('history.reverseButton')}
        cancelLabel={t('common.cancel')}
        destructive
        pending={pending}
        confirmDisabled={!reasonCode.trim()}
        onConfirm={handleReverse}
      >
        <div className="space-y-3 py-1">
          {errorMsg ? (
            <Alert variant="destructive">
              <AlertDescription>{errorMsg}</AlertDescription>
            </Alert>
          ) : null}
          <FormField id="rev-reason" label={t('history.reverseReasonLabel')} required>
            <Input
              id="rev-reason"
              value={reasonCode}
              onChange={(e) => {
                setReasonCode(e.target.value);
                setIdemKey(crypto.randomUUID());
              }}
              placeholder={t('history.reverseReasonPlaceholder')}
              disabled={pending}
            />
          </FormField>
          <FormField id="rev-notes" label={t('common.notes')}>
            <Textarea
              id="rev-notes"
              value={notes}
              onChange={(e) => {
                setNotes(e.target.value);
                setIdemKey(crypto.randomUUID());
              }}
              disabled={pending}
            />
          </FormField>
        </div>
      </ConfirmDialog>
    </div>
  );
}
