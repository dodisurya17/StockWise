import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import idMessages from '../../messages/id.json';

vi.mock('server-only', () => ({}));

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

import { GET as getErrorsRoute } from '@/app/api/imports/[jobId]/errors/route';
import { POST as verifyRoute } from '@/app/api/imports/[jobId]/verify/route';
import { POST as cleanupRoute } from '@/app/api/imports/cleanup/route';
import { POST as createJobRoute } from '@/app/api/imports/jobs/route';
import { ImportHistoryPanel } from '@/components/import-export/ImportHistoryPanel';
import { mapServerError } from '@/lib/actions/error-mapper';
import { type ImportJobHistoryItem, extractStockwiseErrorCode } from '@/lib/import-export/errors';
import {
  computeOpeningStockGroupIdempotencyKey,
  computeUuidV5,
} from '@/lib/import-export/idempotency';
import {
  IMPORT_PRODUCT_NAME_MAX_LENGTH,
  IMPORT_STANDARD_UPLOAD_MAX_BYTES,
} from '@/lib/import-export/limits';
import { AuthenticationRequiredError, OwnerAuthorizationError } from '@/lib/security/owner';

function renderWithIntl(ui: React.ReactNode) {
  return render(
    <NextIntlClientProvider locale="id" messages={idMessages}>
      {ui}
    </NextIntlClientProvider>,
  );
}

