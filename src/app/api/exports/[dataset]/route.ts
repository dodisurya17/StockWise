import { NextResponse } from 'next/server';
import {
  EXPORT_ARCHIVED_FILTER_DATASETS,
  EXPORT_CONTENT_TYPES,
  EXPORT_DATE_RANGE_DATASETS,
  EXPORT_HEADER_BYTE_LENGTH,
  EXPORT_HEADER_DATASET,
  EXPORT_HEADER_LIMIT,
  EXPORT_HEADER_ROW_COUNT,
  EXPORT_HEADER_TRUNCATED,
  EXPORT_HEADER_JSON_ONLY_BARCODES,
  type ExportFormat,
  buildContentDisposition,
  buildExportFilename,
  isExportDataset,
  isExportFormat,
  isIsoCalendarDate,
  serializeExportCsv,
} from '@/lib/import-export/export-format';
import {
  type ExportLocale,
  type ExportResult,
  ExportError,
  businessLocalIsoNow,
  exportInvalidRequest,
  loadExportGate,
  loadImportErrorsExport,
  loadSnapshotExport,
  mapExportError,
} from '@/lib/import-export/export-server';
import { serializeExportXlsx } from '@/lib/import-export/export-xlsx';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import { uuidSchema } from '@/lib/validations/common';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

/**
 * GET /api/exports/[dataset]?format=csv|xlsx[&from=YYYY-MM-DD][&to=YYYY-MM-DD][&includeArchived=true]
 *                           [&jobId=<uuid>][&locale=id|en]
 *
 * Owner-only, read-only data export (M4 Phase 4E). Requires `import_export`; `expiry` also requires
 * `expiry_tracking`. Available during an active backup/maintenance window (Owner decision); fails
 * closed on `recovery_required`, unverifiable status, or a running restore. At most 10,000 rows;
 * truncation is reported via `X-Export-Truncated` / `X-Export-Row-Count`.
 *
 * Snapshot datasets are read by ONE call to `rpc_export_dataset` (SECURITY INVOKER + STABLE), so all
 * related records come from a single consistent database snapshot and no N+1 queries are issued.
 */
export async function GET(request: Request, context: { params: Promise<{ dataset: string }> }) {
  try {
    const owner = await requireAuthenticatedOwner();
    const { dataset } = await context.params;
    const url = new URL(request.url);
    const formatRaw = url.searchParams.get('format') ?? '';
    if (!isExportDataset(dataset) || !isExportFormat(formatRaw)) {
      throw exportInvalidRequest();
    }
    const format: ExportFormat = formatRaw;

    const from = url.searchParams.get('from') || null;
    const to = url.searchParams.get('to') || null;
    if ((from && !isIsoCalendarDate(from)) || (to && !isIsoCalendarDate(to))) {
      throw exportInvalidRequest();
    }
    if (from && to && from > to) {
      throw exportInvalidRequest();
    }
    const usesRange = EXPORT_DATE_RANGE_DATASETS.includes(dataset);
    const includeArchivedRaw = url.searchParams.get('includeArchived');
    if (
      includeArchivedRaw !== null &&
      includeArchivedRaw !== 'true' &&
      includeArchivedRaw !== 'false'
    ) {
      throw exportInvalidRequest();
    }
    const includeArchived =
      EXPORT_ARCHIVED_FILTER_DATASETS.includes(dataset) && includeArchivedRaw === 'true';
    const localeRaw = url.searchParams.get('locale');
    const locale: ExportLocale =
      localeRaw === 'en' || localeRaw === 'id'
        ? localeRaw
        : owner.profile?.preferredLanguage === 'en'
          ? 'en'
          : 'id';

    const gate = await loadExportGate(owner.supabase);
    if (!gate.importExportEnabled) {
      throw new ExportError('FEATURE_DISABLED', 'errors.importExportDisabled', 403);
    }
    if (dataset === 'expiry' && !gate.expiryTrackingEnabled) {
      throw new ExportError('FEATURE_DISABLED', 'errors.expiryTrackingDisabled', 403);
    }

    let result: ExportResult;
    let jobId: string | null = null;
    if (dataset === 'import_errors') {
      const parsed = uuidSchema.safeParse(url.searchParams.get('jobId') ?? '');
      if (!parsed.success) {
        throw exportInvalidRequest();
      }
      jobId = parsed.data;
      result = await loadImportErrorsExport(owner.supabase, {
        jobId,
        locale,
        generatedAt: businessLocalIsoNow(gate.timezone),
      });
    } else {
      result = await loadSnapshotExport(owner.supabase, {
        dataset,
        locationId: gate.locationId,
        includeArchived,
        from: usesRange ? from : null,
        to: usesRange ? to : null,
      });
    }

    const body: Uint8Array =
      format === 'csv'
        ? new TextEncoder().encode(serializeExportCsv(result.table))
        : await serializeExportXlsx(result.table);

    const filename = buildExportFilename({
      dataset,
      format,
      generatedAt: result.generatedAt,
      from: usesRange ? from : null,
      to: usesRange ? to : null,
      jobId,
    });

    return new Response(new Uint8Array(body), {
      status: 200,
      headers: {
        ...NO_STORE,
        'Content-Type': EXPORT_CONTENT_TYPES[format],
        'Content-Disposition': buildContentDisposition(filename, format),
        'Content-Length': String(body.byteLength),
        [EXPORT_HEADER_BYTE_LENGTH]: String(body.byteLength),
        [EXPORT_HEADER_DATASET]: dataset,
        [EXPORT_HEADER_ROW_COUNT]: String(result.rowCount),
        [EXPORT_HEADER_TRUNCATED]: result.truncated ? 'true' : 'false',
        [EXPORT_HEADER_LIMIT]: String(result.limit),
        [EXPORT_HEADER_JSON_ONLY_BARCODES]: String(result.jsonOnlyBarcodes),
      },
    });
  } catch (error) {
    const mapped = mapExportError(error);
    return NextResponse.json(mapped.body, { status: mapped.status, headers: NO_STORE });
  }
}
