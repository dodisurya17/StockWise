import { NextResponse } from 'next/server';
import { z } from 'zod';
import { mapServerError } from '@/lib/actions/error-mapper';
import { httpStatusForImportActionCode } from '@/lib/import-export/http';
import {
  IMPORT_MAX_DATA_ROWS,
  IMPORT_STAGING_CHUNK_MAX_BYTES,
  IMPORT_STAGING_CHUNK_MAX_ROWS,
} from '@/lib/import-export/limits';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import { uuidSchema } from '@/lib/validations/common';

const stageRowSchema = z.object({
  rowNumber: z.number().int().min(1).max(IMPORT_MAX_DATA_ROWS),
  rawPayload: z.record(z.string(), z.string()),
});

const stageBodySchema = z.object({
  rows: z.array(stageRowSchema).min(1).max(IMPORT_STAGING_CHUNK_MAX_ROWS),
});

/**
 * POST /api/imports/[jobId]/stage
 *
 * Stages a bounded chunk of parsed rows (`1..500` rows, `<= 1 MB` serialized JSON)
 * into `private.import_job_rows` via `rpc_stage_import_rows`.
 * Replays idempotently when the same `(rowNumber, rawPayload)` is resubmitted; rejects
 * conflicting payloads with 409.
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

    let rawText: string;
    try {
      rawText = await request.text();
    } catch {
      return NextResponse.json(
        { ok: false, code: 'VALIDATION_ERROR', messageKey: 'errors.validationFailed' },
        { status: 400, headers },
      );
    }

    if (new TextEncoder().encode(rawText).byteLength > IMPORT_STAGING_CHUNK_MAX_BYTES) {
      return NextResponse.json(
        { ok: false, code: 'VALIDATION_ERROR', messageKey: 'errors.importChunkTooLarge' },
        { status: 413, headers },
      );
    }

    let body: unknown;
    try {
      body = JSON.parse(rawText);
    } catch {
      return NextResponse.json(
        { ok: false, code: 'VALIDATION_ERROR', messageKey: 'errors.validationFailed' },
        { status: 400, headers },
      );
    }

    const parsed = stageBodySchema.safeParse(body);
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

    const rpcRows = parsed.data.rows.map((row) => ({
      row_number: row.rowNumber,
      raw_payload: row.rawPayload,
    }));

    const { data, error } = await owner.supabase.rpc('rpc_stage_import_rows', {
      p_import_job_id: idParsed.data,
      p_rows: rpcRows,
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
          insertedRows: Number(record.inserted_rows ?? 0),
          replayedRows: Number(record.replayed_rows ?? 0),
          totalRows: Number(record.total_rows ?? 0),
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
