'use client';

import * as React from 'react';
import { AlertCircle, ChevronDown, ChevronUp, History, Loader2 } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import type { AppLocale } from '@/lib/constants/app';
import { formatDateTime } from '@/lib/i18n/format';
import type {
  ImportErrorHistoryResponse,
  ImportErrorHistoryRow,
  ImportJobHistoryItem,
} from '@/lib/import-export/errors';
import type { ImportJobStatus } from '@/lib/import-export/limits';

export interface ImportHistoryPanelProps {
  jobs: ImportJobHistoryItem[];
  timezone: string;
  readOnlyNotice?: boolean;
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

  async function fetchErrorPage(jobId: string, afterRowNumber: number, append: boolean) {
    setLoadingJobId(jobId);
    setErrorByJob((prev) => ({ ...prev, [jobId]: null }));

    try {
      const params = new URLSearchParams({
        afterRowNumber: String(afterRowNumber),
        limit: '50',
        status: 'invalid,failed,skipped',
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

  function handleToggleJob(jobId: string) {
    if (expandedJobId === jobId) {
      setExpandedJobId(null);
      return;
    }
    setExpandedJobId(jobId);
    if (!rowsByJob[jobId]) {
      void fetchErrorPage(jobId, 0, false);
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
          const rows = rowsByJob[job.id] ?? [];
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
                    onClick={() => handleToggleJob(job.id)}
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

                  {isLoading && rows.length === 0 ? (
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
                                const params: Record<string, string | number> = {
                                  value: '',
                                  sku: '',
                                  barcode: '',
                                  firstRow: '',
                                  max: '',
                                };
                                if (err.params && typeof err.params === 'object') {
                                  for (const [k, v] of Object.entries(err.params)) {
                                    if (typeof v === 'string' || typeof v === 'number') {
                                      params[k] = v;
                                    }
                                  }
                                }
                                const localized =
                                  err.message_key && t.has(err.message_key)
                                    ? t(err.message_key, params)
                                    : null;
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
                        void fetchErrorPage(job.id, meta.nextAfterRowNumber ?? 0, true)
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
