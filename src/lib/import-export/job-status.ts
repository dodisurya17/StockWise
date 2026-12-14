import type { ImportChunkTransactionItem } from '@/lib/import-export/errors';
import type { ImportJobStatus, ImportType } from '@/lib/import-export/limits';

/**
 * Lost-response recovery (Phase 4D): statuses after which a job can never be processed again.
 * A retry that meets one of these must render the authoritative result, never re-commit.
 */
export const IMPORT_TERMINAL_JOB_STATUSES = [
  'completed',
  'completed_with_errors',
  'failed',
  'cancelled',
  'expired',
] as const satisfies readonly ImportJobStatus[];

export function isTerminalImportJobStatus(status: string): boolean {
  return (IMPORT_TERMINAL_JOB_STATUSES as readonly string[]).includes(status);
}

/** Authoritative, read-only job state used to recover the UI after a lost `/commit` response. */
export interface ImportJobAuthoritativeStatus {
  jobId: string;
  importType: ImportType;
  status: ImportJobStatus;
  terminal: boolean;
  totalRows: number;
  validRows: number;
  invalidRows: number;
  processedRows: number;
  succeededRows: number;
  skippedRows: number;
  failedRows: number;
  /** Opening Stock only: every posted transaction, one per product group, in first-row order. */
  transactions: ImportChunkTransactionItem[];
  /** Opening Stock only: distinct transactions linked to the job's rows (same rule as the worker). */
  transactionsCreated: number;
}

export interface ProcessedImportRowLike {
  rowNumber: number;
  targetProductId: string | null;
  targetProductSku: string | null;
  targetProductName: string | null;
  createdTransactionId: string | null;
  createdTransactionNumber: string | null;
}

/**
 * Groups processed rows by their linked inventory transaction. Mirrors the worker's
 * `count(DISTINCT created_transaction_id)`, so the recovered summary equals the live one.
 */
export function summarizeCommittedTransactions(
  rows: readonly ProcessedImportRowLike[],
): ImportChunkTransactionItem[] {
  const byTransaction = new Map<string, ImportChunkTransactionItem>();
  const ordered = [...rows].sort((a, b) => a.rowNumber - b.rowNumber);
  for (const row of ordered) {
    if (!row.createdTransactionId) continue;
    const existing = byTransaction.get(row.createdTransactionId);
    if (existing) {
      existing.rowCount += 1;
      continue;
    }
    byTransaction.set(row.createdTransactionId, {
      productId: row.targetProductId ?? '',
      productSku: row.targetProductSku,
      productName: row.targetProductName,
      transactionId: row.createdTransactionId,
      transactionNumber: row.createdTransactionNumber,
      rowCount: 1,
      idempotentReplay: false,
    });
  }
  return [...byTransaction.values()];
}
