import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createTranslator } from 'next-intl';
import { mapServerError } from '@/lib/actions/error-mapper';
import { type ActionErrorCode, type ActionResult, actionErr } from '@/lib/actions/result';
import { parseSystemOperationStatus } from '@/lib/constants/features';
import { extractStockwiseErrorCode, formatImportRowErrorParams } from '@/lib/import-export/errors';
import {
  EXPORT_COLUMNS,
  EXPORT_MAX_ROWS,
  type ExportSnapshotDataset,
  type ExportTable,
} from '@/lib/import-export/export-format';
import { IMPORT_ERROR_HISTORY_MAX_LIMIT } from '@/lib/import-export/limits';
import type { Database } from '@/types/database';
import enMessages from '../../../messages/en.json';
import idMessages from '../../../messages/id.json';

/** Fallback used by the whole app when no default location row is visible. */
const FALLBACK_LOCATION_ID = '00000000-0000-4000-8000-000000000201';

export type ExportLocale = 'id' | 'en';

export interface ExportResult {
  table: ExportTable;
  rowCount: number;
  truncated: boolean;
  limit: number;
  generatedAt: string;
  jsonOnlyBarcodes: number;
}

/** Thrown for structured, client-safe export failures (never carries SQL text). */
export class ExportError extends Error {
  readonly result: ActionResult<never>;
  constructor(
    readonly code: ActionErrorCode,
    readonly messageKey: string,
    readonly status: number,
  ) {
    super(code);
    this.name = 'ExportError';
    this.result = actionErr(code, messageKey);
  }
}

export function exportSystemUnavailable(): ExportError {
  return new ExportError('MAINTENANCE_ACTIVE', 'importExport.export.errors.systemUnavailable', 503);
}

export function exportInvalidRequest(): ExportError {
  return new ExportError('VALIDATION_ERROR', 'errors.validationFailed', 400);
}

function exportContractMismatch(): ExportError {
  return new ExportError('INTERNAL_ERROR', 'errors.internal', 500);
}

export function httpStatusForExportCode(code: string): number {
  switch (code) {
    case 'UNAUTHENTICATED':
      return 401;
    case 'FORBIDDEN':
    case 'FEATURE_DISABLED':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'MAINTENANCE_ACTIVE':
      return 503;
    case 'INTERNAL_ERROR':
      return 500;
    default:
      return 400;
  }
}

/** Maps any failure to a structured `{ ok:false, code, messageKey }` + HTTP status. */
export function mapExportError(error: unknown): { body: ActionResult<never>; status: number } {
  if (error instanceof ExportError) {
    return { body: error.result, status: error.status };
  }
  const details =
    error && typeof error === 'object' && 'details' in error
      ? String((error as { details?: unknown }).details ?? '')
      : '';
  const detailCode = extractStockwiseErrorCode(details);
  if (detailCode === 'EXPORT_SYSTEM_UNAVAILABLE') {
    const e = exportSystemUnavailable();
    return { body: e.result, status: e.status };
  }
  if (detailCode === 'EXPORT_INVALID_REQUEST') {
    const e = exportInvalidRequest();
    return { body: e.result, status: e.status };
  }
  const mapped = mapServerError(error);
  return { body: mapped, status: mapped.ok ? 500 : httpStatusForExportCode(mapped.code) };
}

export interface ExportGateState {
  locationId: string;
  importExportEnabled: boolean;
  expiryTrackingEnabled: boolean;
  timezone: string;
}

/**
 * Route-level gate (fast, user-friendly). The database function re-checks every gate inside the
 * export snapshot, which is authoritative. Owner decision: active backup/maintenance does NOT block
 * exports; `recovery_required`, unverifiable status, or a running restore fail closed.
 */
export async function loadExportGate(supabase: SupabaseClient<Database>): Promise<ExportGateState> {
  const [flagsRes, locationRes, settingsRes, statusRes] = await Promise.all([
    supabase.from('feature_flags').select('feature_key, enabled'),
    supabase
      .from('locations')
      .select('id')
      .eq('is_default', true)
      .eq('is_active', true)
      .maybeSingle(),
    supabase.from('business_settings').select('timezone').eq('id', 1).maybeSingle(),
    Promise.resolve(supabase.rpc('rpc_get_system_operation_status')).catch(() => ({
      data: null,
      error: { message: 'status_unavailable' },
    })),
  ]);

  if (flagsRes.error) {
    throw flagsRes.error;
  }
  const status = statusRes.error ? null : parseSystemOperationStatus(statusRes.data);
  if (
    !status ||
    (status.state !== 'idle' && status.state !== 'active') ||
    (status.state === 'active' && status.operationType === 'restore')
  ) {
    throw exportSystemUnavailable();
  }

  const flags = new Map((flagsRes.data ?? []).map((r) => [r.feature_key, r.enabled] as const));
  return {
    locationId: locationRes.data?.id ?? FALLBACK_LOCATION_ID,
    importExportEnabled: flags.get('import_export') === true,
    expiryTrackingEnabled: flags.get('expiry_tracking') === true,
    timezone: settingsRes.data?.timezone ?? 'Asia/Jakarta',
  };
}

function asNullableText(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    // The DB contract emits only text/null cells; anything else means the contract drifted.
    throw exportContractMismatch();
  }
  return value;
}

