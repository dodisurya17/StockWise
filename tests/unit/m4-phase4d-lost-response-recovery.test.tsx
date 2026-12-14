import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import enMessages from '../../messages/en.json';

vi.mock('server-only', () => ({}));

const mockRefresh = vi.fn();
vi.mock('@/lib/i18n/navigation', () => ({
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
  useRouter: () => ({ push: vi.fn(), refresh: mockRefresh, replace: vi.fn() }),
  usePathname: () => '/import-export',
}));

const mockRequireAuthenticatedOwner = vi.fn();
vi.mock('@/lib/security/owner', () => ({
  AuthenticationRequiredError: class extends Error {
    readonly statusCode = 401;
    readonly code = 'UNAUTHENTICATED';
  },
  OwnerAuthorizationError: class extends Error {
    readonly statusCode = 403;
    readonly code = 'FORBIDDEN_NOT_OWNER';
  },
  requireAuthenticatedOwner: (...args: unknown[]) => mockRequireAuthenticatedOwner(...args),
}));

vi.mock('@/lib/import-export/browser-upload', () => ({
  uploadImportFileAuthenticated: vi.fn().mockResolvedValue({ ok: true }),
}));

import { GET as statusRoute } from '@/app/api/imports/[jobId]/status/route';
import { ImportExportWorkspace } from '@/components/import-export/ImportExportWorkspace';
import {
  isTerminalImportJobStatus,
  summarizeCommittedTransactions,
} from '@/lib/import-export/job-status';

const encode = (s: string) => new TextEncoder().encode(s);

beforeAll(() => {
  if (!File.prototype.arrayBuffer) {
    File.prototype.arrayBuffer = function arrayBuffer(this: Blob) {
      return new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(this);
      });
    };
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  mockRefresh.mockReset();
  mockRequireAuthenticatedOwner.mockReset();
});