describe('M4 Phase 4B — Import Infrastructure, Structured Errors, Routes & History UI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Deterministic RFC 4122 UUIDv5 derivation & limits', () => {
    it('matches official RFC 4122 DNS namespace test vectors (python.org & www.example.com)', () => {
      expect(computeUuidV5('6ba7b810-9dad-11d1-80b4-00c04fd430c8', 'python.org')).toBe(
        '886313e1-3b8a-5372-9b90-0c9aee199e5d',
      );
      expect(computeUuidV5('6ba7b810-9dad-11d1-80b4-00c04fd430c8', 'www.example.com')).toBe(
        '2ed6657d-e927-568b-95e1-2665a8aea6a2',
      );
    });

    it('derives stable, distinct RFC 4122 v5 keys matching PostgreSQL pinned vector under StockWise custom namespace', () => {
      const jobA = '10000000-0000-4000-8000-000000000001';
      const jobB = '10000000-0000-4000-8000-000000000002';
      const prod1 = '20000000-0000-4000-8000-000000000001';
      const prod2 = '20000000-0000-4000-8000-000000000002';

      const k1 = computeOpeningStockGroupIdempotencyKey(jobA, prod1);
      const k1Again = computeOpeningStockGroupIdempotencyKey(jobA.toUpperCase(), prod1);
      const k2 = computeOpeningStockGroupIdempotencyKey(jobA, prod2);
      const k3 = computeOpeningStockGroupIdempotencyKey(jobB, prod1);

      expect(k1).toBe('50203198-4a54-5233-a6ec-c46913a58fcf');
      expect(k1).toBe(k1Again);
      expect(k1[14]).toBe('5'); // UUID version 5 nibble
      expect(['8', '9', 'a', 'b']).toContain(k1[19]); // RFC 4122 variant
      expect(k1).not.toBe(k2);
      expect(k1).not.toBe(k3);
    });

    it('enforces 180-char product name limit and 6 MB standard upload threshold', () => {
      expect(IMPORT_PRODUCT_NAME_MAX_LENGTH).toBe(180);
      expect(IMPORT_STANDARD_UPLOAD_MAX_BYTES).toBe(6 * 1024 * 1024);
    });
  });

  describe('Structured PostgreSQL DETAIL error mapping', () => {
    it('extracts stockwise_code from PostgreSQL DETAIL cleanly', () => {
      expect(extractStockwiseErrorCode('stockwise_code=IMPORT_WORKER_NOT_READY')).toBe(
        'IMPORT_WORKER_NOT_READY',
      );
      expect(
        extractStockwiseErrorCode('context; stockwise_code=OPENING_STOCK_ALREADY_EXISTS'),
      ).toBe('OPENING_STOCK_ALREADY_EXISTS');
      expect(extractStockwiseErrorCode(null)).toBeNull();
    });

    it('maps structured DETAIL codes even when MESSAGE text is opaque', () => {
      expect(
        mapServerError({
          code: '0A000',
          message: 'opaque message',
          details: 'stockwise_code=IMPORT_WORKER_NOT_READY',
        }),
      ).toMatchObject({
        ok: false,
        code: 'IMPORT_WORKER_NOT_READY',
        messageKey: 'errors.importWorkerNotReady',
      });

      expect(
        mapServerError({
          code: '55P03',
          message: 'opaque message',
          details: 'stockwise_code=IMPORT_LEASE_ACTIVE',
        }),
      ).toMatchObject({
        ok: false,
        code: 'IMPORT_LEASE_ACTIVE',
        messageKey: 'errors.importLeaseActive',
      });

      expect(
        mapServerError({
          code: '23505',
          message: 'opaque message',
          details: 'stockwise_code=OPENING_STOCK_ALREADY_EXISTS',
        }),
      ).toMatchObject({
        ok: false,
        code: 'CONFLICT_DUPLICATE',
        messageKey: 'errors.duplicateOpeningStock',
      });

      expect(
        mapServerError({
          code: '23514',
          message: 'opaque message',
          details: 'stockwise_code=EXPIRY_TRACKING_DISABLED',
        }),
      ).toMatchObject({
        ok: false,
        code: 'FEATURE_DISABLED',
        messageKey: 'errors.expiryTrackingDisabled',
      });
    });
  });

  describe('POST /api/imports/jobs', () => {
    it('returns 401 when unauthenticated and 403 for non-Owner', async () => {
      mockRequireAuthenticatedOwner.mockRejectedValueOnce(new AuthenticationRequiredError());
      const res401 = await createJobRoute(
        new Request('http://localhost/api/imports/jobs', { method: 'POST', body: '{}' }),
      );
      expect(res401.status).toBe(401);

      mockRequireAuthenticatedOwner.mockRejectedValueOnce(new OwnerAuthorizationError());
      const res403 = await createJobRoute(
        new Request('http://localhost/api/imports/jobs', { method: 'POST', body: '{}' }),
      );
      expect(res403.status).toBe(403);
    });

    it('rejects categories importType and legacy .xls extension before calling RPC', async () => {
      const mockRpc = vi.fn();
      mockRequireAuthenticatedOwner.mockResolvedValue({ supabase: { rpc: mockRpc } });

      const catRes = await createJobRoute(
        new Request('http://localhost/api/imports/jobs', {
          method: 'POST',
          body: JSON.stringify({
            importType: 'categories',
            filename: 'cats.csv',
            fileSizeBytes: 100,
            duplicatePolicy: 'reject',
            idempotencyKey: '11111111-1111-4111-8111-111111111111',
          }),
        }),
      );
      expect(catRes.status).toBe(400);
      expect(mockRpc).not.toHaveBeenCalled();

      const xlsRes = await createJobRoute(
        new Request('http://localhost/api/imports/jobs', {
          method: 'POST',
          body: JSON.stringify({
            importType: 'products',
            filename: 'legacy.xls',
            fileSizeBytes: 100,
            duplicatePolicy: 'reject',
            idempotencyKey: '11111111-1111-4111-8111-111111111111',
          }),
        }),
      );
      expect(xlsRes.status).toBe(422);
      expect(mockRpc).not.toHaveBeenCalled();
    });

    it('selects standard upload for <= 6 MB and TUS resumable upload for > 6 MB without signed URLs', async () => {
      const mockRpc = vi.fn().mockResolvedValue({
        data: {
          job_id: '22222222-2222-4222-8222-222222222222',
          import_type: 'products',
          file_format: 'csv',
          storage_path:
            'imports/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333.csv',
          status: 'uploaded',
          duplicate_policy: 'reject',
          expires_at: '2026-12-15T10:00:00Z',
          idempotent_replay: false,
        },
        error: null,
      });
      mockRequireAuthenticatedOwner.mockResolvedValue({ supabase: { rpc: mockRpc } });

      const smallRes = await createJobRoute(
        new Request('http://localhost/api/imports/jobs', {
          method: 'POST',
          body: JSON.stringify({
            importType: 'products',
            filename: 'small.csv',
            fileSizeBytes: 1024,
            duplicatePolicy: 'reject',
            idempotencyKey: '11111111-1111-4111-8111-111111111111',
          }),
        }),
      );
      const smallJson = (await smallRes.json()) as { ok: boolean; data: Record<string, unknown> };
      expect(smallRes.status).toBe(201);
      expect(smallJson.data.uploadStrategy).toBe('standard');
      expect(smallJson.data.signedUrl).toBeUndefined();

      const largeRes = await createJobRoute(
        new Request('http://localhost/api/imports/jobs', {
          method: 'POST',
          body: JSON.stringify({
            importType: 'products',
            filename: 'large.csv',
            fileSizeBytes: 7 * 1024 * 1024,
            duplicatePolicy: 'reject',
            idempotencyKey: '11111111-1111-4111-8111-111111111112',
          }),
        }),
      );
      const largeJson = (await largeRes.json()) as { ok: boolean; data: Record<string, unknown> };
      expect(largeRes.status).toBe(201);
      expect(largeJson.data.uploadStrategy).toBe('tus');
    });
  });

  describe('POST /api/imports/[jobId]/verify & GET /api/imports/[jobId]/errors', () => {
    beforeAll(() => {
      if (typeof Blob.prototype.arrayBuffer !== 'function') {
        Blob.prototype.arrayBuffer = function arrayBuffer(this: Blob) {
          return new Promise<ArrayBuffer>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as ArrayBuffer);
            reader.onerror = () => reject(reader.error);
            reader.readAsArrayBuffer(this);
          });
        };
      }
    });

    function buildVerifySupabaseMock(options: {
      blob: Blob;
      opState?: string;
      jobOverride?: Record<string, unknown>;
      removeError?: { message: string } | null;
      failRpcError?: { code: string; message: string; details?: string } | null;
      cleanRpcError?: { code: string; message: string; details?: string } | null;
    }) {
      const callOrder: string[] = [];
      const mockRemove = vi.fn().mockImplementation(async () => {
        callOrder.push('storage.remove');
        return { data: options.removeError ? null : [], error: options.removeError ?? null };
      });
      const mockRpc = vi.fn().mockImplementation(async (fnName: string) => {
        callOrder.push(`rpc.${fnName}`);
        if (fnName === 'rpc_get_system_operation_status') {
          return { data: { state: options.opState ?? 'idle' }, error: null };
        }
        if (fnName === 'rpc_fail_import_source_verification') {
          return {
            data: options.failRpcError ? null : { status: 'failed' },
            error: options.failRpcError ?? null,
          };
        }
        if (fnName === 'rpc_mark_import_storage_cleaned') {
          return {
            data: options.cleanRpcError ? null : 1,
            error: options.cleanRpcError ?? null,
          };
        }
        if (fnName === 'rpc_mark_import_source_verified') {
          return {
            data: {
              job_id: '22222222-2222-4222-8222-222222222222',
              status: 'uploaded',
              file_size_bytes: 9,
              file_sha256: 'a'.repeat(64),
              source_verified_at: '2026-12-14T00:00:00Z',
              idempotent_replay: true,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      });

      const mockSupabase = {
        from: vi.fn((table: string) => {
          if (table === 'feature_flags') {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({ data: { enabled: true }, error: null }),
                }),
              }),
            };
          }
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: '22222222-2222-4222-8222-222222222222',
                    original_filename: 'fake.csv',
                    storage_path:
                      'imports/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333.csv',
                    status: 'uploaded',
                    source_verified_at: null,
                    file_sha256: null,
                    file_size_bytes: 9,
                    ...options.jobOverride,
                  },
                  error: null,
                }),
              }),
            }),
          };
        }),
        storage: {
          from: () => ({
            download: async () => ({ data: options.blob, error: null }),
            remove: mockRemove,
          }),
        },
        rpc: mockRpc,
      };

      return { mockSupabase, mockRemove, mockRpc, callOrder };
    }

    it('rejects binary disguised as .csv, records failure RPC FIRST, then deletes temp file and marks cleaned', async () => {
      const fakeOle2 = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00]);
      const { mockSupabase, mockRemove, mockRpc, callOrder } = buildVerifySupabaseMock({
        blob: new Blob([fakeOle2]),
      });

      mockRequireAuthenticatedOwner.mockResolvedValue({ supabase: mockSupabase });

      const res = await verifyRoute(
        new Request('http://localhost/api/imports/22222222-2222-4222-8222-222222222222/verify', {
          method: 'POST',
        }),
        { params: Promise.resolve({ jobId: '22222222-2222-4222-8222-222222222222' }) },
      );
      const body = (await res.json()) as { ok: boolean; storageCleaned?: boolean };

      expect(res.status).toBe(422);
      expect(body.ok).toBe(false);
      expect(body.storageCleaned).toBe(true);
      expect(mockRemove).toHaveBeenCalledTimes(1);
      expect(callOrder).toEqual([
        'rpc.rpc_get_system_operation_status',
        'rpc.rpc_fail_import_source_verification',
        'storage.remove',
        'rpc.rpc_mark_import_storage_cleaned',
      ]);
      expect(mockRpc).toHaveBeenCalledWith(
        'rpc_fail_import_source_verification',
        expect.objectContaining({
          p_import_job_id: '22222222-2222-4222-8222-222222222222',
          p_error_code: 'SOURCE_CONTENT_EXTENSION_MISMATCH',
        }),
      );
    });

    it('does NOT delete Storage object if rpc_fail_import_source_verification fails (e.g. maintenance race)', async () => {
      const fakeOle2 = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00]);
      const { mockSupabase, mockRemove, mockRpc } = buildVerifySupabaseMock({
        blob: new Blob([fakeOle2]),
        failRpcError: {
          code: '55P03',
          message: 'System is currently in maintenance mode.',
          details: 'stockwise_code=MAINTENANCE_ACTIVE',
        },
      });

      mockRequireAuthenticatedOwner.mockResolvedValue({ supabase: mockSupabase });

      const res = await verifyRoute(
        new Request('http://localhost/api/imports/22222222-2222-4222-8222-222222222222/verify', {
          method: 'POST',
        }),
        { params: Promise.resolve({ jobId: '22222222-2222-4222-8222-222222222222' }) },
      );

      expect(res.status).toBe(503);
      expect(mockRemove).not.toHaveBeenCalled();
      expect(mockRpc).not.toHaveBeenCalledWith(
        'rpc_mark_import_storage_cleaned',
        expect.anything(),
      );
    });

    it('preserves retryable cleanup state (does not mark storage cleaned) when Storage deletion fails', async () => {
      const fakeOle2 = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00]);
      const { mockSupabase, mockRemove, mockRpc } = buildVerifySupabaseMock({
        blob: new Blob([fakeOle2]),
        removeError: { message: 'transient storage error' },
      });

      mockRequireAuthenticatedOwner.mockResolvedValue({ supabase: mockSupabase });

      const res = await verifyRoute(
        new Request('http://localhost/api/imports/22222222-2222-4222-8222-222222222222/verify', {
          method: 'POST',
        }),
        { params: Promise.resolve({ jobId: '22222222-2222-4222-8222-222222222222' }) },
      );
      const body = (await res.json()) as { ok: boolean; storageCleaned?: boolean };

      expect(res.status).toBe(422);
      expect(body.storageCleaned).toBe(false);
      expect(mockRemove).toHaveBeenCalledTimes(1);
      expect(mockRpc).not.toHaveBeenCalledWith(
        'rpc_mark_import_storage_cleaned',
        expect.anything(),
      );
    });

    it('rejects verify (including already-verified replay) with 503 when maintenance is active', async () => {
      const { mockSupabase } = buildVerifySupabaseMock({
        blob: new Blob(['a,b\n1,2\n']),
        opState: 'active',
        jobOverride: {
          source_verified_at: '2026-12-14T00:00:00Z',
          file_sha256: 'a'.repeat(64),
        },
      });

      mockRequireAuthenticatedOwner.mockResolvedValue({ supabase: mockSupabase });

      const res = await verifyRoute(
        new Request('http://localhost/api/imports/22222222-2222-4222-8222-222222222222/verify', {
          method: 'POST',
        }),
        { params: Promise.resolve({ jobId: '22222222-2222-4222-8222-222222222222' }) },
      );

      expect(res.status).toBe(503);
    });

    it('GET /api/imports/[jobId]/errors supports keyset pagination without checking feature flag', async () => {
      const mockRpc = vi.fn().mockResolvedValue({
        data: {
          job: {
            id: '22222222-2222-4222-8222-222222222222',
            import_type: 'opening_stock',
            file_format: 'csv',
            original_filename: 'opening.csv',
            status: 'completed_with_errors',
            duplicate_policy: 'reject',
            total_rows: 10,
            valid_rows: 8,
            invalid_rows: 2,
            processed_rows: 8,
            succeeded_rows: 8,
            skipped_rows: 0,
            failed_rows: 0,
            error_summary: [],
            last_error_code: null,
            created_at: '2026-12-14T00:00:00Z',
            validated_at: '2026-12-14T00:01:00Z',
            completed_at: '2026-12-14T00:02:00Z',
            expires_at: '2026-12-15T00:00:00Z',
          },
          total_matching: 2,
          returned_count: 1,
          has_more: true,
          next_after_row_number: 4,
          rows: [
            {
              id: 'row-4',
              row_number: 4,
              group_key: 'sku-bad',
              validation_status: 'invalid',
              errors: [
                {
                  code: 'AMBIGUOUS_UNIT_REFERENCE',
                  message_key: 'importExport.rowErrors.ambiguousUnitReference',
                  field: 'unit',
                  params: { value: 'box' },
                  source: 'validation',
                },
              ],
              raw_payload: { sku: 'SKU-BAD' },
              target_product_id: null,
              created_product_id: null,
              created_transaction_id: null,
              processed_at: null,
            },
          ],
        },
        error: null,
      });

      mockRequireAuthenticatedOwner.mockResolvedValue({ supabase: { rpc: mockRpc } });

      const res = await getErrorsRoute(
        new Request(
          'http://localhost/api/imports/22222222-2222-4222-8222-222222222222/errors?afterRowNumber=0&limit=1&status=invalid,failed',
        ),
        { params: Promise.resolve({ jobId: '22222222-2222-4222-8222-222222222222' }) },
      );

      expect(res.status).toBe(200);
      expect(mockRpc).toHaveBeenCalledWith('rpc_get_import_job_errors', {
        p_import_job_id: '22222222-2222-4222-8222-222222222222',
        p_after_row_number: 0,
        p_limit: 1,
        p_status_filter: ['invalid', 'failed'],
      });
      const json = (await res.json()) as {
        ok: boolean;
        data: { hasMore: boolean; nextAfterRowNumber: number };
      };
      expect(json.ok).toBe(true);
      expect(json.data.hasMore).toBe(true);
      expect(json.data.nextAfterRowNumber).toBe(4);
    });
  });

  describe('POST /api/imports/cleanup', () => {
    it('returns 401 when unauthenticated, 403 for non-Owner, and 503 during maintenance', async () => {
      mockRequireAuthenticatedOwner.mockRejectedValueOnce(new AuthenticationRequiredError());
      const res401 = await cleanupRoute(
        new Request('http://localhost/api/imports/cleanup', { method: 'POST' }),
      );
      expect(res401.status).toBe(401);

      mockRequireAuthenticatedOwner.mockRejectedValueOnce(new OwnerAuthorizationError());
      const res403 = await cleanupRoute(
        new Request('http://localhost/api/imports/cleanup', { method: 'POST' }),
      );
      expect(res403.status).toBe(403);

      mockRequireAuthenticatedOwner.mockResolvedValueOnce({
        supabase: {
          rpc: vi.fn().mockResolvedValue({
            data: null,
            error: {
              code: '55P03',
              message: 'System is currently in maintenance mode.',
              details: 'stockwise_code=MAINTENANCE_ACTIVE',
            },
          }),
        },
      });
      const res503 = await cleanupRoute(
        new Request('http://localhost/api/imports/cleanup', { method: 'POST' }),
      );
      expect(res503.status).toBe(503);
    });

    it('removes only succeeded candidates, marks only deleted jobs cleaned, and preserves retryability for failed deletions', async () => {
      const mockRemove = vi.fn().mockImplementation(async (paths: string[]) => {
        if (paths[0]?.includes('job-fail-del')) {
          return { data: null, error: { message: 'transient storage failure' } };
        }
        return { data: [], error: null };
      });

      const mockRpc = vi.fn().mockImplementation(async (fnName: string) => {
        if (fnName === 'rpc_expire_stale_import_jobs') {
          return {
            data: {
              expired_count: 1,
              finalized_partial_count: 0,
              storage_cleanup_candidates: [
                { job_id: 'job-ok-del', storage_path: 'imports/job-ok-del/a.csv' },
                { job_id: 'job-fail-del', storage_path: 'imports/job-fail-del/b.csv' },
              ],
            },
            error: null,
          };
        }
        if (fnName === 'rpc_mark_import_storage_cleaned') {
          return { data: 1, error: null };
        }
        return { data: null, error: null };
      });

      mockRequireAuthenticatedOwner.mockResolvedValueOnce({
        supabase: {
          rpc: mockRpc,
          storage: { from: () => ({ remove: mockRemove }) },
        },
      });

      const res = await cleanupRoute(
        new Request('http://localhost/api/imports/cleanup', {
          method: 'POST',
          body: JSON.stringify({ limit: 25 }),
        }),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toContain('no-store');
      const json = (await res.json()) as {
        ok: boolean;
        data: {
          expiredCount: number;
          candidatesFound: number;
          cleanedCount: number;
          failedCleanupCount: number;
          cleanedJobIds: string[];
          failedJobIds: string[];
        };
      };
      expect(json.ok).toBe(true);
      expect(json.data).toMatchObject({
        expiredCount: 1,
        candidatesFound: 2,
        cleanedCount: 1,
        failedCleanupCount: 1,
        cleanedJobIds: ['job-ok-del'],
        failedJobIds: ['job-fail-del'],
      });
      expect(mockRpc).toHaveBeenCalledWith('rpc_mark_import_storage_cleaned', {
        p_import_job_ids: ['job-ok-del'],
      });
    });
  });

  describe('ImportHistoryPanel (read-only historical view)', () => {
    it('renders historical jobs read-only and loads keyset error rows on expand', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              job: { id: 'job-1' },
              totalMatching: 1,
              returnedCount: 1,
              hasMore: false,
              nextAfterRowNumber: null,
              rows: [
                {
                  id: 'r1',
                  rowNumber: 7,
                  groupKey: null,
                  validationStatus: 'invalid',
                  errors: [
                    {
                      code: 'AMBIGUOUS_UNIT_REFERENCE',
                      message_key: 'importExport.rowErrors.ambiguousUnitReference',
                      field: 'base_unit',
                      source: 'validation',
                    },
                  ],
                  rawPayload: {},
                  targetProductId: null,
                  createdProductId: null,
                  createdTransactionId: null,
                  processedAt: null,
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const sampleJobs: ImportJobHistoryItem[] = [
        {
          id: 'job-1',
          importType: 'products',
          fileFormat: 'csv',
          originalFilename: 'old-products.csv',
          status: 'completed_with_errors',
          duplicatePolicy: 'reject',
          totalRows: 10,
          validRows: 9,
          invalidRows: 1,
          processedRows: 9,
          succeededRows: 9,
          skippedRows: 0,
          failedRows: 0,
          errorSummary: [{ code: 'AMBIGUOUS_UNIT_REFERENCE', count: 1 }],
          lastErrorCode: null,
          createdAt: '2026-12-14T01:00:00Z',
          validatedAt: '2026-12-14T01:01:00Z',
          completedAt: '2026-12-14T01:02:00Z',
          expiresAt: '2026-12-15T01:00:00Z',
        },
      ];

      renderWithIntl(
        <ImportHistoryPanel jobs={sampleJobs} timezone="Asia/Jakarta" readOnlyNotice />,
      );

      expect(screen.getByTestId('import-history-panel')).toBeInTheDocument();
      expect(screen.getByText('old-products.csv')).toBeInTheDocument();
      expect(screen.queryByTestId('import-file-input')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('import-history-toggle-job-1'));

      await waitFor(() => {
        expect(screen.getByText('Baris #7')).toBeInTheDocument();
        expect(screen.getByText('AMBIGUOUS_UNIT_REFERENCE')).toBeInTheDocument();
      });

      fetchMock.mockRestore();
    });
  });
});
