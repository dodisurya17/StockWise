import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import { mapServerError } from '@/lib/actions/error-mapper';
import { validateImportFile } from '@/lib/import-export/file-validation';
import { IMPORT_MAX_FILE_BYTES } from '@/lib/import-export/limits';
import { type AuthenticatedOwnerContext, requireAuthenticatedOwner } from '@/lib/security/owner';
import { uuidSchema } from '@/lib/validations/common';
import type { Json } from '@/types/database';

function httpStatusForActionCode(code: string): number {
  switch (code) {
    case 'UNAUTHENTICATED':
      return 401;
    case 'FORBIDDEN':
    case 'FEATURE_DISABLED':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'IDEMPOTENCY_CONFLICT':
    case 'CONFLICT_DUPLICATE':
    case 'IMPORT_INVALID_STATE':
      return 409;
    case 'MAINTENANCE_ACTIVE':
      return 503;
    default:
      return 400;
  }
}

async function handleSourceValidationFailure(params: {
  owner: AuthenticatedOwnerContext;
  jobId: string;
  storagePath: string;
  errorCode: string;
  errorDetails: { [key: string]: Json | undefined };
  rejectionReason: string;
  headers: Record<string, string>;
}): Promise<NextResponse> {
  const { owner, jobId, storagePath, errorCode, errorDetails, rejectionReason, headers } = params;

  // 1. Atomically transition DB job to 'failed' FIRST (enforces Owner + Maintenance + Feature + state)
  //    so RLS immediately closes further uploads. NEVER delete storage if this RPC fails.
  const { error: failRpcError } = await owner.supabase.rpc('rpc_fail_import_source_verification', {
    p_import_job_id: jobId,
    p_error_code: errorCode,
    p_error_details: errorDetails,
  });

  if (failRpcError) {
    const mapped = mapServerError(failRpcError);
    return NextResponse.json(mapped, {
      status: mapped.ok ? 500 : httpStatusForActionCode(mapped.code),
      headers,
    });
  }

  // 2. Only after DB rejection succeeded, remove the temporary object from stockwise-temp.
  let storageCleaned = false;
  const { error: removeError } = await owner.supabase.storage
    .from('stockwise-temp')
    .remove([storagePath]);

  // 3. Only mark storage_cleaned_at AFTER confirmed deletion; preserve retryable NULL state on error.
  if (!removeError) {
    const { data: cleanedCount, error: cleanRpcError } = await owner.supabase.rpc(
      'rpc_mark_import_storage_cleaned',
      {
        p_import_job_ids: [jobId],
      },
    );
    if (!cleanRpcError && Number(cleanedCount ?? 0) >= 1) {
      storageCleaned = true;
    }
  }

  return NextResponse.json(
    {
      ok: false,
      code: 'VALIDATION_ERROR',
      reason: rejectionReason,
      messageKey: `importExport.rejection.${rejectionReason}`,
      storageCleaned,
    },
    { status: 422, headers },
  );
}

