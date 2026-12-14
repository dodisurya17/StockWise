'use client';

import * as React from 'react';
import {
  AlertCircle,
  CheckCircle2,
  FileSpreadsheet,
  Info,
  Loader2,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Upload,
  XCircle,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { FormField } from '@/components/shared/FormField';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useRouter } from '@/lib/i18n/navigation';
import { uploadImportFileAuthenticated } from '@/lib/import-export/browser-upload';
import type {
  ImportChunkTransactionItem,
  ImportErrorHistoryResponse,
  ImportErrorHistoryRow,
  StructuredImportError,
} from '@/lib/import-export/errors';
import type { ImportJobAuthoritativeStatus } from '@/lib/import-export/job-status';
import {
  type ImportFileValidation,
  validateImportFile,
  validateImportFileMetadata,
} from '@/lib/import-export/file-validation';
import {
  IMPORT_COMMIT_MAX_GROUPS_PER_CHUNK,
  IMPORT_COMMIT_MAX_ROWS_PER_CHUNK,
  IMPORT_MAX_DATA_ROWS,
  IMPORT_MAX_FILE_BYTES,
  IMPORT_TYPES,
  type ImportDuplicatePolicy,
  type ImportJobStatus,
  type ImportType,
} from '@/lib/import-export/limits';
import { cn } from '@/lib/utils/cn';

export interface ImportExportWorkspaceProps {
  maintenanceActive?: boolean;
}

interface ValidationSummaryState {
  jobId: string;
  totalRows: number;
  validRows: number;
  creatableRows: number;
  duplicateSkipRows: number;
  invalidRows: number;
  /** Opening Stock only: product groups that will each post one inventory transaction. */
  validGroups: number;
}

interface CommitResultState {
  jobId: string;
  status: ImportJobStatus;
  totalRows: number;
  processedRows: number;
  succeededRows: number;
  skippedRows: number;
  failedRows: number;
  invalidRows: number;
  /** Opening Stock only: transactions confirmed by PostgreSQL during this session. */
  transactions: ImportChunkTransactionItem[];
  /** Opening Stock only: authoritative job-wide count of distinct linked transactions. */
  transactionsCreated: number;
}

type WorkflowStage =
  | 'idle'
  | 'uploading'
  | 'verifying'
  | 'parsing'
  | 'staging'
  | 'validating'
  | 'preview'
  | 'committing'
  | 'done';

type PreviewFilter = 'all' | 'valid' | 'invalid';

function formatMegabytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const value = bytes / (1024 * 1024);
    return `${Number.isInteger(value) ? value : value.toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function generateClientUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function formatErrorParams(
  raw: Record<string, unknown> | undefined,
): Record<string, string | number> {
  const out: Record<string, string | number> = {
    value: '',
    sku: '',
    barcode: '',
    batchNumber: '',
    firstRow: '',
    max: '',
  };
  if (!raw) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' || typeof v === 'number') {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Import workspace (Phase 4A pre-check + Phase 4C Products + Phase 4D Opening Stock workflows).
 *
 * - Keeps the Phase 4A non-authoritative local pre-check button intact.
 * - Opening Stock rows are grouped by product in PostgreSQL; each group posts exactly one
 *   `opening_stock` inventory transaction through the M2 engine (all batches or none).
 * - Executes the full import lifecycle:
 *   reserve job -> authenticated direct upload (standard <= 6 MB / TUS > 6 MB) ->
 *   server verify -> lazy parse -> bounded chunk staging -> authoritative server validation ->
 *   row preview (valid, duplicate-skip, invalid) -> bounded chunk commit with lease & safe retry.
 * - Never claims success before PostgreSQL confirms completion.
 */
export function ImportExportWorkspace({ maintenanceActive = false }: ImportExportWorkspaceProps) {
  const t = useTranslations();
  const router = useRouter();

  const [importType, setImportType] = React.useState<ImportType>('products');
  const [duplicatePolicy, setDuplicatePolicy] = React.useState<ImportDuplicatePolicy>('reject');
  const [file, setFile] = React.useState<File | null>(null);
  const [checking, setChecking] = React.useState(false);
  const [result, setResult] = React.useState<ImportFileValidation | null>(null);
  const [readFailed, setReadFailed] = React.useState(false);

  // Phase 4C Products Import state
  const [stage, setStage] = React.useState<WorkflowStage>('idle');
  const [progressText, setProgressText] = React.useState<string>('');
  const [workflowError, setWorkflowError] = React.useState<string | null>(null);
  const [canRetryPrepare, setCanRetryPrepare] = React.useState(false);
  const [canRetryCommit, setCanRetryCommit] = React.useState(false);

  // Preserved across safe retries for the same file + policy selection
  const jobIdempotencyKeyRef = React.useRef<string>(generateClientUuid());
  const activeJobIdRef = React.useRef<string | null>(null);
  const activeLeaseTokenRef = React.useRef<string | null>(null);
  const uploadedStoragePathRef = React.useRef<string | null>(null);
  const sourceVerifiedRef = React.useRef<boolean>(false);
  // Opening Stock transactions confirmed by the server, keyed by transaction id (kept across retries)
  const postedTransactionsRef = React.useRef<Map<string, ImportChunkTransactionItem>>(new Map());
  /** True once a /commit request has been sent for the active job (its outcome may be unknown). */
  const commitAttemptedRef = React.useRef<boolean>(false);
  /** True once any commit/start response for the active job failed or was lost. */
  const commitInterruptedRef = React.useRef<boolean>(false);

  // Validation preview state
  const [validationSummary, setValidationSummary] = React.useState<ValidationSummaryState | null>(
    null,
  );
  const [previewFilter, setPreviewFilter] = React.useState<PreviewFilter>('all');
  const [previewRows, setPreviewRows] = React.useState<ImportErrorHistoryRow[]>([]);
  const [previewHasMore, setPreviewHasMore] = React.useState(false);
  const [previewNextCursor, setPreviewNextCursor] = React.useState<number | null>(null);
  const [loadingPreview, setLoadingPreview] = React.useState(false);

  // Commit / terminal state
  const [commitProgress, setCommitProgress] = React.useState<{
    processed: number;
    total: number;
  } | null>(null);
  const [commitResult, setCommitResult] = React.useState<CommitResultState | null>(null);
  const [cancelling, setCancelling] = React.useState(false);

  function resetWorkflowState(rotateIdempotencyKey = true) {
    setStage('idle');
    setProgressText('');
    setWorkflowError(null);
    setCanRetryPrepare(false);
    setCanRetryCommit(false);
    setValidationSummary(null);
    setPreviewFilter('all');
    setPreviewRows([]);
    setPreviewHasMore(false);
    setPreviewNextCursor(null);
    setCommitProgress(null);
    setCommitResult(null);
    activeJobIdRef.current = null;
    activeLeaseTokenRef.current = null;
    uploadedStoragePathRef.current = null;
    sourceVerifiedRef.current = false;
    postedTransactionsRef.current = new Map();
    commitAttemptedRef.current = false;
    commitInterruptedRef.current = false;
    if (rotateIdempotencyKey) {
      jobIdempotencyKeyRef.current = generateClientUuid();
    }
  }

  function translateApiError(body: { messageKey?: string; reason?: string } | null): string {
    if (body?.reason && t.has(`importExport.rejection.${body.reason}`)) {
      return t(`importExport.rejection.${body.reason}`, {
        limit: formatMegabytes(IMPORT_MAX_FILE_BYTES),
      });
    }
    if (body?.messageKey && t.has(body.messageKey)) {
      return t(body.messageKey);
    }
    return t('errors.internal');
  }

  function translateRowError(err: StructuredImportError): string {
    if (err.message_key && t.has(err.message_key)) {
      return t(err.message_key, formatErrorParams(err.params));
    }
    return err.code;
  }

  async function loadPreviewPage(
    jobId: string,
    filter: PreviewFilter,
    afterRowNumber: number,
    append: boolean,
  ) {
    setLoadingPreview(true);
    try {
      const statusParam = filter === 'all' ? 'all' : filter === 'valid' ? 'valid' : 'invalid';
      const params = new URLSearchParams({
        afterRowNumber: String(afterRowNumber),
        limit: '50',
        status: statusParam,
      });
      const response = await fetch(`/api/imports/${jobId}/errors?${params.toString()}`, {
        method: 'GET',
        cache: 'no-store',
      });
      const body = (await response.json()) as
        { ok: true; data: ImportErrorHistoryResponse } | { ok: false; messageKey?: string };

      if (!response.ok || !body.ok) {
        setWorkflowError(translateApiError(body.ok ? null : body));
        return;
      }

      setPreviewRows((prev) => (append ? [...prev, ...body.data.rows] : body.data.rows));
      setPreviewHasMore(body.data.hasMore);
      setPreviewNextCursor(body.data.nextAfterRowNumber);
    } catch {
      setWorkflowError(t('errors.internal'));
    } finally {
      setLoadingPreview(false);
    }
  }

  async function handleCheck() {
    if (!file) return;
    setChecking(true);
    setReadFailed(false);
    setResult(null);

    try {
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

  async function handleUploadAndValidate() {
    if (!file || maintenanceActive) return;

    setWorkflowError(null);
    setCanRetryPrepare(false);
    setCanRetryCommit(false);
    setCommitResult(null);

    try {
      // 1. Local pre-check first (fast UX feedback; server independently re-validates)
      const meta = validateImportFileMetadata({ filename: file.name, sizeBytes: file.size });
      if (!meta.ok) {
        setResult({ ok: false, reason: meta.reason, sizeBytes: file.size });
        return;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const validation = validateImportFile({ filename: file.name, sizeBytes: file.size }, bytes);
      setResult(validation);
      if (!validation.ok) {
        return;
      }

      // 2. Lazy-load parser and check headers / row count before reserving a server job
      setStage('parsing');
      setProgressText(t('importExport.workflow.parsingStage'));
      const { chunkStagedImportRows } = await import('@/lib/import-export/products-parser');
      const parsed =
        importType === 'opening_stock'
          ? await (
              await import('@/lib/import-export/opening-stock-parser')
            ).parseOpeningStockImportBytes(bytes, validation.format)
          : await (
              await import('@/lib/import-export/products-parser')
            ).parseProductsImportBytes(bytes, validation.format);
      if (!parsed.ok) {
        const columns =
          parsed.missingColumns?.join(', ') ?? parsed.duplicateHeaders?.join(', ') ?? '';
        setWorkflowError(t(`importExport.workflow.parseErrors.${parsed.reason}`, { columns }));
        setStage('idle');
        return;
      }

      // 3. Reserve import job (reuses same idempotencyKey on retry -> idempotent replay!)
      setStage('uploading');
      setProgressText(t('importExport.workflow.uploadingStage', { percent: 0 }));

      const createRes = await fetch('/api/imports/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          importType,
          filename: file.name,
          fileSizeBytes: file.size,
          duplicatePolicy,
          idempotencyKey: jobIdempotencyKeyRef.current,
        }),
      });
      const createBody = (await createRes.json()) as
        | {
            ok: true;
            data: {
              jobId: string;
              storageBucket: string;
              storagePath: string;
              uploadStrategy: 'standard' | 'tus';
              status: ImportJobStatus;
              idempotentReplay: boolean;
            };
          }
        | { ok: false; messageKey?: string; reason?: string };

      if (!createRes.ok || !createBody.ok) {
        setWorkflowError(translateApiError(createBody.ok ? null : createBody));
        setCanRetryPrepare(true);
        setStage('idle');
        return;
      }

      const jobId = createBody.data.jobId;
      activeJobIdRef.current = jobId;

      // 4. Upload to stockwise-temp directly via authenticated Owner session (skip if already uploaded in prior attempt)
      if (
        uploadedStoragePathRef.current !== createBody.data.storagePath &&
        !sourceVerifiedRef.current
      ) {
        const uploadOutcome = await uploadImportFileAuthenticated({
          file,
          format: validation.format,
          storageBucket: createBody.data.storageBucket,
          storagePath: createBody.data.storagePath,
          uploadStrategy: createBody.data.uploadStrategy,
          onProgress: (percent) => {
            setProgressText(t('importExport.workflow.uploadingStage', { percent }));
          },
        });

        if (!uploadOutcome.ok) {
          setWorkflowError(t('errors.internal'));
          setCanRetryPrepare(true);
          setStage('idle');
          return;
        }
        uploadedStoragePathRef.current = createBody.data.storagePath;
      }

      // 5. Authoritative server-side file verification + SHA-256 lock
      if (!sourceVerifiedRef.current) {
        setStage('verifying');
        setProgressText(t('importExport.workflow.verifyingStage'));
        const verifyRes = await fetch(`/api/imports/${jobId}/verify`, {
          method: 'POST',
          cache: 'no-store',
        });
        const verifyBody = (await verifyRes.json()) as
          { ok: true } | { ok: false; messageKey?: string; reason?: string };

        if (!verifyRes.ok || !verifyBody.ok) {
          setWorkflowError(translateApiError(verifyBody.ok ? null : verifyBody));
          // File was rejected -> rotate idempotency key so a fresh file can be uploaded cleanly
          jobIdempotencyKeyRef.current = generateClientUuid();
          uploadedStoragePathRef.current = null;
          setStage('idle');
          return;
        }
        sourceVerifiedRef.current = true;
      }

      // 6. Stage parsed rows in bounded chunks (<= 250 rows & < 850 KB per call, idempotent)
      const chunks = chunkStagedImportRows(parsed.rows);
      setStage('staging');
      for (let i = 0; i < chunks.length; i += 1) {
        setProgressText(
          t('importExport.workflow.stagingStage', { current: i + 1, total: chunks.length }),
        );
        const stageRes = await fetch(`/api/imports/${jobId}/stage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({ rows: chunks[i] }),
        });
        const stageBody = (await stageRes.json()) as
          { ok: true } | { ok: false; messageKey?: string };

        if (!stageRes.ok || !stageBody.ok) {
          setWorkflowError(translateApiError(stageBody.ok ? null : stageBody));
          setCanRetryPrepare(true);
          setStage('idle');
          return;
        }
      }

      // 7. Authoritative server-side validation across all staged rows
      setStage('validating');
      setProgressText(t('importExport.workflow.validatingStage'));
      const valRes = await fetch(`/api/imports/${jobId}/validate`, {
        method: 'POST',
        cache: 'no-store',
      });
      const valBody = (await valRes.json()) as
        | {
            ok: true;
            data: {
              jobId: string;
              totalRows: number;
              validRows: number;
              creatableRows: number;
              duplicateSkipRows: number;
              invalidRows: number;
              validGroups: number;
            };
          }
        | { ok: false; messageKey?: string };

      if (!valRes.ok || !valBody.ok) {
        setWorkflowError(translateApiError(valBody.ok ? null : valBody));
        setCanRetryPrepare(true);
        setStage('idle');
        return;
      }

      setValidationSummary({
        jobId: valBody.data.jobId,
        totalRows: valBody.data.totalRows,
        validRows: valBody.data.validRows,
        creatableRows: valBody.data.creatableRows,
        duplicateSkipRows: valBody.data.duplicateSkipRows,
        invalidRows: valBody.data.invalidRows,
        validGroups: valBody.data.validGroups ?? 0,
      });
      setStage('preview');
      setProgressText('');
      setPreviewFilter('all');
      await loadPreviewPage(valBody.data.jobId, 'all', 0, false);
    } catch {
      setWorkflowError(t('errors.internal'));
      setCanRetryPrepare(true);
      setStage('idle');
    }
  }

  /**
   * Lost-response recovery: asks PostgreSQL (read-only) what actually happened to the job. When the
   * job is terminal, renders its authoritative summary and posted transactions and returns true; the
   * job is never committed again. Returns false when the job can still be processed (or on error),
   * so the caller continues with the normal, lease-protected chunk loop.
   */
  async function recoverFromAuthoritativeStatus(jobId: string): Promise<boolean> {
    try {
      const res = await fetch(`/api/imports/${jobId}/status`, {
        method: 'GET',
        cache: 'no-store',
      });
      const body = (await res.json()) as
        { ok: true; data: ImportJobAuthoritativeStatus } | { ok: false; messageKey?: string };
      if (!res.ok || !body.ok || !body.data.terminal) return false;

      const job = body.data;
      activeLeaseTokenRef.current = null;
      setWorkflowError(null);
      setCanRetryCommit(false);
      setCommitProgress({ processed: job.processedRows, total: job.validRows });
      setCommitResult({
        jobId: job.jobId,
        status: job.status,
        totalRows: job.totalRows,
        processedRows: job.processedRows,
        succeededRows: job.succeededRows,
        skippedRows: job.skippedRows,
        failedRows: job.failedRows,
        invalidRows: job.invalidRows,
        transactions: job.transactions,
        transactionsCreated: job.transactionsCreated,
      });
      setStage('done');
      router.refresh();
      return true;
    } catch {
      return false;
    }
  }

  async function handleCommit() {
    const jobId = validationSummary?.jobId ?? activeJobIdRef.current;
    if (!jobId || maintenanceActive) return;

    setWorkflowError(null);
    setCanRetryCommit(false);
    setStage('committing');

    // A retry after an earlier /commit whose outcome is unknown (e.g. lost response): the server may
    // already have finished the job. Show the authoritative result instead of re-committing.
    if (commitAttemptedRef.current && (await recoverFromAuthoritativeStatus(jobId))) return;

    try {
      // Reuse active lease token on immediate retry after a transient chunk error;
      // otherwise acquire (or take over after lease expiry) a fresh lease token.
      let leaseToken = activeLeaseTokenRef.current;
      let totalToProcess = validationSummary?.validRows ?? 0;

      if (!leaseToken) {
        const startRes = await fetch(`/api/imports/${jobId}/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({ leaseSeconds: 120 }),
        });
        const startBody = (await startRes.json()) as
          | {
              ok: true;
              data: {
                jobId: string;
                leaseToken: string;
                remainingValidRows: number;
              };
            }
          | { ok: false; code?: string; messageKey?: string };

        if (!startRes.ok || !startBody.ok) {
          commitInterruptedRef.current = true;
          // A job finished elsewhere (another tab, or a lost final response) is no longer startable.
          if (
            !startBody.ok &&
            startBody.code === 'IMPORT_INVALID_STATE' &&
            (await recoverFromAuthoritativeStatus(jobId))
          ) {
            return;
          }
          setWorkflowError(translateApiError(startBody.ok ? null : startBody));
          setCanRetryCommit(true);
          setStage('preview');
          return;
        }

        leaseToken = startBody.data.leaseToken;
        activeLeaseTokenRef.current = leaseToken;
        totalToProcess = validationSummary?.validRows ?? startBody.data.remainingValidRows;
      }

      setCommitProgress((prev) => prev ?? { processed: 0, total: totalToProcess });

      // Bounded idempotent chunk loop until PostgreSQL confirms done === true
      let finished = false;
      while (!finished) {
        commitAttemptedRef.current = true;
        const commitRes = await fetch(`/api/imports/${jobId}/commit`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({
            leaseToken,
            maxGroups: IMPORT_COMMIT_MAX_GROUPS_PER_CHUNK,
            maxRows: IMPORT_COMMIT_MAX_ROWS_PER_CHUNK,
          }),
        });
        const commitBody = (await commitRes.json()) as
          | {
              ok: true;
              data: {
                jobId: string;
                status: ImportJobStatus;
                totalRows: number;
                processedRows: number;
                succeededRows: number;
                skippedRows: number;
                failedRows: number;
                invalidRows: number;
                chunkTransactions?: ImportChunkTransactionItem[];
                transactionsCreated?: number;
                done: boolean;
              };
            }
          | { ok: false; code?: string; messageKey?: string };

        if (!commitRes.ok || !commitBody.ok) {
          commitInterruptedRef.current = true;
          if (!commitBody.ok && commitBody.code === 'IMPORT_LEASE_INVALID') {
            activeLeaseTokenRef.current = null;
          }
          // The lease is released when a job reaches a terminal state: if that is why the lease is
          // invalid, the work is already done - render it rather than a misleading error.
          if (
            !commitBody.ok &&
            (commitBody.code === 'IMPORT_LEASE_INVALID' ||
              commitBody.code === 'IMPORT_INVALID_STATE') &&
            (await recoverFromAuthoritativeStatus(jobId))
          ) {
            return;
          }
          setWorkflowError(translateApiError(commitBody.ok ? null : commitBody));
          setCanRetryCommit(true);
          setStage('preview');
          return;
        }

        for (const tx of commitBody.data.chunkTransactions ?? []) {
          if (tx.transactionId) {
            postedTransactionsRef.current.set(tx.transactionId, tx);
          }
        }

        setCommitProgress({
          processed: commitBody.data.processedRows,
          total: totalToProcess,
        });

        if (commitBody.data.done) {
          finished = true;
          // After an interrupted chunk, the client-side list misses transactions whose response was
          // lost: take the complete, authoritative list from the database instead.
          if (commitInterruptedRef.current && (await recoverFromAuthoritativeStatus(jobId))) {
            return;
          }
          activeLeaseTokenRef.current = null;
          setCommitResult({
            jobId: commitBody.data.jobId,
            status: commitBody.data.status,
            totalRows: commitBody.data.totalRows,
            processedRows: commitBody.data.processedRows,
            succeededRows: commitBody.data.succeededRows,
            skippedRows: commitBody.data.skippedRows,
            failedRows: commitBody.data.failedRows,
            invalidRows: commitBody.data.invalidRows,
            transactions: Array.from(postedTransactionsRef.current.values()),
            transactionsCreated: commitBody.data.transactionsCreated ?? 0,
          });
          setStage('done');
          // Refresh server-rendered ImportHistoryPanel so the finished job appears immediately
          router.refresh();
        }
      }
    } catch {
      commitInterruptedRef.current = true;
      setWorkflowError(t('errors.internal'));
      setCanRetryCommit(true);
      setStage('preview');
    }
  }

  async function handleCancelJob() {
    const jobId = validationSummary?.jobId ?? activeJobIdRef.current;
    if (!jobId) return;

    setCancelling(true);
    setWorkflowError(null);
    try {
      const res = await fetch(`/api/imports/${jobId}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ reason: 'owner cancelled in preview' }),
      });
      const body = (await res.json()) as
        | {
            ok: true;
            data: {
              jobId: string;
              status: ImportJobStatus;
              processedRows: number;
              succeededRows: number;
              skippedRows: number;
              failedRows: number;
            };
          }
        | { ok: false; messageKey?: string };

      if (!res.ok || !body.ok) {
        setWorkflowError(translateApiError(body.ok ? null : body));
        return;
      }

      setCommitResult({
        jobId: body.data.jobId,
        status: body.data.status,
        totalRows: validationSummary?.totalRows ?? 0,
        processedRows: body.data.processedRows,
        succeededRows: body.data.succeededRows,
        skippedRows: body.data.skippedRows,
        failedRows: body.data.failedRows,
        invalidRows: validationSummary?.invalidRows ?? 0,
        transactions: Array.from(postedTransactionsRef.current.values()),
        transactionsCreated: postedTransactionsRef.current.size,
      });
      setStage('done');
      router.refresh();
    } catch {
      setWorkflowError(t('errors.internal'));
    } finally {
      setCancelling(false);
    }
  }

  const isBusy =
    stage === 'uploading' ||
    stage === 'verifying' ||
    stage === 'parsing' ||
    stage === 'staging' ||
    stage === 'validating' ||
    stage === 'committing';

  const isOpeningStock = importType === 'opening_stock';

  function previewBadge(row: ImportErrorHistoryRow): {
    tone: 'success' | 'warning' | 'danger' | 'neutral';
    label: string;
  } {
    if (row.validationStatus === 'invalid') {
      return { tone: 'danger', label: t('importExport.workflow.badgeInvalid') };
    }
    if (row.validationStatus === 'valid' && row.errors.length > 0) {
      return { tone: 'warning', label: t('importExport.workflow.badgeSkipDuplicate') };
    }
    if (row.validationStatus === 'valid') {
      return {
        tone: 'success',
        label: t(
          isOpeningStock ? 'importExport.workflow.badgePost' : 'importExport.workflow.badgeCreate',
        ),
      };
    }
    if (row.validationStatus === 'processed') {
      return {
        tone: 'success',
        label: t(
          isOpeningStock
            ? 'importExport.workflow.badgePosted'
            : 'importExport.workflow.badgeProcessed',
        ),
      };
    }
    if (row.validationStatus === 'skipped') {
      return { tone: 'neutral', label: t('importExport.workflow.badgeSkipped') };
    }
    return { tone: 'danger', label: t('importExport.workflow.badgeFailed') };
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
          {maintenanceActive ? (
            <Alert variant="warning" role="status" data-testid="import-maintenance-locked">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <AlertDescription>
                {t('importExport.workflow.maintenanceLockedNotice')}
              </AlertDescription>
            </Alert>
          ) : null}

          <fieldset className="space-y-2" disabled={isBusy}>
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
                        resetWorkflowState(true);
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

          {isOpeningStock ? (
            <Alert variant="info" role="note" data-testid="import-opening-stock-atomic-notice">
              <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <AlertDescription>
                {t('importExport.workflow.openingStockAtomicNotice')}
              </AlertDescription>
            </Alert>
          ) : null}

          <FormField
            id="import-duplicate-policy"
            label={t('importExport.workflow.duplicatePolicyLabel')}
            description={t(
              isOpeningStock
                ? 'importExport.workflow.duplicatePolicyHintOpeningStock'
                : 'importExport.workflow.duplicatePolicyHint',
            )}
          >
            <select
              id="import-duplicate-policy"
              value={duplicatePolicy}
              disabled={isBusy || stage === 'preview'}
              onChange={(event) => {
                setDuplicatePolicy(event.target.value as ImportDuplicatePolicy);
                resetWorkflowState(true);
              }}
              data-testid="import-duplicate-policy"
              className="border-input bg-background text-foreground focus-visible:ring-ring flex h-10 w-full max-w-md rounded-md border px-3 py-2 text-sm focus-visible:ring-2 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
            >
              <option value="reject">
                {t(
                  isOpeningStock
                    ? 'importExport.workflow.policyRejectOpeningStock'
                    : 'importExport.workflow.policyReject',
                )}
              </option>
              <option value="skip">
                {t(
                  isOpeningStock
                    ? 'importExport.workflow.policySkipOpeningStock'
                    : 'importExport.workflow.policySkip',
                )}
              </option>
            </select>
          </FormField>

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
              disabled={isBusy}
              data-testid="import-file-input"
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null);
                setResult(null);
                setReadFailed(false);
                resetWorkflowState(true);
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

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => void handleCheck()}
              disabled={!file || checking || isBusy}
              data-testid="import-check-button"
            >
              {checking ? t('importExport.checking') : t('importExport.checkButton')}
            </Button>

            <Button
              type="button"
              onClick={() => void handleUploadAndValidate()}
              disabled={!file || checking || isBusy || maintenanceActive || stage === 'preview'}
              data-testid="import-upload-validate-button"
            >
              {isBusy && stage !== 'committing' ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Upload className="h-4 w-4" aria-hidden="true" />
              )}
              <span>{t('importExport.workflow.uploadValidateButton')}</span>
            </Button>

            {canRetryPrepare && file ? (
              <Button
                type="button"
                variant="secondary"
                onClick={() => void handleUploadAndValidate()}
                disabled={isBusy || maintenanceActive}
                data-testid="import-retry-button"
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
                <span>{t('importExport.workflow.retryPrepareButton')}</span>
              </Button>
            ) : null}
          </div>

          <div aria-live="polite" className="space-y-3" data-testid="import-precheck-result">
            {progressText ? (
              <div
                className="text-muted-foreground flex items-center gap-2 text-xs"
                data-testid="import-workflow-progress"
              >
                <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
                <span>{progressText}</span>
              </div>
            ) : null}

            {workflowError ? (
              <Alert variant="destructive" role="alert" data-testid="import-workflow-error">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <AlertDescription>{workflowError}</AlertDescription>
              </Alert>
            ) : null}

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

      {validationSummary && (stage === 'preview' || stage === 'committing') ? (
        <Card data-testid="import-validation-preview">
          <CardHeader>
            <CardTitle className="text-base">{t('importExport.workflow.previewTitle')}</CardTitle>
            <CardDescription>
              {t(
                isOpeningStock
                  ? 'importExport.workflow.previewDescriptionOpeningStock'
                  : 'importExport.workflow.previewDescription',
              )}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="border-border rounded-lg border p-3">
                <p className="text-muted-foreground text-xs">
                  {t('importExport.workflow.metricTotal')}
                </p>
                <p
                  className="text-foreground mt-1 text-lg font-semibold tabular-nums"
                  data-testid="import-preview-total"
                >
                  {validationSummary.totalRows}
                </p>
              </div>
              <div className="border-border rounded-lg border p-3">
                <p className="text-muted-foreground text-xs">
                  {t(
                    isOpeningStock
                      ? 'importExport.workflow.metricPostable'
                      : 'importExport.workflow.metricCreatable',
                  )}
                </p>
                <p
                  className="mt-1 text-lg font-semibold text-emerald-700 tabular-nums dark:text-emerald-400"
                  data-testid="import-preview-creatable"
                >
                  {validationSummary.creatableRows}
                </p>
                {isOpeningStock ? (
                  <p
                    className="text-muted-foreground mt-0.5 text-xs tabular-nums"
                    data-testid="import-preview-groups"
                  >
                    {t('importExport.workflow.metricProducts')}: {validationSummary.validGroups}
                  </p>
                ) : null}
              </div>
              <div className="border-border rounded-lg border p-3">
                <p className="text-muted-foreground text-xs">
                  {t('importExport.workflow.metricSkipDuplicates')}
                </p>
                <p
                  className="mt-1 text-lg font-semibold text-amber-700 tabular-nums dark:text-amber-400"
                  data-testid="import-preview-duplicates"
                >
                  {validationSummary.duplicateSkipRows}
                </p>
              </div>
              <div className="border-border rounded-lg border p-3">
                <p className="text-muted-foreground text-xs">
                  {t('importExport.workflow.metricInvalid')}
                </p>
                <p
                  className="text-destructive mt-1 text-lg font-semibold tabular-nums"
                  data-testid="import-preview-invalid"
                >
                  {validationSummary.invalidRows}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap gap-2">
              {(['all', 'valid', 'invalid'] as const).map((filterKey) => (
                <Button
                  key={filterKey}
                  type="button"
                  size="sm"
                  variant={previewFilter === filterKey ? 'default' : 'outline'}
                  disabled={loadingPreview}
                  onClick={() => {
                    setPreviewFilter(filterKey);
                    void loadPreviewPage(validationSummary.jobId, filterKey, 0, false);
                  }}
                  data-testid={`import-preview-filter-${filterKey}`}
                >
                  {t(
                    filterKey === 'all'
                      ? 'importExport.workflow.filterAll'
                      : filterKey === 'valid'
                        ? 'importExport.workflow.filterValid'
                        : 'importExport.workflow.filterInvalid',
                  )}
                </Button>
              ))}
            </div>

            {loadingPreview && previewRows.length === 0 ? (
              <div className="text-muted-foreground flex items-center gap-2 text-xs">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                <span>{t('states.loading')}</span>
              </div>
            ) : previewRows.length === 0 ? (
              <p className="text-muted-foreground text-xs">
                {t('importExport.workflow.noPreviewRows')}
              </p>
            ) : (
              <ul className="space-y-2" data-testid="import-preview-rows">
                {previewRows.map((row) => {
                  const badge = previewBadge(row);
                  const skuVal = String(row.rawPayload.sku ?? '').trim();
                  const nameVal = String(
                    row.rawPayload.product_name ?? row.targetProductName ?? '',
                  ).trim();
                  const batchVal = isOpeningStock
                    ? String(row.rawPayload.batch_number ?? '').trim()
                    : '';
                  return (
                    <li
                      key={row.id}
                      data-testid={`import-preview-row-${row.rowNumber}`}
                      className="border-border bg-secondary/20 rounded-md border px-3 py-2 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <span className="font-mono font-medium">
                            {t('importExport.history.rowNumber', { row: row.rowNumber })}
                          </span>
                          {skuVal || nameVal ? (
                            <span className="text-muted-foreground ml-2 break-all">
                              {[skuVal, nameVal].filter(Boolean).join(' · ')}
                            </span>
                          ) : null}
                          {batchVal ? (
                            <span className="text-muted-foreground ml-2 break-all">
                              {t('importExport.workflow.batchLabel', { batch: batchVal })}
                            </span>
                          ) : null}
                          {row.createdTransactionNumber ? (
                            <span className="text-muted-foreground ml-2 font-mono break-all">
                              {t('importExport.workflow.transactionLabel', {
                                number: row.createdTransactionNumber,
                              })}
                            </span>
                          ) : null}
                        </div>
                        <StatusBadge tone={badge.tone} label={badge.label} />
                      </div>
                      {row.errors.length > 0 ? (
                        <ul className="text-muted-foreground mt-1.5 list-disc space-y-0.5 pl-4">
                          {row.errors.map((err, idx) => (
                            <li key={`${row.id}-${err.code}-${idx}`} className="break-words">
                              <span>{translateRowError(err)}</span>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}

            {previewHasMore && previewNextCursor !== null ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loadingPreview}
                onClick={() =>
                  void loadPreviewPage(
                    validationSummary.jobId,
                    previewFilter,
                    previewNextCursor,
                    true,
                  )
                }
                data-testid="import-preview-load-more"
              >
                {t('importExport.history.loadMore')}
              </Button>
            ) : null}

            <div className="border-border flex flex-wrap items-center gap-2 border-t pt-4">
              <Button
                type="button"
                onClick={() => void handleCommit()}
                disabled={
                  validationSummary.validRows === 0 ||
                  stage === 'committing' ||
                  cancelling ||
                  maintenanceActive
                }
                data-testid="import-commit-button"
              >
                {stage === 'committing' ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Play className="h-4 w-4" aria-hidden="true" />
                )}
                <span>
                  {stage === 'committing' && commitProgress
                    ? t(
                        isOpeningStock
                          ? 'importExport.workflow.committingOpeningStock'
                          : 'importExport.workflow.committing',
                        {
                          processed: commitProgress.processed,
                          total: commitProgress.total,
                        },
                      )
                    : isOpeningStock
                      ? t('importExport.workflow.commitButtonOpeningStock', {
                          count: validationSummary.creatableRows,
                          groups: validationSummary.validGroups,
                        })
                      : t('importExport.workflow.commitButton', {
                          count: validationSummary.creatableRows,
                        })}
                </span>
              </Button>

              {canRetryCommit ? (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => void handleCommit()}
                  disabled={stage === 'committing' || maintenanceActive}
                  data-testid="import-retry-commit-button"
                >
                  <RefreshCw className="h-4 w-4" aria-hidden="true" />
                  <span>{t('importExport.workflow.retryCommitButton')}</span>
                </Button>
              ) : null}

              <Button
                type="button"
                variant="outline"
                onClick={() => void handleCancelJob()}
                disabled={stage === 'committing' || cancelling || maintenanceActive}
                data-testid="import-cancel-button"
              >
                <XCircle className="h-4 w-4" aria-hidden="true" />
                <span>
                  {cancelling
                    ? t('importExport.workflow.cancelling')
                    : t('importExport.workflow.cancelButton')}
                </span>
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {stage === 'done' && commitResult ? (
        <Card data-testid="import-commit-summary">
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-base">
              <span>
                {t(
                  isOpeningStock
                    ? 'importExport.workflow.summaryTitleOpeningStock'
                    : 'importExport.workflow.summaryTitle',
                )}
              </span>
              <StatusBadge
                tone={
                  commitResult.status === 'completed'
                    ? 'success'
                    : commitResult.status === 'completed_with_errors'
                      ? 'warning'
                      : commitResult.status === 'cancelled'
                        ? 'neutral'
                        : 'danger'
                }
                label={t(`importExport.statuses.${commitResult.status}`)}
              />
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <Alert
              variant={
                commitResult.status === 'completed'
                  ? 'success'
                  : commitResult.status === 'completed_with_errors'
                    ? 'warning'
                    : commitResult.status === 'cancelled'
                      ? 'info'
                      : 'destructive'
              }
              role="status"
            >
              <AlertDescription data-testid="import-commit-summary-text">
                {(() => {
                  const suffix = isOpeningStock ? 'OpeningStock' : '';
                  const params = {
                    succeeded: commitResult.succeededRows,
                    skipped: commitResult.skippedRows,
                    failed: commitResult.invalidRows + commitResult.failedRows,
                    transactions: commitResult.transactionsCreated,
                  };
                  switch (commitResult.status) {
                    case 'completed':
                      return t(`importExport.workflow.summaryCompleted${suffix}`, params);
                    case 'completed_with_errors':
                      return t(`importExport.workflow.summaryCompletedWithErrors${suffix}`, params);
                    case 'cancelled':
                      return t(`importExport.workflow.summaryCancelled${suffix}`);
                    default:
                      return t(`importExport.workflow.summaryFailed${suffix}`, params);
                  }
                })()}
              </AlertDescription>
            </Alert>

            {isOpeningStock && commitResult.transactions.length > 0 ? (
              <section aria-labelledby="import-posted-transactions-title">
                <h3 id="import-posted-transactions-title" className="mb-2 text-sm font-medium">
                  {t('importExport.workflow.postedTransactionsTitle')}
                </h3>
                <ul
                  className="text-muted-foreground space-y-1 text-xs"
                  data-testid="import-posted-transactions"
                >
                  {commitResult.transactions.map((tx) => (
                    <li key={tx.transactionId} className="font-mono break-all">
                      {t('importExport.workflow.postedTransactionItem', {
                        number: tx.transactionNumber ?? tx.transactionId,
                        sku: tx.productSku ?? tx.productId,
                        rows: tx.rowCount,
                      })}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setFile(null);
                setResult(null);
                resetWorkflowState(true);
              }}
              data-testid="import-start-new-button"
            >
              {t('importExport.workflow.startNewButton')}
            </Button>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
