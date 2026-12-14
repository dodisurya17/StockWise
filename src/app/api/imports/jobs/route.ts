import { NextResponse } from 'next/server';
import { z } from 'zod';
import { mapServerError } from '@/lib/actions/error-mapper';
import { validateImportFileMetadata } from '@/lib/import-export/file-validation';
import {
  IMPORT_DUPLICATE_POLICIES,
  IMPORT_MAX_FILE_BYTES,
  IMPORT_STANDARD_UPLOAD_MAX_BYTES,
  IMPORT_TYPES,
} from '@/lib/import-export/limits';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import { uuidSchema } from '@/lib/validations/common';

const createImportJobBodySchema = z.object({
  importType: z.enum(IMPORT_TYPES),
  filename: z.string().trim().min(1).max(255),
  fileSizeBytes: z.number().int().positive().max(IMPORT_MAX_FILE_BYTES),
  duplicatePolicy: z.enum(IMPORT_DUPLICATE_POLICIES).default('reject'),
  idempotencyKey: uuidSchema,
});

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
    case 'IMPORT_LEASE_ACTIVE':
    case 'IMPORT_INVALID_STATE':
      return 409;
    case 'MAINTENANCE_ACTIVE':
      return 503;
    case 'IMPORT_WORKER_NOT_READY':
      return 501;
    default:
      return 400;
  }
}

/**
 * POST /api/imports/jobs
 *
 * Server-authorized import job reservation for direct authenticated browser upload
 * to `stockwise-temp` (standard upload <= 6 MB; authenticated TUS > 6 MB..10 MB).
 * Never issues 2-hour non-revocable signed upload URLs and never uses SUPABASE_SECRET_KEY.
 */
export async function POST(request: Request) {
  const headers = { 'Cache-Control': 'no-store' };

  try {
    const owner = await requireAuthenticatedOwner();

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { ok: false, code: 'VALIDATION_ERROR', messageKey: 'errors.validationFailed' },
        { status: 400, headers },
      );
    }

    const parsed = createImportJobBodySchema.safeParse(body);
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

    const metaCheck = validateImportFileMetadata({
      filename: parsed.data.filename,
      sizeBytes: parsed.data.fileSizeBytes,
    });
    if (!metaCheck.ok) {
      return NextResponse.json(
        {
          ok: false,
          code: 'VALIDATION_ERROR',
          reason: metaCheck.reason,
          messageKey: `importExport.rejection.${metaCheck.reason}`,
        },
        { status: 422, headers },
      );
    }

    const { data, error } = await owner.supabase.rpc('rpc_create_import_job', {
      p_import_type: parsed.data.importType,
      p_file_format: metaCheck.format,
      p_original_filename: parsed.data.filename,
      p_file_size_bytes: parsed.data.fileSizeBytes,
      p_duplicate_policy: parsed.data.duplicatePolicy,
      p_idempotency_key: parsed.data.idempotencyKey,
    });

    if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
      const mapped = mapServerError(error);
      const status = mapped.ok ? 500 : httpStatusForActionCode(mapped.code);
      return NextResponse.json(mapped, { status, headers });
    }

    const record = data as Record<string, unknown>;
    const uploadStrategy =
      parsed.data.fileSizeBytes > IMPORT_STANDARD_UPLOAD_MAX_BYTES ? 'tus' : 'standard';

    return NextResponse.json(
      {
        ok: true,
        data: {
          jobId: String(record.job_id),
          importType: String(record.import_type),
          fileFormat: String(record.file_format),
          storageBucket: 'stockwise-temp',
          storagePath: String(record.storage_path),
          uploadStrategy,
          maxBytes: IMPORT_MAX_FILE_BYTES,
          status: String(record.status),
          duplicatePolicy: String(record.duplicate_policy),
          expiresAt: String(record.expires_at),
          idempotentReplay: Boolean(record.idempotent_replay),
        },
      },
      { status: record.idempotent_replay ? 200 : 201, headers },
    );
  } catch (error) {
    const mapped = mapServerError(error);
    const status = mapped.ok ? 500 : httpStatusForActionCode(mapped.code);
    return NextResponse.json(mapped, { status, headers });
  }
}
