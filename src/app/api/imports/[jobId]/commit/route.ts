import { NextResponse } from 'next/server';
import { z } from 'zod';
import { mapServerError } from '@/lib/actions/error-mapper';
import { httpStatusForImportActionCode } from '@/lib/import-export/http';
import {
  IMPORT_COMMIT_MAX_GROUPS_PER_CHUNK,
  IMPORT_COMMIT_MAX_ROWS_PER_CHUNK,
} from '@/lib/import-export/limits';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import { uuidSchema } from '@/lib/validations/common';

const commitBodySchema = z.object({
  leaseToken: uuidSchema,
  maxGroups: z.number().int().min(1).max(100).default(IMPORT_COMMIT_MAX_GROUPS_PER_CHUNK),
  maxRows: z.number().int().min(1).max(500).default(IMPORT_COMMIT_MAX_ROWS_PER_CHUNK),
});

/**
 * POST /api/imports/[jobId]/commit
 *
 * Commits the next bounded chunk of validated rows under an active processing lease via
 * `rpc_commit_import_chunk`. Products Import creates products & barcodes atomically per row;
 * Opening Stock Import posts one atomic `opening_stock` inventory transaction per product group
 * through `rpc_create_and_post_inventory_transaction`.
 */
export async function POST(request: Request, context: { params: Promise<{ jobId: string }> }) {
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

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { ok: false, code: 'VALIDATION_ERROR', messageKey: 'errors.validationFailed' },
        { status: 400, headers },
      );
    }

    const parsed = commitBodySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          ok: false,
          code: 'VALIDATION_ERROR',
          messageKey: 'errors.validationFailed',
          fieldErrors: parsed.error.flatten().fieldErrors,
        },
        { status: 400, headers },
      );
    }

    const { data, error } = await owner.supabase.rpc('rpc_commit_import_chunk', {
      p_import_job_id: idParsed.data,
      p_lease_token: parsed.data.leaseToken,
      p_max_groups: parsed.data.maxGroups,
      p_max_rows: parsed.data.maxRows,
    });

    if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
      const mapped = mapServerError(error);
      return NextResponse.json(mapped, {
        status: mapped.ok ? 500 : httpStatusForImportActionCode(mapped.code),
        headers,
      });
    }

    const record = data as Record<string, unknown>;
    const rawTxs = Array.isArray(record.chunk_transactions)
      ? (record.chunk_transactions as Record<string, unknown>[])
      : [];

    return NextResponse.json(
      {
        ok: true,
        data: {
          jobId: String(record.job_id),
          status: String(record.status),
          chunkProcessed: Number(record.chunk_processed ?? 0),
          chunkSucceeded: Number(record.chunk_succeeded ?? 0),
          chunkSkipped: Number(record.chunk_skipped ?? 0),
          chunkFailed: Number(record.chunk_failed ?? 0),
          chunkGroupsProcessed: Number(record.chunk_groups_processed ?? 0),
          chunkGroupsSucceeded: Number(record.chunk_groups_succeeded ?? 0),
          chunkGroupsSkipped: Number(record.chunk_groups_skipped ?? 0),
          chunkGroupsFailed: Number(record.chunk_groups_failed ?? 0),
          chunkTransactions: rawTxs.map((tx) => ({
            productId: String(tx.product_id ?? ''),
            productSku: tx.product_sku ? String(tx.product_sku) : null,
            productName: tx.product_name ? String(tx.product_name) : null,
            transactionId: String(tx.transaction_id ?? ''),
            transactionNumber: tx.transaction_number ? String(tx.transaction_number) : null,
            rowCount: Number(tx.row_count ?? 0),
            idempotentReplay: Boolean(tx.idempotent_replay),
          })),
          transactionsCreated: Number(record.transactions_created ?? 0),
          remainingValidRows: Number(record.remaining_valid_rows ?? 0),
          remainingValidGroups: Number(record.remaining_valid_groups ?? 0),
          totalRows: Number(record.total_rows ?? 0),
          validRows: Number(record.valid_rows ?? 0),
          invalidRows: Number(record.invalid_rows ?? 0),
          processedRows: Number(record.processed_rows ?? 0),
          succeededRows: Number(record.succeeded_rows ?? 0),
          skippedRows: Number(record.skipped_rows ?? 0),
          failedRows: Number(record.failed_rows ?? 0),
          errorSummary: Array.isArray(record.error_summary) ? record.error_summary : [],
          done: Boolean(record.done),
        },
      },
      { status: 200, headers },
    );
  } catch (error) {
    const mapped = mapServerError(error);
    return NextResponse.json(mapped, {
      status: mapped.ok ? 500 : httpStatusForImportActionCode(mapped.code),
      headers,
    });
  }
}
