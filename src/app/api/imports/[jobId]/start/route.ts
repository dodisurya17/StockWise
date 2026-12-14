import { NextResponse } from 'next/server';
import { z } from 'zod';
import { mapServerError } from '@/lib/actions/error-mapper';
import { httpStatusForImportActionCode } from '@/lib/import-export/http';
import {
  IMPORT_LEASE_DEFAULT_SECONDS,
  IMPORT_LEASE_MAX_SECONDS,
  IMPORT_LEASE_MIN_SECONDS,
} from '@/lib/import-export/limits';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import { uuidSchema } from '@/lib/validations/common';

const startBodySchema = z
  .object({
    leaseSeconds: z
      .number()
      .int()
      .min(IMPORT_LEASE_MIN_SECONDS)
      .max(IMPORT_LEASE_MAX_SECONDS)
      .default(IMPORT_LEASE_DEFAULT_SECONDS),
  })
  .default({ leaseSeconds: IMPORT_LEASE_DEFAULT_SECONDS });

/**
 * POST /api/imports/[jobId]/start
 *
 * Acquires (or safely recovers after lease expiry) an exclusive processing lease for a
 * validated import job via `rpc_start_import_processing`.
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

    const parsed = startBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        { ok: false, code: 'VALIDATION_ERROR', messageKey: 'errors.validationFailed' },
        { status: 400, headers },
      );
    }

    const { data, error } = await owner.supabase.rpc('rpc_start_import_processing', {
      p_import_job_id: idParsed.data,
      p_lease_seconds: parsed.data.leaseSeconds,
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
          leaseToken: String(record.lease_token),
          leaseExpiresAt: String(record.lease_expires_at),
          resumed: Boolean(record.resumed),
          remainingValidRows: Number(record.remaining_valid_rows ?? 0),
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
