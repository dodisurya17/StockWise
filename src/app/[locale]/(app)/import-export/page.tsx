import { Lock } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { DataExportPanel } from '@/components/import-export/DataExportPanel';
import { ImportExportWorkspace } from '@/components/import-export/ImportExportWorkspace';
import { ImportHistoryPanel } from '@/components/import-export/ImportHistoryPanel';
import { PageHeader } from '@/components/layout/PageHeader';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Link } from '@/lib/i18n/navigation';
import type { ImportErrorSummaryItem, ImportJobHistoryItem } from '@/lib/import-export/errors';
import type {
  ImportDuplicatePolicy,
  ImportFileFormat,
  ImportJobStatus,
  ImportType,
} from '@/lib/import-export/limits';
import { requirePageAppContext } from '@/lib/queries/app-context';
import { isFeatureEnabled } from '@/lib/security/features';

export const dynamic = 'force-dynamic';

function parseErrorSummary(raw: unknown): ImportErrorSummaryItem[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .filter(
      (entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null,
    )
    .map((entry) => ({
      code: String(entry.code ?? 'UNKNOWN'),
      count: Number(entry.count ?? 0),
    }));
}

/**
 * Import & Export (M4 Phase 4A-4E).
 * - Independently enforces authenticated Owner (`requirePageAppContext`) and the `import_export`
 *   feature flag on the server before exposing upload or processing controls.
 * - Owner Decision A.4: when `import_export` is disabled, still renders a read-only import history
 *   section beneath the disabled-feature banner if historical jobs exist (zero write controls).
 */
export default async function ImportExportPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const [context, t] = await Promise.all([
    requirePageAppContext(locale),
    getTranslations({ locale }),
  ]);

  const { data: rawJobs } = await context.owner.supabase
    .from('import_jobs')
    .select(
      'id, import_type, file_format, original_filename, status, duplicate_policy, total_rows, valid_rows, invalid_rows, processed_rows, succeeded_rows, skipped_rows, failed_rows, error_summary, last_error_code, created_at, validated_at, completed_at, expires_at',
    )
    .in('import_type', ['products', 'opening_stock'])
    .order('created_at', { ascending: false })
    .limit(50);

  const historicalJobs: ImportJobHistoryItem[] = (rawJobs ?? []).map((row) => ({
    id: row.id,
    importType: row.import_type as ImportType,
    fileFormat: row.file_format as ImportFileFormat,
    originalFilename: row.original_filename,
    status: row.status as ImportJobStatus,
    duplicatePolicy: row.duplicate_policy as ImportDuplicatePolicy,
    totalRows: row.total_rows,
    validRows: row.valid_rows,
    invalidRows: row.invalid_rows,
    processedRows: row.processed_rows,
    succeededRows: row.succeeded_rows,
    skippedRows: row.skipped_rows,
    failedRows: row.failed_rows,
    errorSummary: parseErrorSummary(row.error_summary),
    lastErrorCode: row.last_error_code,
    createdAt: row.created_at,
    validatedAt: row.validated_at,
    completedAt: row.completed_at,
    expiresAt: row.expires_at,
  }));

  if (!isFeatureEnabled(context.enabledFeatures, 'import_export')) {
    return (
      <div className="space-y-6">
        <PageHeader
          title={t('pages.importExport.title')}
          description={t('pages.importExport.description')}
        />
        <Card data-testid="import-export-feature-disabled">
          <CardContent className="space-y-4 p-6">
            <Alert variant="warning" role="status">
              <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div>
                <AlertTitle>{t('importExport.featureDisabledTitle')}</AlertTitle>
                <AlertDescription>{t('importExport.featureDisabledDescription')}</AlertDescription>
              </div>
            </Alert>
            <div className="flex flex-wrap gap-2">
              <Button asChild size="sm">
                <Link href="/settings?tab=modules">{t('reports.manageFeaturesCta')}</Link>
              </Button>
              <Button variant="outline" size="sm" asChild>
                <Link href="/dashboard">{t('nav.dashboard')}</Link>
              </Button>
            </div>
          </CardContent>
        </Card>

        {historicalJobs.length > 0 ? (
          <ImportHistoryPanel
            jobs={historicalJobs}
            timezone={context.settings.timezone}
            readOnlyNotice
          />
        ) : null}
      </div>
    );
  }

  const maintenanceActive = Boolean(
    context.maintenance?.state && context.maintenance.state !== 'idle',
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('pages.importExport.title')}
        description={t('pages.importExport.description')}
      />
      <ImportExportWorkspace maintenanceActive={maintenanceActive} />
      <DataExportPanel
        maintenanceState={context.maintenance?.state ?? 'unavailable'}
        maintenanceOperation={context.maintenance?.operationType ?? null}
        expiryTrackingEnabled={isFeatureEnabled(context.enabledFeatures, 'expiry_tracking')}
      />
      {historicalJobs.length > 0 ? (
        <ImportHistoryPanel
          jobs={historicalJobs}
          timezone={context.settings.timezone}
          errorExportEnabled
          maintenanceState={context.maintenance?.state ?? 'unavailable'}
          maintenanceOperation={context.maintenance?.operationType ?? null}
        />
      ) : null}
    </div>
  );
}
