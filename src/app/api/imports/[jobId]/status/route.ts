import { NextResponse } from 'next/server';
import { mapServerError } from '@/lib/actions/error-mapper';
import { httpStatusForImportActionCode } from '@/lib/import-export/http';
import {
  type ImportJobAuthoritativeStatus,
  type ProcessedImportRowLike,
  isTerminalImportJobStatus,
  summarizeCommittedTransactions,
} from '@/lib/import-export/job-status';
import {
  IMPORT_ERROR_HISTORY_MAX_LIMIT,
  type ImportJobStatus,
  type ImportType,
} from '@/lib/import-export/limits';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import { uuidSchema } from '@/lib/validations/common';

/** 10,000 staged rows / 500 per page = 20 pages; the bound only guards against a runaway loop. */
const MAX_PAGES = 40;

/**
 * GET /api/imports/[jobId]/status
 *
 * Owner-only, strictly READ-ONLY authoritative job state for lost-response recovery. After a
 * `/commit` response is lost, the workspace asks the database what actually happened instead of
 * guessing: a terminal job is rendered as its real summary and is never committed again.
 *
 * Reuses the Owner-only `rpc_get_import_job_errors` read with the
 * `processed` filter, so it inherits that RPC's read-only maintenance / disabled-feature
 * exception. It cannot acquire leases, change job state, or touch inventory.
 */
export async function GET(_request: Request, context: { params: Promise<{ jobId: string }> }) {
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

    let after = 0;
    let rawJob: Record<string, unknown> | null = null;
    const processedRows: ProcessedImportRowLike[] = [];

    for (let page = 0; page < MAX_PAGES; page += 1) {
      const { data, error } = await owner.supabase.rpc('rpc_get_import_job_errors', {
        p_import_job_id: idParsed.data,
        p_after_row_number: after,
        p_limit: IMPORT_ERROR_HISTORY_MAX_LIMIT,
        p_status_filter: ['processed'],
      });

      if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
        const mapped = mapServerError(error);
        return NextResponse.json(mapped, {
          status: mapped.ok ? 500 : httpStatusForImportActionCode(mapped.code),
          headers,
        });
      }

      const record = data as Record<string, unknown>;
      rawJob = (record.job ?? {}) as Record<string, unknown>;

      // Products jobs never link transactions; one page is enough to read the job counters.
      if (rawJob.import_type !== 'opening_stock') break;

      const rows = Array.isArray(record.rows) ? (record.rows as Record<string, unknown>[]) : [];
      for (const row of rows) {
        processedRows.push({
          rowNumber: Number(row.row_number ?? 0),
          targetProductId: row.target_product_id ? String(row.target_product_id) : null,
          targetProductSku: row.target_product_sku ? String(row.target_product_sku) : null,
          targetProductName: row.target_product_name ? String(row.target_product_name) : null,
          createdTransactionId: row.created_transaction_id
            ? String(row.created_transaction_id)
            : null,
          createdTransactionNumber: row.created_transaction_number
            ? String(row.created_transaction_number)
            : null,
        });
      }

      const next = record.next_after_row_number;
      if (!record.has_more || typeof next !== 'number' || next <= after) break;
      after = next;
    }

    const job = rawJob ?? {};
    const status = String(job.status ?? 'uploaded') as ImportJobStatus;
    const transactions = summarizeCommittedTransactions(processedRows);
    const result: ImportJobAuthoritativeStatus = {
      jobId: String(job.id ?? idParsed.data),
      importType: String(job.import_type ?? 'products') as ImportType,
      status,
      terminal: isTerminalImportJobStatus(status),
      totalRows: Number(job.total_rows ?? 0),
      validRows: Number(job.valid_rows ?? 0),
      invalidRows: Number(job.invalid_rows ?? 0),
      processedRows: Number(job.processed_rows ?? 0),
      succeededRows: Number(job.succeeded_rows ?? 0),
      skippedRows: Number(job.skipped_rows ?? 0),
      failedRows: Number(job.failed_rows ?? 0),
      transactions,
      transactionsCreated: transactions.length,
    };

    return NextResponse.json({ ok: true, data: result }, { status: 200, headers });
  } catch (error) {
    const mapped = mapServerError(error);
    return NextResponse.json(mapped, {
      status: mapped.ok ? 500 : httpStatusForImportActionCode(mapped.code),
      headers,
    });
  }
}
