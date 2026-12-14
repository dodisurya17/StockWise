'use client';

import * as React from 'react';
import { AlertCircle, ChevronDown, ChevronUp, History, Loader2 } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ImportErrorsExportButtons } from '@/components/import-export/ImportErrorsExportButtons';
import type { AppLocale } from '@/lib/constants/app';
import type { MaintenanceState, SystemOperationType } from '@/lib/constants/features';
import { formatDateTime } from '@/lib/i18n/format';
import {
  type ImportErrorHistoryResponse,
  type ImportErrorHistoryRow,
  type ImportJobHistoryItem,
  formatImportRowErrorParams,
} from '@/lib/import-export/errors';
import type { ImportJobStatus } from '@/lib/import-export/limits';

export interface ImportHistoryPanelProps {
  jobs: ImportJobHistoryItem[];
  timezone: string;
  readOnlyNotice?: boolean;
  /** Phase 4E: show per-job Import Errors CSV/XLSX export (requires `import_export`). */
  errorExportEnabled?: boolean;
  maintenanceState?: MaintenanceState;
  maintenanceOperation?: SystemOperationType;
}

function statusTone(
  status: ImportJobStatus,
): 'success' | 'warning' | 'danger' | 'info' | 'neutral' {
  switch (status) {
    case 'completed':
      return 'success';
    case 'completed_with_errors':
      return 'warning';
    case 'failed':
      return 'danger';
    case 'processing':
    case 'validated':
    case 'staging':
    case 'uploaded':
      return 'info';
    case 'cancelled':
    case 'expired':
      return 'neutral';
  }
}

interface PostedTransactionSummary {
  number: string;
  sku: string;
  rows: number;
}

/** Groups processed Opening Stock rows by their posted inventory transaction (one per product group). */
function summarizePostedTransactions(rows: ImportErrorHistoryRow[]): PostedTransactionSummary[] {
  const byNumber = new Map<string, PostedTransactionSummary>();
  for (const row of rows) {
    if (row.validationStatus !== 'processed' || !row.createdTransactionNumber) continue;
    const existing = byNumber.get(row.createdTransactionNumber);
    if (existing) {
      existing.rows += 1;
    } else {
      byNumber.set(row.createdTransactionNumber, {
        number: row.createdTransactionNumber,
        sku: row.targetProductSku ?? '',
        rows: 1,
      });
    }
  }
  return [...byNumber.values()];
}

/**
 * Read-only Import Job & Error History panel (Phase 4B, Owner Decision A.4).
 * Uses `GET /api/imports/[jobId]/errors` with keyset pagination (`afterRowNumber`),
 * remaining available to the Owner even when `import_export` is disabled or during maintenance.
 * Contains strictly zero upload, processing, retry, or cancel controls.
 */
