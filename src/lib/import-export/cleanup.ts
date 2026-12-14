import 'server-only';
import type { PostgrestError } from '@supabase/supabase-js';
import type { AuthenticatedOwnerContext } from '@/lib/security/owner';

export const IMPORT_CLEANUP_DEFAULT_LIMIT = 50;
export const IMPORT_CLEANUP_MAX_LIMIT = 200;

export interface ImportStorageCleanupCandidate {
  jobId: string;
  storagePath: string;
}

export interface ImportStorageCleanupResult {
  expiredCount: number;
  finalizedPartialCount: number;
  candidatesFound: number;
  cleanedCount: number;
  failedCleanupCount: number;
  cleanedJobIds: string[];
  failedJobIds: string[];
}

export type RunImportStorageCleanupOutcome =
  { ok: true; data: ImportStorageCleanupResult } | { ok: false; error: PostgrestError | Error };

/**
 * Executes the authoritative, idempotent, Owner-scoped import cleanup & Storage-deletion retry loop:
 *   1. Calls `rpc_expire_stale_import_jobs(limit)` — enforces Owner + Maintenance Gate while
 *      remaining operable when `import_export = false`. Returns all terminal jobs whose
 *      `storage_cleaned_at IS NULL` (including failed verifications whose earlier Storage delete failed).
 *   2. Removes each candidate object from `stockwise-temp` using the Owner's authenticated client.
 *   3. Marks `storage_cleaned_at` ONLY for jobs whose Storage deletion succeeded (`rpc_mark_import_storage_cleaned`).
 *      Any failed deletions stay `storage_cleaned_at IS NULL` for a subsequent safe retry.
 */
export async function runImportStorageCleanup(
  owner: Pick<AuthenticatedOwnerContext, 'supabase'>,
  options?: { limit?: number },
): Promise<RunImportStorageCleanupOutcome> {
  const limit = options?.limit ?? IMPORT_CLEANUP_DEFAULT_LIMIT;

  const { data: expireData, error: expireError } = await owner.supabase.rpc(
    'rpc_expire_stale_import_jobs',
    { p_limit: limit },
  );

  if (expireError || !expireData || typeof expireData !== 'object' || Array.isArray(expireData)) {
    return {
      ok: false,
      error: expireError ?? new Error('Unexpected response from rpc_expire_stale_import_jobs.'),
    };
  }

  const record = expireData as Record<string, unknown>;
  const expiredCount = Number(record.expired_count ?? 0);
  const finalizedPartialCount = Number(record.finalized_partial_count ?? 0);
  const rawCandidates = Array.isArray(record.storage_cleanup_candidates)
    ? record.storage_cleanup_candidates
    : [];

  const candidates: ImportStorageCleanupCandidate[] = rawCandidates
    .filter(
      (entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null,
    )
    .map((entry) => ({
      jobId: String(entry.job_id ?? ''),
      storagePath: String(entry.storage_path ?? ''),
    }))
    .filter((c) => c.jobId.length > 0 && c.storagePath.startsWith('imports/'));

  const cleanedJobIds: string[] = [];
  const failedJobIds: string[] = [];

  for (const candidate of candidates) {
    const { error: removeError } = await owner.supabase.storage
      .from('stockwise-temp')
      .remove([candidate.storagePath]);

    if (removeError) {
      failedJobIds.push(candidate.jobId);
    } else {
      cleanedJobIds.push(candidate.jobId);
    }
  }

  let cleanedCount = 0;
  if (cleanedJobIds.length > 0) {
    const { data: markedCount, error: markError } = await owner.supabase.rpc(
      'rpc_mark_import_storage_cleaned',
      { p_import_job_ids: cleanedJobIds },
    );

    if (markError) {
      return { ok: false, error: markError };
    }
    cleanedCount = Number(markedCount ?? 0);
  }

  return {
    ok: true,
    data: {
      expiredCount,
      finalizedPartialCount,
      candidatesFound: candidates.length,
      cleanedCount,
      failedCleanupCount: failedJobIds.length,
      cleanedJobIds,
      failedJobIds,
    },
  };
}
