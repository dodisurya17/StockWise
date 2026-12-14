'use client';

import { AlertCircle, AlertTriangle, CheckCircle2, Download, Info, Loader2 } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import * as React from 'react';
import { FormField } from '@/components/shared/FormField';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { MaintenanceState, SystemOperationType } from '@/lib/constants/features';
import { type ExportDownloadOutcome, downloadExport } from '@/lib/import-export/browser-download';
import {
  EXPORT_ARCHIVED_FILTER_DATASETS,
  EXPORT_DATE_RANGE_DATASETS,
  EXPORT_FORMATS,
  EXPORT_MAX_ROWS,
  EXPORT_SNAPSHOT_DATASETS,
  type ExportFormat,
  type ExportSnapshotDataset,
} from '@/lib/import-export/export-format';
import { cn } from '@/lib/utils/cn';

export interface DataExportPanelProps {
  maintenanceState: MaintenanceState;
  maintenanceOperation: SystemOperationType;
  expiryTrackingEnabled: boolean;
}

/** Whether exports are blocked by system state (Owner decision: active backup/maintenance is OK). */
export function isExportBlockedBySystem(
  state: MaintenanceState,
  operation: SystemOperationType,
): boolean {
  return (
    state === 'recovery_required' ||
    state === 'unavailable' ||
    (state === 'active' && operation === 'restore')
  );
}

export function buildExportUrl(params: {
  dataset: string;
  format: ExportFormat;
  locale: string;
  from?: string;
  to?: string;
  includeArchived?: boolean;
  jobId?: string;
}): string {
  const search = new URLSearchParams({ format: params.format, locale: params.locale });
  if (params.from) {
    search.set('from', params.from);
  }
  if (params.to) {
    search.set('to', params.to);
  }
  if (params.includeArchived) {
    search.set('includeArchived', 'true');
  }
  if (params.jobId) {
    search.set('jobId', params.jobId);
  }
  return `/api/exports/${encodeURIComponent(params.dataset)}?${search.toString()}`;
}

type ExportUiState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | {
      kind: 'done';
      dataset: ExportSnapshotDataset;
      format: ExportFormat;
      outcome: ExportDownloadOutcome;
    };

