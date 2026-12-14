import { NextResponse } from 'next/server';
import { mapServerError } from '@/lib/actions/error-mapper';
import {
  IMPORT_ERROR_HISTORY_DEFAULT_LIMIT,
  IMPORT_ERROR_HISTORY_MAX_LIMIT,
  IMPORT_ROW_STATUSES,
  type ImportRowStatus,
} from '@/lib/import-export/limits';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import { uuidSchema } from '@/lib/validations/common';

function httpStatusForActionCode(code: string): number {
  switch (code) {
    case 'UNAUTHENTICATED':
      return 401;
    case 'FORBIDDEN':
      return 403;
    case 'NOT_FOUND':
      return 404;
    default:
      return 400;
  }
}

/**
 * GET /api/imports/[jobId]/errors
 *
 * Owner-only read-only error & traceability history with keyset pagination on `row_number`.
 * Intentionally remains available during maintenance AND when `import_export` is disabled
 * (Owner Decision A.4 & Architecture Correction B.1/B.2).
 */
export async function GET(request: Request, context: { params: Promise<{ jobId: string }> }) {
  const headers = { 'Cache-Control': 'no-store' };

  try {
    const owner = await requireAuthenticatedOwner();
    const { jobId } = await context.params;

    const idParsed = uuidSchema.safeParse(jobId);
    if (!idParsed.success) {
      return NextResponse.json(
        { ok: false, code: 'VALIDATION_ERROR', messageKey: 'errors.validationFailed' },
        { status: 400, headers },
      );
    }

    const url = new URL(request.url);
    const afterRaw = url.searchParams.get('afterRowNumber');
    const limitRaw = url.searchParams.get('limit');
    const statusRaw = url.searchParams.get('status');

    const afterRowNumber = afterRaw === null ? 0 : Number.parseInt(afterRaw, 10);
    if (!Number.isInteger(afterRowNumber) || afterRowNumber < 0) {
      return NextResponse.json(
        { ok: false, code: 'VALIDATION_ERROR', messageKey: 'errors.validationFailed' },
        { status: 400, headers },
      );
    }

    const parsedLimit =
      limitRaw === null ? IMPORT_ERROR_HISTORY_DEFAULT_LIMIT : Number.parseInt(limitRaw, 10);
    if (
      !Number.isInteger(parsedLimit) ||
      parsedLimit < 1 ||
      parsedLimit > IMPORT_ERROR_HISTORY_MAX_LIMIT
    ) {
      return NextResponse.json(
        { ok: false, code: 'VALIDATION_ERROR', messageKey: 'errors.validationFailed' },
        { status: 400, headers },
      );
    }

    let statusFilter: ImportRowStatus[] = ['invalid', 'failed', 'skipped'];
    if (statusRaw !== null) {
      if (statusRaw.trim() === '' || statusRaw.trim() === 'all') {
        statusFilter = [];
      } else {
        const parts = statusRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const invalidPart = parts.find(
          (p) => !(IMPORT_ROW_STATUSES as readonly string[]).includes(p),
        );
        if (invalidPart) {
          return NextResponse.json(
            { ok: false, code: 'VALIDATION_ERROR', messageKey: 'errors.validationFailed' },
            { status: 400, headers },
          );
        }
        statusFilter = parts as ImportRowStatus[];
      }
    }

    const { data, error } = await owner.supabase.rpc('rpc_get_import_job_errors', {
      p_import_job_id: idParsed.data,
      p_after_row_number: afterRowNumber,
      p_limit: parsedLimit,
      p_status_filter: statusFilter,
    });

    if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
      const mapped = mapServerError(error);
      return NextResponse.json(mapped, {
        status: mapped.ok ? 500 : httpStatusForActionCode(mapped.code),
        headers,
      });
    }

    const record = data as Record<string, unknown>;
    const rawJob = (record.job ?? {}) as Record<string, unknown>;
    const rawRows = Array.isArray(record.rows) ? (record.rows as Record<string, unknown>[]) : [];

    return NextResponse.json(
      {
        ok: true,
        data: {
          job: {
            id: String(rawJob.id ?? idParsed.data),
            importType: String(rawJob.import_type ?? 'products'),
            fileFormat: String(rawJob.file_format ?? 'csv'),
            originalFilename: String(rawJob.original_filename ?? ''),
            status: String(rawJob.status ?? 'uploaded'),
            duplicatePolicy: String(rawJob.duplicate_policy ?? 'reject'),
            totalRows: Number(rawJob.total_rows ?? 0),
            validRows: Number(rawJob.valid_rows ?? 0),
            invalidRows: Number(rawJob.invalid_rows ?? 0),
            processedRows: Number(rawJob.processed_rows ?? 0),
            succeededRows: Number(rawJob.succeeded_rows ?? 0),
            skippedRows: Number(rawJob.skipped_rows ?? 0),
            failedRows: Number(rawJob.failed_rows ?? 0),
            errorSummary: Array.isArray(rawJob.error_summary) ? rawJob.error_summary : [],
            lastErrorCode: rawJob.last_error_code ? String(rawJob.last_error_code) : null,
            createdAt: String(rawJob.created_at ?? ''),
            validatedAt: rawJob.validated_at ? String(rawJob.validated_at) : null,
            completedAt: rawJob.completed_at ? String(rawJob.completed_at) : null,
            expiresAt: String(rawJob.expires_at ?? ''),
          },
          totalMatching: Number(record.total_matching ?? 0),
          returnedCount: Number(record.returned_count ?? 0),
          hasMore: Boolean(record.has_more),
          nextAfterRowNumber:
            typeof record.next_after_row_number === 'number' ? record.next_after_row_number : null,
          rows: rawRows.map((row) => ({
            id: String(row.id ?? ''),
            rowNumber: Number(row.row_number ?? 0),
            groupKey: row.group_key ? String(row.group_key) : null,
            validationStatus: String(row.validation_status ?? 'invalid'),
            errors: Array.isArray(row.errors) ? row.errors : [],
            rawPayload:
              row.raw_payload && typeof row.raw_payload === 'object'
                ? (row.raw_payload as Record<string, unknown>)
                : {},
            targetProductId: row.target_product_id ? String(row.target_product_id) : null,
            targetProductSku: row.target_product_sku ? String(row.target_product_sku) : null,
            targetProductName: row.target_product_name ? String(row.target_product_name) : null,
            createdProductId: row.created_product_id ? String(row.created_product_id) : null,
            createdTransactionId: row.created_transaction_id
              ? String(row.created_transaction_id)
              : null,
            createdTransactionNumber: row.created_transaction_number
              ? String(row.created_transaction_number)
              : null,
            processedAt: row.processed_at ? String(row.processed_at) : null,
          })),
        },
      },
      { status: 200, headers },
    );
  } catch (error) {
    const mapped = mapServerError(error);
    return NextResponse.json(mapped, {
      status: mapped.ok ? 500 : httpStatusForActionCode(mapped.code),
      headers,
    });
  }
}
