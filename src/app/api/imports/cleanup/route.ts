import { NextResponse } from 'next/server';
import { z } from 'zod';
import { mapServerError } from '@/lib/actions/error-mapper';
import {
  IMPORT_CLEANUP_DEFAULT_LIMIT,
  IMPORT_CLEANUP_MAX_LIMIT,
  runImportStorageCleanup,
} from '@/lib/import-export/cleanup';
import { requireAuthenticatedOwner } from '@/lib/security/owner';

const cleanupRequestSchema = z
  .object({
    limit: z
      .number()
      .int()
      .min(1)
      .max(IMPORT_CLEANUP_MAX_LIMIT)
      .default(IMPORT_CLEANUP_DEFAULT_LIMIT),
  })
  .default({ limit: IMPORT_CLEANUP_DEFAULT_LIMIT });

function httpStatusForActionCode(code: string): number {
  switch (code) {
    case 'UNAUTHENTICATED':
      return 401;
    case 'FORBIDDEN':
      return 403;
    case 'MAINTENANCE_ACTIVE':
      return 503;
    default:
      return 400;
  }
}

/**
 * POST /api/imports/cleanup
 *
 * Owner-authorized, idempotent cleanup & retry endpoint for stale import jobs and
 * uncleaned temporary objects in `stockwise-temp/imports/*`.
 * - Enforces Owner authorization and Maintenance Gate (`55P03` -> 503).
 * - Intentionally remains operable when `import_export = false` so orphaned temporary
 *   files from earlier failed/terminal jobs can always be cleaned up.
 * - Uses the Owner's authenticated Supabase client (zero SUPABASE_SECRET_KEY).
 */
export async function POST(request: Request) {
  const headers = { 'Cache-Control': 'no-store' };

  try {
    const owner = await requireAuthenticatedOwner();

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

    const parsed = cleanupRequestSchema.safeParse(rawBody);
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

    const outcome = await runImportStorageCleanup(owner, { limit: parsed.data.limit });
    if (!outcome.ok) {
      const mapped = mapServerError(outcome.error);
      return NextResponse.json(mapped, {
        status: mapped.ok ? 500 : httpStatusForActionCode(mapped.code),
        headers,
      });
    }

    return NextResponse.json(
      {
        ok: true,
        data: outcome.data,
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