/** One RPC call -> one statement snapshot for every related record of the dataset. */
export async function loadSnapshotExport(
  supabase: SupabaseClient<Database>,
  params: {
    dataset: ExportSnapshotDataset;
    locationId: string;
    includeArchived: boolean;
    from: string | null;
    to: string | null;
    limit?: number;
  },
): Promise<ExportResult> {
  const limit = params.limit ?? EXPORT_MAX_ROWS;
  const { data, error } = await supabase.rpc('rpc_export_dataset', {
    p_dataset: params.dataset,
    p_location_id: params.locationId,
    p_include_archived: params.includeArchived,
    ...(params.from ? { p_from: params.from } : {}),
    ...(params.to ? { p_to: params.to } : {}),
    p_limit: limit,
  });
  if (error) {
    throw error;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw exportContractMismatch();
  }
  const record = data as Record<string, unknown>;
  const expected = EXPORT_COLUMNS[params.dataset];
  const columns = Array.isArray(record.columns) ? record.columns : [];
  if (
    columns.length !== expected.length ||
    columns.some((c, i) => c !== expected[i]?.key) ||
    !Array.isArray(record.rows)
  ) {
    throw exportContractMismatch();
  }
  const rows = (record.rows as unknown[]).map((row) => {
    if (!Array.isArray(row) || row.length !== expected.length) {
      throw exportContractMismatch();
    }
    return row.map(asNullableText);
  });
  const rowCount = Number(record.row_count);
  if (!Number.isInteger(rowCount) || rowCount !== rows.length || rows.length > limit) {
    throw exportContractMismatch();
  }
  return {
    table: { dataset: params.dataset, columns: expected, rows },
    rowCount,
    truncated: record.truncated === true,
    limit,
    generatedAt: typeof record.generated_at === 'string' ? record.generated_at : '',
    jsonOnlyBarcodes:
      typeof record.json_only_secondary_barcodes === 'number'
        ? record.json_only_secondary_barcodes
        : 0,
  };
}

interface RawImportRowError {
  code?: unknown;
  message_key?: unknown;
  field?: unknown;
  params?: unknown;
}

function localizeImportError(
  t: ReturnType<typeof createTranslator>,
  err: RawImportRowError,
): string | null {
  const key = typeof err.message_key === 'string' ? err.message_key : null;
  if (!key || !t.has(key as never)) {
    return null;
  }
  const params = formatImportRowErrorParams(
    err.params && typeof err.params === 'object' && !Array.isArray(err.params)
      ? (err.params as Record<string, unknown>)
      : undefined,
  );
  try {
    return t(key as never, params as never);
  } catch {
    return null;
  }
}

/**
 * Import Errors export for one job, through the existing Owner-only keyset-paginated read
 * (`rpc_get_import_job_errors`). Bounded to `limit` rows (+1 probe). Job rows are immutable once
 * validated/processed, so page-by-page reads stay consistent for a finished job.
 */
export async function loadImportErrorsExport(
  supabase: SupabaseClient<Database>,
  params: { jobId: string; locale: ExportLocale; limit?: number; generatedAt: string },
): Promise<ExportResult> {
  const limit = params.limit ?? EXPORT_MAX_ROWS;
  const t = createTranslator({
    locale: params.locale,
    messages: params.locale === 'en' ? enMessages : idMessages,
  });
  const collected: Array<Array<string | null>> = [];
  let after = 0;
  let hasMore = true;
  const maxPages = Math.ceil((limit + 1) / IMPORT_ERROR_HISTORY_MAX_LIMIT) + 1;

  for (let page = 0; page < maxPages && hasMore && collected.length <= limit; page += 1) {
    const { data, error } = await supabase.rpc('rpc_get_import_job_errors', {
      p_import_job_id: params.jobId,
      p_after_row_number: after,
      p_limit: IMPORT_ERROR_HISTORY_MAX_LIMIT,
      p_status_filter: ['invalid', 'failed', 'skipped'],
    });
    if (error) {
      throw error;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw exportContractMismatch();
    }
    const record = data as Record<string, unknown>;
    const rows = Array.isArray(record.rows) ? (record.rows as Record<string, unknown>[]) : [];
    for (const row of rows) {
      const errors = Array.isArray(row.errors) ? (row.errors as RawImportRowError[]) : [];
      const raw =
        row.raw_payload && typeof row.raw_payload === 'object' && !Array.isArray(row.raw_payload)
          ? (row.raw_payload as Record<string, unknown>)
          : {};
      const rawSku = typeof raw.sku === 'string' ? raw.sku : null;
      collected.push([
        String(Number(row.row_number ?? 0)),
        typeof row.validation_status === 'string' ? row.validation_status : null,
        typeof row.target_product_sku === 'string' ? row.target_product_sku : rawSku,
        errors.map((e) => (typeof e.code === 'string' ? e.code : '')).join('; ') || null,
        errors
          .map((e) => (typeof e.field === 'string' ? e.field : ''))
          .filter(Boolean)
          .join('; ') || null,
        errors
          .map((e) => localizeImportError(t, e) ?? (typeof e.code === 'string' ? e.code : ''))
          .join('; ') || null,
        JSON.stringify(raw),
      ]);
    }
    hasMore = record.has_more === true;
    const next = record.next_after_row_number;
    if (typeof next === 'number' && next > after) {
      after = next;
    } else {
      hasMore = false;
    }
  }

  const truncated = collected.length > limit || (collected.length === limit && hasMore);
  const rows = collected.slice(0, limit);
  return {
    table: { dataset: 'import_errors', columns: EXPORT_COLUMNS.import_errors, rows },
    rowCount: rows.length,
    truncated,
    limit,
    generatedAt: params.generatedAt,
    jsonOnlyBarcodes: 0,
  };
}

/** Business-local ISO timestamp with offset for filenames of non-snapshot exports. */
export function businessLocalIsoNow(timeZone: string, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}`;
}