// ---------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------
describe('job-status helpers', () => {
  it('classifies terminal statuses (never re-committable) vs processable ones', () => {
    for (const s of ['completed', 'completed_with_errors', 'failed', 'cancelled', 'expired']) {
      expect(isTerminalImportJobStatus(s)).toBe(true);
    }
    for (const s of ['uploaded', 'staging', 'validated', 'processing']) {
      expect(isTerminalImportJobStatus(s)).toBe(false);
    }
  });

  it('groups processed rows per linked transaction in first-row order (= count DISTINCT)', () => {
    const row = (n: number, tx: string | null, sku: string) => ({
      rowNumber: n,
      targetProductId: `p-${sku}`,
      targetProductSku: sku,
      targetProductName: `Name ${sku}`,
      createdTransactionId: tx,
      createdTransactionNumber: tx ? `TRX-${tx}` : null,
    });
    const txs = summarizeCommittedTransactions([
      row(4, 'b', 'B'),
      row(1, 'a', 'A'),
      row(3, 'a', 'A'),
      row(2, null, 'X'),
      row(5, 'a', 'A'),
    ]);
    expect(txs).toEqual([
      expect.objectContaining({ transactionId: 'a', transactionNumber: 'TRX-a', rowCount: 3 }),
      expect.objectContaining({ transactionId: 'b', productSku: 'B', rowCount: 1 }),
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// GET /api/imports/[jobId]/status - read-only, authoritative
// ---------------------------------------------------------------------------------------------
describe('GET /api/imports/[jobId]/status', () => {
  const jobId = '22222222-2222-4222-8222-222222222222';
  const ctx = { params: Promise.resolve({ jobId }) };
  const job = (importType: string, status: string) => ({
    id: jobId,
    import_type: importType,
    status,
    total_rows: 3,
    valid_rows: 3,
    invalid_rows: 0,
    processed_rows: 3,
    succeeded_rows: 3,
    skipped_rows: 0,
    failed_rows: 0,
  });
  const processed = (n: number, tx: string, sku: string) => ({
    row_number: n,
    target_product_id: `p-${sku}`,
    target_product_sku: sku,
    target_product_name: sku,
    created_transaction_id: tx,
    created_transaction_number: `TRX-${tx}`,
  });

  it('pages through processed rows with the read-only errors RPC and aggregates all transactions', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          job: job('opening_stock', 'completed'),
          rows: [processed(1, 'a', 'A'), processed(2, 'a', 'A')],
          has_more: true,
          next_after_row_number: 2,
        },
        error: null,
      })
      .mockResolvedValueOnce({
        data: {
          job: job('opening_stock', 'completed'),
          rows: [processed(3, 'b', 'B')],
          has_more: false,
          next_after_row_number: null,
        },
        error: null,
      });
    mockRequireAuthenticatedOwner.mockResolvedValueOnce({ supabase: { rpc } });

    const res = await statusRoute(new Request(`http://x/api/imports/${jobId}/status`), ctx);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(body.data).toMatchObject({
      status: 'completed',
      terminal: true,
      transactionsCreated: 2,
      transactions: [
        { transactionNumber: 'TRX-a', productSku: 'A', rowCount: 2 },
        { transactionNumber: 'TRX-b', productSku: 'B', rowCount: 1 },
      ],
    });
    // Only the read-only RPC is ever called - never commit/start/cancel.
    expect(rpc.mock.calls.map((c) => c[0])).toEqual([
      'rpc_get_import_job_errors',
      'rpc_get_import_job_errors',
    ]);
    expect(rpc.mock.calls[0]![1]).toEqual({
      p_import_job_id: jobId,
      p_after_row_number: 0,
      p_limit: 500,
      p_status_filter: ['processed'],
    });
    expect(rpc.mock.calls[1]![1]).toMatchObject({ p_after_row_number: 2 });
  });

  it('reads a Products job in one page and reports a non-terminal job as resumable', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: {
        job: job('products', 'processing'),
        rows: [],
        has_more: true,
        next_after_row_number: 9,
      },
      error: null,
    });
    mockRequireAuthenticatedOwner.mockResolvedValueOnce({ supabase: { rpc } });
    const body = await (
      await statusRoute(new Request(`http://x/api/imports/${jobId}/status`), ctx)
    ).json();
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(body.data).toMatchObject({
      importType: 'products',
      terminal: false,
      transactions: [],
      transactionsCreated: 0,
    });
  });

  it('rejects malformed ids and maps database errors without leaking them', async () => {
    const bad = await statusRoute(new Request('http://x/api/imports/nope/status'), {
      params: Promise.resolve({ jobId: 'nope' }),
    });
    expect(bad.status).toBe(400);

    mockRequireAuthenticatedOwner.mockResolvedValueOnce({
      supabase: {
        rpc: vi.fn().mockResolvedValue({
          data: null,
          error: { code: '42501', message: 'Owner required', details: 'stockwise_code=FORBIDDEN' },
        }),
      },
    });
    const denied = await statusRoute(new Request(`http://x/api/imports/${jobId}/status`), ctx);
    expect(denied.status).toBeGreaterThanOrEqual(400);
    expect((await denied.json()).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Workspace recovery against a fake server that models what PostgreSQL actually did
// ---------------------------------------------------------------------------------------------
type Json = Record<string, unknown>;
const TX_A = {
  productId: 'p-a',
  productSku: 'OS-A',
  productName: 'A',
  transactionId: 'tx-a',
  transactionNumber: 'TRX-OPN-000201',
  rowCount: 2,
  idempotentReplay: false,
};
const TX_B = {
  productId: 'p-b',
  productSku: 'OS-B',
  productName: 'B',
  transactionId: 'tx-b',
  transactionNumber: 'TRX-OPN-000202',
  rowCount: 1,
  idempotentReplay: false,
};

interface FakeServer {
  calls: string[];
  commitResponses: (() => Response)[];
  statusResponses: (() => Response)[];
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const lost = () => json({ ok: false, code: 'INTERNAL_ERROR', messageKey: 'errors.internal' }, 500);
const leaseInvalid = () =>
  json(
    { ok: false, code: 'IMPORT_LEASE_INVALID', messageKey: 'importExport.errors.leaseInvalid' },
    409,
  );

function installServer(importType: 'opening_stock' | 'products', server: FakeServer) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const path = url.replace(/\?.*$/, '');
    server.calls.push(`${init?.method ?? 'GET'} ${path}`);
    if (path === '/api/imports/jobs') {
      return json(
        {
          ok: true,
          data: {
            jobId: 'job-r',
            storageBucket: 'stockwise-temp',
            storagePath: 'imports/job-r/f.csv',
            uploadStrategy: 'standard',
            status: 'uploaded',
            idempotentReplay: false,
          },
        },
        201,
      );
    }
    if (path === '/api/imports/job-r/verify' || path === '/api/imports/job-r/stage') {
      return json({ ok: true, data: {} });
    }
    if (path === '/api/imports/job-r/validate') {
      return json({
        ok: true,
        data: {
          jobId: 'job-r',
          totalRows: 3,
          validRows: 3,
          creatableRows: 3,
          duplicateSkipRows: 0,
          invalidRows: 0,
          validGroups: importType === 'opening_stock' ? 2 : 3,
        },
      });
    }
    if (path === '/api/imports/job-r/errors') {
      return json({
        ok: true,
        data: {
          job: { id: 'job-r' },
          totalMatching: 0,
          returnedCount: 0,
          hasMore: false,
          nextAfterRowNumber: null,
          rows: [],
        },
      });
    }
    if (path === '/api/imports/job-r/start') {
      return json({
        ok: true,
        data: { jobId: 'job-r', leaseToken: 'lease-r', remainingValidRows: 3 },
      });
    }
    if (path === '/api/imports/job-r/commit') {
      const next = server.commitResponses.shift();
      if (!next) throw new Error('unexpected extra /commit - would risk a duplicate');
      return next();
    }
    if (path === '/api/imports/job-r/status') {
      const next = server.statusResponses.shift();
      if (!next) throw new Error('unexpected /status');
      return next();
    }
    return json({ ok: false }, 404);
  });
}

function statusOf(
  importType: 'opening_stock' | 'products',
  status: string,
  transactions: (typeof TX_A)[],
  succeeded = 3,
): () => Response {
  return () =>
    json({
      ok: true,
      data: {
        jobId: 'job-r',
        importType,
        status,
        terminal: ['completed', 'completed_with_errors', 'failed', 'cancelled', 'expired'].includes(
          status,
        ),
        totalRows: 3,
        validRows: 3,
        invalidRows: 0,
        processedRows: succeeded,
        succeededRows: succeeded,
        skippedRows: 0,
        failedRows: 0,
        transactions,
        transactionsCreated: transactions.length,
      },
    });
}

function commitOk(data: Json): () => Response {
  return () =>
    json({
      ok: true,
      data: {
        jobId: 'job-r',
        totalRows: 3,
        skippedRows: 0,
        failedRows: 0,
        invalidRows: 0,
        chunkTransactions: [],
        transactionsCreated: 0,
        ...data,
      },
    });
}

async function driveToPreview(importType: 'opening_stock' | 'products') {
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ImportExportWorkspace />
    </NextIntlClientProvider>,
  );
  const csv =
    importType === 'opening_stock'
      ? 'sku,quantity,unit,unit_cost\nOS-A,1,pcs,1\nOS-A,2,pcs,1\nOS-B,3,pcs,1\n'
      : 'product_name,sku,base_unit,minimum_stock,tracks_expiry\nA,P-A,pcs,0,false\nB,P-B,pcs,0,false\nC,P-C,pcs,0,false\n';
  if (importType === 'opening_stock') {
    fireEvent.click(screen.getByTestId('import-type-opening_stock'));
  }
  fireEvent.change(screen.getByTestId('import-file-input'), {
    target: { files: [new File([encode(csv)], 'f.csv', { type: 'text/csv' })] },
  });
  fireEvent.click(screen.getByTestId('import-upload-validate-button'));
  await waitFor(() => expect(screen.getByTestId('import-commit-button')).toBeEnabled());
}

const commits = (s: FakeServer) => s.calls.filter((c) => c.endsWith('/commit')).length;
const statuses = (s: FakeServer) => s.calls.filter((c) => c.endsWith('/status')).length;

describe('ImportExportWorkspace lost-response recovery', () => {
  it('final chunk committed but its response lost: Retry shows the authoritative summary and never re-commits', async () => {
    const server: FakeServer = {
      calls: [],
      commitResponses: [lost],
      statusResponses: [statusOf('opening_stock', 'completed', [TX_A, TX_B])],
    };
    installServer('opening_stock', server);
    await driveToPreview('opening_stock');

    fireEvent.click(screen.getByTestId('import-commit-button'));
    await waitFor(() =>
      expect(screen.getByTestId('import-retry-commit-button')).toBeInTheDocument(),
    );
    expect(screen.getByTestId('import-workflow-error')).toBeInTheDocument();
    expect(screen.queryByTestId('import-commit-summary')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('import-retry-commit-button'));
    await waitFor(() => expect(screen.getByTestId('import-commit-summary')).toBeInTheDocument());
    expect(screen.getByTestId('import-commit-summary-text')).toHaveTextContent(
      'Opening stock import completed. 3 rows posted in 2 transactions, 0 skipped.',
    );
    const list = screen.getByTestId('import-posted-transactions');
    expect(list).toHaveTextContent('TRX-OPN-000201 · OS-A (2 rows)');
    expect(list).toHaveTextContent('TRX-OPN-000202 · OS-B (1 rows)');
    expect(screen.queryByTestId('import-workflow-error')).not.toBeInTheDocument();
    expect(commits(server)).toBe(1); // the retry did NOT send another /commit
    expect(server.calls.filter((c) => c.endsWith('/start'))).toHaveLength(1);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('non-final chunk lost: Retry resumes with the same lease, then lists ALL transactions from the database', async () => {
    const server: FakeServer = {
      calls: [],
      // chunk 1 (TX_A) commits server-side but the response is lost; chunk 2 posts TX_B and finishes
      commitResponses: [
        lost,
        commitOk({
          status: 'completed',
          processedRows: 3,
          succeededRows: 3,
          chunkTransactions: [TX_B],
          transactionsCreated: 2,
          done: true,
        }),
      ],
      statusResponses: [
        statusOf('opening_stock', 'processing', [TX_A], 2),
        statusOf('opening_stock', 'completed', [TX_A, TX_B]),
      ],
    };
    installServer('opening_stock', server);
    await driveToPreview('opening_stock');

    fireEvent.click(screen.getByTestId('import-commit-button'));
    await waitFor(() =>
      expect(screen.getByTestId('import-retry-commit-button')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId('import-retry-commit-button'));
    await waitFor(() => expect(screen.getByTestId('import-commit-summary')).toBeInTheDocument());

    expect(commits(server)).toBe(2);
    expect(statuses(server)).toBe(2);
    expect(server.calls.filter((c) => c.endsWith('/start'))).toHaveLength(1); // same lease reused
    expect(screen.getByTestId('import-commit-summary-text')).toHaveTextContent(
      '3 rows posted in 2 transactions',
    );
    const list = screen.getByTestId('import-posted-transactions');
    expect(list).toHaveTextContent('TRX-OPN-000201 · OS-A (2 rows)'); // from the lost chunk
    expect(list).toHaveTextContent('TRX-OPN-000202 · OS-B (1 rows)');
  });

  it('commit refused with IMPORT_LEASE_INVALID because the job already completed: shows the completed summary', async () => {
    const server: FakeServer = {
      calls: [],
      commitResponses: [leaseInvalid],
      statusResponses: [statusOf('opening_stock', 'completed', [TX_A, TX_B])],
    };
    installServer('opening_stock', server);
    await driveToPreview('opening_stock');

    fireEvent.click(screen.getByTestId('import-commit-button'));
    await waitFor(() => expect(screen.getByTestId('import-commit-summary')).toBeInTheDocument());
    expect(screen.getByTestId('import-commit-summary-text')).toHaveTextContent(
      '3 rows posted in 2 transactions',
    );
    expect(screen.queryByTestId('import-workflow-error')).not.toBeInTheDocument();
    expect(commits(server)).toBe(1);
  });

  it('never claims success when the authoritative status is unavailable or the job is not terminal', async () => {
    const server: FakeServer = {
      calls: [],
      commitResponses: [lost, leaseInvalid],
      statusResponses: [
        () => json({ ok: false, code: 'INTERNAL_ERROR' }, 500),
        statusOf('opening_stock', 'processing', [TX_A], 2),
      ],
    };
    installServer('opening_stock', server);
    await driveToPreview('opening_stock');

    fireEvent.click(screen.getByTestId('import-commit-button'));
    await waitFor(() =>
      expect(screen.getByTestId('import-retry-commit-button')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId('import-retry-commit-button'));
    await waitFor(() => expect(statuses(server)).toBe(2));
    await waitFor(() => expect(screen.getByTestId('import-workflow-error')).toBeInTheDocument());
    expect(screen.queryByTestId('import-commit-summary')).not.toBeInTheDocument();
    expect(screen.getByTestId('import-retry-commit-button')).toBeInTheDocument();
  });

  it('Products Import: lost final response recovers the authoritative products summary', async () => {
    const server: FakeServer = {
      calls: [],
      commitResponses: [lost],
      statusResponses: [statusOf('products', 'completed', [])],
    };
    installServer('products', server);
    await driveToPreview('products');

    fireEvent.click(screen.getByTestId('import-commit-button'));
    await waitFor(() =>
      expect(screen.getByTestId('import-retry-commit-button')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId('import-retry-commit-button'));
    await waitFor(() => expect(screen.getByTestId('import-commit-summary')).toBeInTheDocument());
    expect(screen.getByTestId('import-commit-summary')).toHaveTextContent(
      'Products import completed. 3 new products created, 0 skipped.',
    );
    expect(screen.queryByTestId('import-posted-transactions')).not.toBeInTheDocument();
    expect(commits(server)).toBe(1);
  });

  it('Products Import happy path is unchanged: no /status call when nothing was interrupted', async () => {
    const server: FakeServer = {
      calls: [],
      commitResponses: [
        commitOk({ status: 'completed', processedRows: 3, succeededRows: 3, done: true }),
      ],
      statusResponses: [],
    };
    installServer('products', server);
    await driveToPreview('products');
    fireEvent.click(screen.getByTestId('import-commit-button'));
    await waitFor(() => expect(screen.getByTestId('import-commit-summary')).toBeInTheDocument());
    expect(statuses(server)).toBe(0);
    expect(commits(server)).toBe(1);
  });
});
