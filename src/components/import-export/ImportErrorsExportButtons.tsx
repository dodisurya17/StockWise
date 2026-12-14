'use client';

import { AlertCircle, AlertTriangle, CheckCircle2, Download, Info, Loader2 } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import * as React from 'react';
import { Button } from '@/components/ui/button';
import {
  buildExportUrl,
  isExportBlockedBySystem,
} from '@/components/import-export/DataExportPanel';
import type { MaintenanceState, SystemOperationType } from '@/lib/constants/features';
import { type ExportDownloadOutcome, downloadExport } from '@/lib/import-export/browser-download';
import { EXPORT_MAX_ROWS, type ExportFormat } from '@/lib/import-export/export-format';

export interface ImportErrorsExportButtonsProps {
  jobId: string;
  maintenanceState?: MaintenanceState;
  maintenanceOperation?: SystemOperationType;
}

/**
 * Per-job Import Errors export (Phase 4E): CSV / XLSX of invalid, failed and skipped rows.
 * Matches DataExportPanel system-state rules: remains available during ordinary maintenance/backup,
 * disables downloads with a localized notice during recovery_required, unavailable status, or an
 * active restore (server-side fail-closed authorization remains enforced independently).
 * The CSV download carries the same complete formula-protection warning as the main export panel.
 */
export function ImportErrorsExportButtons({
  jobId,
  maintenanceState = 'idle',
  maintenanceOperation = null,
}: ImportErrorsExportButtonsProps) {
  const t = useTranslations();
  const locale = useLocale();
  const [busy, setBusy] = React.useState<ExportFormat | null>(null);
  const [outcome, setOutcome] = React.useState<ExportDownloadOutcome | null>(null);

  const blocked = isExportBlockedBySystem(maintenanceState, maintenanceOperation);
  const maintenanceRunning = maintenanceState === 'active' && !blocked;

  const run = async (format: ExportFormat) => {
    if (busy || blocked) {
      return;
    }
    setBusy(format);
    setOutcome(null);
    const result = await downloadExport(
      buildExportUrl({ dataset: 'import_errors', format, locale, jobId }),
      `stockwise_import_errors.${format}`,
    );
    setOutcome(result);
    setBusy(null);
  };

  return (
    <div className="space-y-1" data-testid={`import-errors-export-${jobId}`}>
      {blocked ? (
        <p
          className="text-destructive flex items-start gap-1 text-xs"
          role="alert"
          data-testid={`import-errors-export-unavailable-${jobId}`}
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t('importExport.export.errors.systemUnavailable')}</span>
        </p>
      ) : maintenanceRunning ? (
        <p
          className="text-muted-foreground flex items-start gap-1 text-xs"
          role="status"
          data-testid={`import-errors-export-maintenance-${jobId}`}
        >
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t('importExport.export.maintenanceNotice')}</span>
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {(['xlsx', 'csv'] as const).map((format) => (
          <Button
            key={format}
            type="button"
            variant="outline"
            size="sm"
            disabled={busy !== null || blocked}
            onClick={() => run(format)}
            data-testid={`import-errors-export-${format}-${jobId}`}
          >
            {busy === format ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Download className="h-4 w-4" aria-hidden="true" />
            )}
            <span>
              {t('importExport.export.importErrorsButton', { format: format.toUpperCase() })}
            </span>
          </Button>
        ))}
      </div>
      <p
        className="flex items-start gap-1 text-xs text-amber-900"
        role="note"
        data-testid={`import-errors-csv-warning-${jobId}`}
      >
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{t('importExport.export.csvWarning')}</span>
      </p>
      <div aria-live="polite">
        {outcome?.ok ? (
          <p
            className="flex items-start gap-1 text-xs text-emerald-800"
            data-testid={`import-errors-export-success-${jobId}`}
          >
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="break-all">
              {t('importExport.export.importErrorsDownloaded', {
                count: outcome.rowCount ?? 0,
                filename: outcome.filename,
              })}
              {outcome.truncated
                ? ` ${t('importExport.export.truncatedDescription', {
                    max: (outcome.limit ?? EXPORT_MAX_ROWS).toLocaleString(locale),
                  })}`
                : ''}
            </span>
          </p>
        ) : null}
        {outcome && !outcome.ok ? (
          <p
            className="text-destructive flex items-start gap-1 text-xs"
            role="alert"
            data-testid={`import-errors-export-error-${jobId}`}
          >
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{t.has(outcome.messageKey) ? t(outcome.messageKey) : t('errors.internal')}</span>
          </p>
        ) : null}
      </div>
    </div>
  );
}