export function DataExportPanel({
  maintenanceState,
  maintenanceOperation,
  expiryTrackingEnabled,
}: DataExportPanelProps) {
  const t = useTranslations();
  const locale = useLocale();
  const datasets = React.useMemo(
    () => EXPORT_SNAPSHOT_DATASETS.filter((d) => d !== 'expiry' || expiryTrackingEnabled),
    [expiryTrackingEnabled],
  );
  const [dataset, setDataset] = React.useState<ExportSnapshotDataset>('products');
  const [format, setFormat] = React.useState<ExportFormat>('xlsx');
  const [from, setFrom] = React.useState('');
  const [to, setTo] = React.useState('');
  const [includeArchived, setIncludeArchived] = React.useState(false);
  const [state, setState] = React.useState<ExportUiState>({ kind: 'idle' });

  const blocked = isExportBlockedBySystem(maintenanceState, maintenanceOperation);
  const maintenanceRunning = maintenanceState === 'active' && !blocked;
  const usesRange = EXPORT_DATE_RANGE_DATASETS.includes(dataset);
  const usesArchived = EXPORT_ARCHIVED_FILTER_DATASETS.includes(dataset);
  const rangeInvalid = usesRange && from !== '' && to !== '' && from > to;
  const loading = state.kind === 'loading';

  const resetResult = () => setState({ kind: 'idle' });

  const onExport = async () => {
    if (blocked || loading || rangeInvalid) {
      return;
    }
    setState({ kind: 'loading' });
    const url = buildExportUrl({
      dataset,
      format,
      locale,
      from: usesRange ? from : undefined,
      to: usesRange ? to : undefined,
      includeArchived: usesArchived ? includeArchived : undefined,
    });
    const outcome = await downloadExport(url, `stockwise_${dataset}.${format}`);
    setState({ kind: 'done', dataset, format, outcome });
  };

  const errorMessage = (key: string) => (t.has(key) ? t(key) : t('errors.internal'));

  return (
    <Card data-testid="export-panel">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Download className="h-4 w-4" aria-hidden="true" />
          <span>{t('importExport.export.title')}</span>
        </CardTitle>
        <CardDescription>{t('importExport.export.description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {blocked ? (
          <Alert variant="destructive" role="alert" data-testid="export-unavailable">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <AlertDescription>{t('importExport.export.errors.systemUnavailable')}</AlertDescription>
          </Alert>
        ) : maintenanceRunning ? (
          <Alert variant="info" role="status" data-testid="export-maintenance-notice">
            <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <AlertDescription>{t('importExport.export.maintenanceNotice')}</AlertDescription>
          </Alert>
        ) : null}

        <fieldset className="space-y-2" disabled={loading || blocked}>
          <legend className="text-sm font-medium">{t('importExport.export.datasetLegend')}</legend>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {datasets.map((d) => {
              const selected = dataset === d;
              return (
                <label
                  key={d}
                  className={cn(
                    'border-border bg-card focus-within:ring-ring flex cursor-pointer gap-3 rounded-lg border p-3 text-sm transition-colors focus-within:ring-2',
                    selected && 'border-primary bg-primary/5',
                  )}
                >
                  <input
                    type="radio"
                    name="export-dataset"
                    value={d}
                    checked={selected}
                    onChange={() => {
                      setDataset(d);
                      resetResult();
                    }}
                    className="mt-1 h-4 w-4 shrink-0"
                    data-testid={`export-dataset-${d}`}
                  />
                  <span className="min-w-0 space-y-1">
                    <span className="block font-medium">
                      {t(`importExport.export.datasets.${d}.title`)}
                    </span>
                    <span className="text-muted-foreground block text-xs">
                      {t(`importExport.export.datasets.${d}.description`)}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>

        <fieldset className="space-y-2" disabled={loading || blocked}>
          <legend className="text-sm font-medium">{t('importExport.export.formatLegend')}</legend>
          <div className="flex flex-col gap-2 sm:flex-row">
            {[...EXPORT_FORMATS].reverse().map((f) => (
              <label
                key={f}
                className={cn(
                  'border-border bg-card focus-within:ring-ring flex flex-1 cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm focus-within:ring-2',
                  format === f && 'border-primary bg-primary/5',
                )}
              >
                <input
                  type="radio"
                  name="export-format"
                  value={f}
                  checked={format === f}
                  onChange={() => {
                    setFormat(f);
                    resetResult();
                  }}
                  className="mt-1 h-4 w-4 shrink-0"
                  data-testid={`export-format-${f}`}
                />
                <span className="min-w-0 space-y-1">
                  <span className="block font-medium">
                    {t(`importExport.export.formats.${f}.title`)}
                  </span>
                  <span className="text-muted-foreground block text-xs">
                    {t(`importExport.export.formats.${f}.description`)}
                  </span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        {format === 'csv' ? (
          <Alert variant="warning" role="note" data-testid="export-csv-warning">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <AlertDescription>{t('importExport.export.csvWarning')}</AlertDescription>
          </Alert>
        ) : null}

        {usesRange ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FormField id="export-from" label={t('importExport.export.fromLabel')}>
              <Input
                id="export-from"
                type="date"
                value={from}
                max={to || undefined}
                disabled={loading || blocked}
                onChange={(e) => {
                  setFrom(e.target.value);
                  resetResult();
                }}
                data-testid="export-from"
              />
            </FormField>
            <FormField
              id="export-to"
              label={t('importExport.export.toLabel')}
              error={rangeInvalid ? t('importExport.export.rangeInvalid') : undefined}
            >
              <Input
                id="export-to"
                type="date"
                value={to}
                min={from || undefined}
                disabled={loading || blocked}
                onChange={(e) => {
                  setTo(e.target.value);
                  resetResult();
                }}
                data-testid="export-to"
              />
            </FormField>
            <p className="text-muted-foreground text-xs sm:col-span-2">
              {t('importExport.export.rangeHint')}
            </p>
          </div>
        ) : null}

        {usesArchived ? (
          <div className="flex items-center gap-2">
            <Checkbox
              id="export-include-archived"
              checked={includeArchived}
              disabled={loading || blocked}
              onChange={(e) => {
                setIncludeArchived(e.target.checked);
                resetResult();
              }}
              data-testid="export-include-archived"
            />
            <Label htmlFor="export-include-archived" className="text-sm font-normal">
              {t(
                dataset === 'current_stock'
                  ? 'importExport.export.includeArchivedWithStock'
                  : 'importExport.export.includeArchived',
              )}
            </Label>
          </div>
        ) : null}

        <p className="text-muted-foreground text-xs" data-testid="export-limit-note">
          {t('importExport.export.limitNote', { max: EXPORT_MAX_ROWS.toLocaleString(locale) })}
        </p>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Button
            type="button"
            onClick={onExport}
            disabled={blocked || loading || rangeInvalid}
            data-testid="export-download"
            className="w-full sm:w-auto"
          >
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Download className="h-4 w-4" aria-hidden="true" />
            )}
            <span>
              {loading ? t('importExport.export.preparing') : t('importExport.export.download')}
            </span>
          </Button>
        </div>

        <div aria-live="polite" className="space-y-3">
          {state.kind === 'done' && state.outcome.ok ? (
            <>
              <Alert variant="success" role="status" data-testid="export-success">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <div className="min-w-0">
                  <AlertTitle>{t('importExport.export.successTitle')}</AlertTitle>
                  <AlertDescription className="break-words">
                    {t('importExport.export.successDescription', {
                      dataset: t(`importExport.export.datasets.${state.dataset}.title`),
                      format: state.format.toUpperCase(),
                      count: state.outcome.rowCount ?? 0,
                      filename: state.outcome.filename,
                    })}
                  </AlertDescription>
                  <p className="mt-1 font-mono text-xs break-all" data-testid="export-filename">
                    {state.outcome.filename}
                  </p>
                  <p className="sr-only" data-testid="export-row-count">
                    {state.outcome.rowCount ?? 0}
                  </p>
                </div>
              </Alert>
              {state.outcome.truncated ? (
                <Alert variant="warning" role="alert" data-testid="export-truncated">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <div>
                    <AlertTitle>{t('importExport.export.truncatedTitle')}</AlertTitle>
                    <AlertDescription>
                      {t('importExport.export.truncatedDescription', {
                        max: (state.outcome.limit ?? EXPORT_MAX_ROWS).toLocaleString(locale),
                      })}
                    </AlertDescription>
                  </div>
                </Alert>
              ) : null}
              {state.outcome.jsonOnlyBarcodes > 0 ? (
                <Alert variant="info" role="note" data-testid="export-json-only-barcodes">
                  <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <AlertDescription>
                    {t('importExport.export.jsonOnlyBarcodes', {
                      count: state.outcome.jsonOnlyBarcodes,
                    })}
                  </AlertDescription>
                </Alert>
              ) : null}
            </>
          ) : null}
          {state.kind === 'done' && !state.outcome.ok ? (
            <Alert variant="destructive" role="alert" data-testid="export-error">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div>
                <AlertTitle>{t('importExport.export.failedTitle')}</AlertTitle>
                <AlertDescription>{errorMessage(state.outcome.messageKey)}</AlertDescription>
              </div>
            </Alert>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
