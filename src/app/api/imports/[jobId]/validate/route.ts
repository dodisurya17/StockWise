import { NextResponse } from 'next/server';
import { mapServerError } from '@/lib/actions/error-mapper';
import { httpStatusForImportActionCode } from '@/lib/import-export/http';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import { uuidSchema } from '@/lib/validations/common';

/**
 * POST /api/imports/[jobId]/validate
 *
 * Runs authoritative server-side validation across all staged rows for the job via
 * `rpc_finalize_import_validation` (Products and Opening Stock). Locks validated payloads
 * against further mutation.
 */
export async function POST(_request: Request, context: { params: Promise<{ jobId: string }> }) {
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

    const { data, error } = await owner.supabase.rpc('rpc_finalize_import_validation', {
      p_import_job_id: idParsed.data,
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
          totalRows: Number(record.total_rows ?? 0),
          validRows: Number(record.valid_rows ?? 0),
          creatableRows: Number(record.creatable_rows ?? 0),
          duplicateSkipRows: Number(record.duplicate_skip_rows ?? 0),
          invalidRows: Number(record.invalid_rows ?? 0),
          totalGroups: Number(record.total_groups ?? 0),
          validGroups: Number(record.valid_groups ?? 0),
          duplicateSkipGroups: Number(record.duplicate_skip_groups ?? 0),
          invalidGroups: Number(record.invalid_groups ?? 0),
          errorSummary: Array.isArray(record.error_summary) ? record.error_summary : [],
          validatedAt: String(record.validated_at ?? ''),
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