export function ImportHistoryPanel({
  jobs,
  timezone,
  readOnlyNotice = false,
  errorExportEnabled = false,
  maintenanceState = 'idle',
  maintenanceOperation = null,
}: ImportHistoryPanelProps) {
  const t = useTranslations();
  const locale = useLocale() as AppLocale;

  const [expandedJobId, setExpandedJobId] = React.useState<string | null>(null);
  const [rowsByJob, setRowsByJob] = React.useState<Record<string, ImportErrorHistoryRow[]>>({});
  const [metaByJob, setMetaByJob] = React.useState<
    Record<string, { totalMatching: number; hasMore: boolean; nextAfterRowNumber: number | null }>
  >({});
  const [loadingJobId, setLoadingJobId] = React.useState<string | null>(null);
  const [errorByJob, setErrorByJob] = React.useState<Record<string, string | null>>({});

  async function fetchErrorPage(
    jobId: string,
    afterRowNumber: number,
    append: boolean,
    includePosted: boolean,
  ) {
    setLoadingJobId(jobId);
    setErrorByJob((prev) => ({ ...prev, [jobId]: null }));

    try {
      const params = new URLSearchParams({
        afterRowNumber: String(afterRowNumber),
        limit: '50',
        // Opening Stock (Phase 4D): processed rows carry the posted inventory transaction number.
        status: includePosted ? 'invalid,failed,skipped,processed' : 'invalid,failed,skipped',
      });
      const response = await fetch(`/api/imports/${jobId}/errors?${params.toString()}`, {
        method: 'GET',
        cache: 'no-store',
      });
      const body = (await response.json()) as
        { ok: true; data: ImportErrorHistoryResponse } | { ok: false; messageKey?: string };

      if (!response.ok || !body.ok) {
        const key = !body.ok && body.messageKey ? body.messageKey : 'errors.internal';
        setErrorByJob((prev) => ({ ...prev, [jobId]: t(key) }));
        return;
      }

      setRowsByJob((prev) => ({
        ...prev,
        [jobId]: append ? [...(prev[jobId] ?? []), ...body.data.rows] : body.data.rows,
      }));
      setMetaByJob((prev) => ({
        ...prev,
        [jobId]: {
          totalMatching: body.data.totalMatching,
          hasMore: body.data.hasMore,
          nextAfterRowNumber: body.data.nextAfterRowNumber,
        },
      }));
    } catch {
      setErrorByJob((prev) => ({ ...prev, [jobId]: t('errors.internal') }));
    } finally {
      setLoadingJobId(null);
    }
  }

  function handleToggleJob(job: ImportJobHistoryItem) {
    if (expandedJobId === job.id) {
      setExpandedJobId(null);
      return;
    }
    setExpandedJobId(job.id);
    if (!rowsByJob[job.id]) {
      void fetchErrorPage(job.id, 0, false, job.importType === 'opening_stock');
    }
  }

  if (jobs.length === 0) {
    return null;
  }

  return (
    <Card data-testid="import-history-panel">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <History className="text-primary h-4 w-4" aria-hidden="true" />
          <span>{t('importExport.history.title')}</span>
        </CardTitle>
        <CardDescription>
          {readOnlyNotice
            ? t('importExport.history.readOnlyDescription')
            : t('importExport.history.description')}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {jobs.map((job) => {
          const isExpanded = expandedJobId === job.id;
          const isLoading = loadingJobId === job.id;
          const loadedRows = rowsByJob[job.id] ?? [];
          const rows = loadedRows.filter((row) => row.validationStatus !== 'processed');
          const postedTransactions = summarizePostedTransactions(loadedRows);
          const meta = metaByJob[job.id];
          const loadError = errorByJob[job.id];

          return (
            <div
              key={job.id}
              data-testid={`import-history-job-${job.id}`}
              className="border-border rounded-lg border p-4"
            >
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-foreground text-sm font-medium break-all">
                      {job.originalFilename}
                    </p>
                    <StatusBadge
                      tone={statusTone(job.status)}
                      label={t(`importExport.statuses.${job.status}`)}
                    />
                  </div>
                  <p className="text-muted-foreground text-xs">
                    {t(`importExport.types.${job.importType}.title`)} ·{' '}
                    {job.fileFormat.toUpperCase()} ·{' '}
                    {formatDateTime(job.createdAt, { locale, timeZone: timezone })}
                  </p>
                  <p className="text-muted-foreground text-xs tabular-nums">
                    {t('importExport.history.countsSummary', {
                      total: job.totalRows,
                      succeeded: job.succeededRows,
                      skipped: job.skippedRows,
                      failed: job.invalidRows + job.failedRows,
                    })}
                  </p>
                </div>

                <div className="shrink-0">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => handleToggleJob(job)}
                    aria-expanded={isExpanded}
                    data-testid={`import-history-toggle-${job.id}`}
                  >
                    {isExpanded ? (
                      <ChevronUp className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="h-4 w-4" aria-hidden="true" />
                    )}
                    <span>{t('importExport.history.viewErrors')}</span>
                  </Button>
                </div>
              </div>

              {errorExportEnabled && job.invalidRows + job.failedRows + job.skippedRows > 0 ? (
                <div className="mt-3">
                  <ImportErrorsExportButtons
                    jobId={job.id}
                    maintenanceState={maintenanceState}
                    maintenanceOperation={maintenanceOperation}
                  />
                </div>
              ) : null}

              {isExpanded ? (
                <div
                  className="border-border mt-4 space-y-3 border-t pt-3"
                  data-testid={`import-history-details-${job.id}`}
                >
                  {loadError ? (
                    <Alert variant="destructive" role="alert">
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                      <AlertDescription>{loadError}</AlertDescription>
                    </Alert>
                  ) : null}

                  {postedTransactions.length > 0 ? (
                    <div data-testid={`import-history-transactions-${job.id}`}>
                      <p className="text-foreground text-xs font-medium">
                        {t('importExport.history.postedTransactions')}
                      </p>
                      <ul className="mt-1 space-y-1">
                        {postedTransactions.map((tx) => (
                          <li
                            key={tx.number}
                            className="text-muted-foreground font-mono text-xs break-all"
                          >
                            {t('importExport.workflow.postedTransactionItem', {
                              number: tx.number,
                              sku: tx.sku,
                              rows: tx.rows,
                            })}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {isLoading && loadedRows.length === 0 ? (
                    <div className="text-muted-foreground flex items-center gap-2 text-xs">
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      <span>{t('states.loading')}</span>
                    </div>
                  ) : null}

                  {!isLoading && !loadError && rows.length === 0 ? (
                    <p className="text-muted-foreground text-xs">
                      {t('importExport.history.noRowErrors')}
                    </p>
                  ) : null}

                  {rows.length > 0 ? (
                    <ul className="space-y-2">
                      {rows.map((row) => (
                        <li key={row.id} className="bg-secondary/40 rounded-md px-3 py-2 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-mono font-medium">
                              {t('importExport.history.rowNumber', { row: row.rowNumber })}
                            </span>
                            <StatusBadge
                              tone={row.validationStatus === 'skipped' ? 'neutral' : 'danger'}
                              label={row.validationStatus}
                            />
                          </div>
                          {row.errors.length > 0 ? (
                            <ul className="text-muted-foreground mt-1 list-disc space-y-0.5 pl-4">
                              {row.errors.map((err, idx) => {
                                const params = formatImportRowErrorParams(err.params);
                                let localized: string | null = null;
                                if (err.message_key && t.has(err.message_key)) {
                                  try {
                                    localized = t(err.message_key, params);
                                  } catch {
                                    localized = null;
                                  }
                                }
                                return (
                                  <li key={`${row.id}-${err.code}-${idx}`} className="break-words">
                                    {localized ? <span>{localized} </span> : null}
                                    <span className="font-mono text-[11px]">{err.code}</span>
                                    {err.field ? <span> ({err.field})</span> : null}
                                  </li>
                                );
                              })}
                            </ul>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}

                  {meta?.hasMore && meta.nextAfterRowNumber !== null ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isLoading}
                      onClick={() =>
                        void fetchErrorPage(
                          job.id,
                          meta.nextAfterRowNumber ?? 0,
                          true,
                          job.importType === 'opening_stock',
                        )
                      }
                      data-testid={`import-history-load-more-${job.id}`}
                    >
                      {isLoading ? (
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      ) : null}
                      <span>{t('importExport.history.loadMore')}</span>
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
