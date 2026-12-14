'use client';

import * as React from 'react';
import { CheckCircle2, FileSpreadsheet, Info, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { FormField } from '@/components/shared/FormField';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  type ImportFileValidation,
  validateImportFile,
  validateImportFileMetadata,
} from '@/lib/import-export/file-validation';
import {
  IMPORT_MAX_DATA_ROWS,
  IMPORT_MAX_FILE_BYTES,
  IMPORT_TYPES,
  type ImportType,
} from '@/lib/import-export/limits';
import { cn } from '@/lib/utils/cn';

function formatMegabytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const value = bytes / (1024 * 1024);
    return `${Number.isInteger(value) ? value : value.toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * Import entry point (Phase 4A foundation): choose an import type and PRE-CHECK a file.
 *
 * The pre-check runs entirely in the browser and uploads nothing. It exists for fast feedback and is
 * explicitly non-authoritative: the server re-validates every file and every row before anything is
 * imported (later checkpoints). Authorization and the feature flag are enforced by the page and, for
 * all data operations, by the database.
 */
export function ImportExportWorkspace() {
  const t = useTranslations();
  const [importType, setImportType] = React.useState<ImportType>('products');
  const [file, setFile] = React.useState<File | null>(null);
  const [checking, setChecking] = React.useState(false);
  const [result, setResult] = React.useState<ImportFileValidation | null>(null);
  const [readFailed, setReadFailed] = React.useState(false);

  async function handleCheck() {
    if (!file) return;
    setChecking(true);
    setReadFailed(false);
    setResult(null);

    try {
      // Cheap checks first: an oversized file is rejected before any of it is read into memory.
      const meta = validateImportFileMetadata({ filename: file.name, sizeBytes: file.size });
      if (!meta.ok) {
        setResult({ ok: false, reason: meta.reason, sizeBytes: file.size });
        return;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      setResult(validateImportFile({ filename: file.name, sizeBytes: file.size }, bytes));
    } catch {
      setReadFailed(true);
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className="space-y-6" data-testid="import-export-workspace">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <FileSpreadsheet className="text-primary h-4 w-4" aria-hidden="true" />
            <span>{t('importExport.importTitle')}</span>
          </CardTitle>
          <CardDescription>{t('importExport.importDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">{t('importExport.typeLegend')}</legend>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {IMPORT_TYPES.map((type) => {
                const selected = importType === type;
                return (
                  <label
                    key={type}
                    className={cn(
                      'border-border bg-card focus-within:ring-ring flex cursor-pointer gap-3 rounded-lg border p-3 text-sm transition-colors focus-within:ring-2',
                      selected && 'border-primary bg-primary/5',
                    )}
                  >
                    <input
                      type="radio"
                      name="import-type"
                      value={type}
                      checked={selected}
                      onChange={() => {
                        setImportType(type);
                        setResult(null);
                      }}
                      className="mt-1 h-4 w-4 shrink-0"
                      data-testid={`import-type-${type}`}
                    />
                    <span className="min-w-0 space-y-1">
                      <span className="block font-medium">
                        {t(`importExport.types.${type}.title`)}
                      </span>
                      <span className="text-muted-foreground block text-xs">
                        {t(`importExport.types.${type}.description`)}
                      </span>
                      <span className="text-muted-foreground block text-xs break-words">
                        {t(`importExport.types.${type}.required`)}
                      </span>
                      <span className="text-muted-foreground block text-xs break-words">
                        {t(`importExport.types.${type}.optional`)}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>

          <section aria-labelledby="import-limits-title" data-testid="import-limits">
            <h3
              id="import-limits-title"
              className="mb-2 flex items-center gap-2 text-sm font-medium"
            >
              <ShieldCheck className="text-primary h-4 w-4" aria-hidden="true" />
              <span>{t('importExport.limitsTitle')}</span>
            </h3>
            <ul className="text-muted-foreground list-disc space-y-1 pl-5 text-xs">
              <li>
                {t('importExport.limitFileSize', { size: formatMegabytes(IMPORT_MAX_FILE_BYTES) })}
              </li>
              <li>
                {t('importExport.limitRows', {
                  rows: IMPORT_MAX_DATA_ROWS.toLocaleString('en-US'),
                })}
              </li>
              <li>{t('importExport.limitFormats')}</li>
              <li>{t('importExport.limitRejected')}</li>
            </ul>
          </section>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('importExport.precheckTitle')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <Alert variant="info" role="note" data-testid="import-precheck-notice">
            <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <AlertDescription>{t('importExport.precheckNotice')}</AlertDescription>
          </Alert>

          <FormField
            id="import-file-input"
            label={t('importExport.fileLabel')}
            description={t('importExport.fileHint')}
          >
            <Input
              id="import-file-input"
              type="file"
              accept=".csv,.xlsx"
              data-testid="import-file-input"
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null);
                setResult(null);
                setReadFailed(false);
              }}
            />
          </FormField>

          <p className="text-muted-foreground text-xs break-all" data-testid="import-selected-file">
            {file
              ? t('importExport.selectedFile', {
                  name: file.name,
                  size: formatMegabytes(file.size),
                })
              : t('importExport.noFileSelected')}
          </p>

          <Button
            type="button"
            onClick={() => void handleCheck()}
            disabled={!file || checking}
            data-testid="import-check-button"
          >
            {checking ? t('importExport.checking') : t('importExport.checkButton')}
          </Button>

          <div aria-live="polite" data-testid="import-precheck-result">
            {readFailed ? (
              <Alert variant="destructive" role="alert">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <AlertDescription>{t('errors.internal')}</AlertDescription>
              </Alert>
            ) : null}
            {result?.ok ? (
              <Alert variant="success" role="status" data-testid="import-precheck-ok">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <div>
                  <AlertTitle>{t('importExport.resultOkTitle')}</AlertTitle>
                  <AlertDescription>
                    {t('importExport.resultOkDetail', {
                      format: t(
                        result.format === 'csv'
                          ? 'importExport.formatCsv'
                          : 'importExport.formatXlsx',
                      ),
                      size: formatMegabytes(result.sizeBytes),
                    })}
                  </AlertDescription>
                </div>
              </Alert>
            ) : null}
            {result && !result.ok ? (
              <Alert variant="destructive" role="alert" data-testid="import-precheck-rejected">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <div>
                  <AlertTitle>{t('importExport.resultRejectedTitle')}</AlertTitle>
                  <AlertDescription data-reason={result.reason}>
                    {t(`importExport.rejection.${result.reason}`, {
                      limit: formatMegabytes(IMPORT_MAX_FILE_BYTES),
                    })}
                  </AlertDescription>
                </div>
              </Alert>
            ) : null}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