/**
 * POST /api/imports/[jobId]/verify
 *
 * Authoritatively downloads the uploaded object from `stockwise-temp` under the Owner's
 * authenticated client, runs byte-level validation (`validateImportFile`: UTF-8 / ZIP /
 * anti-macro / anti-OLE2 / anti-bomb), computes SHA-256, and locks the job via
 * `rpc_mark_import_source_verified` (denying all subsequent Storage uploads/overwrites).
 *
 * On validation failure, `rpc_fail_import_source_verification` is ALWAYS executed and checked
 * first before removing the Storage object; `rpc_mark_import_storage_cleaned` is called only
 * after confirmed deletion so failed deletes remain safely retryable.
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

    // Fail fast on active maintenance before touching Storage
    const { data: opStatus, error: opStatusError } = await owner.supabase.rpc(
      'rpc_get_system_operation_status',
    );
    if (opStatusError) {
      const mapped = mapServerError(opStatusError);
      return NextResponse.json(mapped, {
        status: mapped.ok ? 500 : httpStatusForActionCode(mapped.code),
        headers,
      });
    }
    const opState =
      opStatus && typeof opStatus === 'object' && !Array.isArray(opStatus)
        ? String((opStatus as Record<string, unknown>).state ?? 'idle')
        : 'idle';
    if (opState !== 'idle') {
      return NextResponse.json(
        { ok: false, code: 'MAINTENANCE_ACTIVE', messageKey: 'errors.maintenanceActive' },
        { status: 503, headers },
      );
    }

    // Verify feature flag before downloading from storage
    const { data: flagRow } = await owner.supabase
      .from('feature_flags')
      .select('enabled')
      .eq('feature_key', 'import_export')
      .maybeSingle();

    if (!flagRow?.enabled) {
      return NextResponse.json(
        { ok: false, code: 'FEATURE_DISABLED', messageKey: 'errors.importExportDisabled' },
        { status: 403, headers },
      );
    }

    const { data: job, error: jobError } = await owner.supabase
      .from('import_jobs')
      .select(
        'id, original_filename, storage_path, status, source_verified_at, file_sha256, file_size_bytes',
      )
      .eq('id', idParsed.data)
      .maybeSingle();

    if (jobError) {
      const mapped = mapServerError(jobError);
      return NextResponse.json(mapped, {
        status: mapped.ok ? 500 : httpStatusForActionCode(mapped.code),
        headers,
      });
    }

    if (!job) {
      return NextResponse.json(
        { ok: false, code: 'NOT_FOUND', messageKey: 'errors.notFound' },
        { status: 404, headers },
      );
    }

    // Authoritative idempotent replay through the RPC (enforces Owner + Maintenance + Feature + Job lock)
    if (job.source_verified_at && job.file_sha256 && job.file_size_bytes) {
      const { data: replayData, error: replayError } = await owner.supabase.rpc(
        'rpc_mark_import_source_verified',
        {
          p_import_job_id: job.id,
          p_file_size_bytes: job.file_size_bytes,
          p_file_sha256: job.file_sha256,
        },
      );

      if (
        replayError ||
        !replayData ||
        typeof replayData !== 'object' ||
        Array.isArray(replayData)
      ) {
        const mapped = mapServerError(replayError);
        return NextResponse.json(mapped, {
          status: mapped.ok ? 500 : httpStatusForActionCode(mapped.code),
          headers,
        });
      }

      const replayRecord = replayData as Record<string, unknown>;
      return NextResponse.json(
        {
          ok: true,
          data: {
            jobId: String(replayRecord.job_id),
            status: String(replayRecord.status),
            fileSizeBytes: Number(replayRecord.file_size_bytes),
            fileSha256: String(replayRecord.file_sha256),
            sourceVerifiedAt: String(replayRecord.source_verified_at),
            idempotentReplay: Boolean(replayRecord.idempotent_replay),
          },
        },
        { status: 200, headers },
      );
    }

    if (job.status !== 'uploaded') {
      return NextResponse.json(
        { ok: false, code: 'IMPORT_INVALID_STATE', messageKey: 'errors.importInvalidState' },
        { status: 409, headers },
      );
    }

    const { data: blob, error: downloadError } = await owner.supabase.storage
      .from('stockwise-temp')
      .download(job.storage_path);

    if (downloadError || !blob) {
      return NextResponse.json(
        { ok: false, code: 'NOT_FOUND', messageKey: 'errors.importSourceFileMissing' },
        { status: 404, headers },
      );
    }

    if (blob.size > IMPORT_MAX_FILE_BYTES) {
      return handleSourceValidationFailure({
        owner,
        jobId: job.id,
        storagePath: job.storage_path,
        errorCode: 'SOURCE_FILE_TOO_LARGE',
        errorDetails: { size_bytes: blob.size },
        rejectionReason: 'file_too_large',
        headers,
      });
    }

    const bytes = new Uint8Array(await blob.arrayBuffer());
    const validation = validateImportFile(
      { filename: job.original_filename, sizeBytes: bytes.length },
      bytes,
    );

    if (!validation.ok) {
      return handleSourceValidationFailure({
        owner,
        jobId: job.id,
        storagePath: job.storage_path,
        errorCode: `SOURCE_${validation.reason.toUpperCase()}`,
        errorDetails: { reason: validation.reason, size_bytes: bytes.length },
        rejectionReason: validation.reason,
        headers,
      });
    }

    const sha256 = createHash('sha256').update(bytes).digest('hex');

    const { data: verifiedData, error: verifyRpcError } = await owner.supabase.rpc(
      'rpc_mark_import_source_verified',
      {
        p_import_job_id: job.id,
        p_file_size_bytes: bytes.length,
        p_file_sha256: sha256,
      },
    );

    if (
      verifyRpcError ||
      !verifiedData ||
      typeof verifiedData !== 'object' ||
      Array.isArray(verifiedData)
    ) {
      const mapped = mapServerError(verifyRpcError);
      return NextResponse.json(mapped, {
        status: mapped.ok ? 500 : httpStatusForActionCode(mapped.code),
        headers,
      });
    }

    const record = verifiedData as Record<string, unknown>;
    return NextResponse.json(
      {
        ok: true,
        data: {
          jobId: String(record.job_id),
          status: String(record.status),
          fileSizeBytes: Number(record.file_size_bytes),
          fileSha256: String(record.file_sha256),
          sourceVerifiedAt: String(record.source_verified_at),
          idempotentReplay: Boolean(record.idempotent_replay),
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
