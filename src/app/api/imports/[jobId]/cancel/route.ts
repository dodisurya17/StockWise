import { NextResponse } from 'next/server';
import { z } from 'zod';
import { mapServerError } from '@/lib/actions/error-mapper';
import { httpStatusForImportActionCode } from '@/lib/import-export/http';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import { uuidSchema } from '@/lib/validations/common';

const cancelBodySchema = z
  .object({
    reason: z.string().trim().max(200).optional(),
  })
  .default({});

/**
 * POST /api/imports/[jobId]/cancel
 *
 * Cancels an unprocessed import job or safely finalizes a partially committed job
 * (`completed_with_errors`, preserving all already-created products/transactions)
 * via `rpc_cancel_or_finalize_import_job`.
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

    let rawBody: unknown = undefined;
    const text = await request.text();
    if (text.trim().length > 0) {
      try {
        rawBody = JSON.parse(text);
      } catch {
        return NextResponse.json(
          { ok: false, code: 'VALIDATION_ERROR', messageKey: 'errors.validationFailed' },
          { status: 400, headers },
        );
      }
    }

    const parsed = cancelBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        { ok: false, code: 'VALIDATION_ERROR', messageKey: 'errors.validationFailed' },
        { status: 400, headers },
      );
    }

    const { data, error } = await owner.supabase.rpc('rpc_cancel_or_finalize_import_job', {
      p_import_job_id: idParsed.data,
      p_reason: parsed.data.reason,
    });

    if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
      const mapped = mapServerError(error);
      return NextResponse.json(mapped, {
        status: mapped.ok ? 500 : httpStatusForImportActionCode(mapped.code),
        headers,
      });
    }

    const record = data as Record<string, unknown>;
    return NextResponse.json(
      {
        ok: true,
        data: {
          jobId: String(record.job_id),
          status: String(record.status),
          processedRows: Number(record.processed_rows ?? 0),
          succeededRows: Number(record.succeeded_rows ?? 0),
          skippedRows: Number(record.skipped_rows ?? 0),
          failedRows: Number(record.failed_rows ?? 0),
          abortedRemainingRows: Number(record.aborted_remaining_rows ?? 0),
          idempotentReplay: Boolean(record.idempotent_replay),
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
