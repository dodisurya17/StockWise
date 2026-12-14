import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import enMessages from '../../messages/en.json';
import idMessages from '../../messages/id.json';

vi.mock('server-only', () => ({}));

const mockRefresh = vi.fn();
vi.mock('@/lib/i18n/navigation', () => ({
  Link: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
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

const mockUploadImportFileAuthenticated = vi.fn();
vi.mock('@/lib/import-export/browser-upload', () => ({
  uploadImportFileAuthenticated: (...args: unknown[]) => mockUploadImportFileAuthenticated(...args),
}));

import { POST as cancelRoute } from '@/app/api/imports/[jobId]/cancel/route';
import { POST as commitRoute } from '@/app/api/imports/[jobId]/commit/route';
import { POST as stageRoute } from '@/app/api/imports/[jobId]/stage/route';
import { POST as startRoute } from '@/app/api/imports/[jobId]/start/route';
import { POST as validateRoute } from '@/app/api/imports/[jobId]/validate/route';
import { ImportExportWorkspace } from '@/components/import-export/ImportExportWorkspace';
import {
  validateImportFile,
  validateImportFileMetadata,
} from '@/lib/import-export/file-validation';
import {
  IMPORT_MAX_DATA_ROWS,
  IMPORT_MAX_FILE_BYTES,
  IMPORT_STAGING_CHUNK_MAX_BYTES,
  IMPORT_STAGING_CHUNK_MAX_ROWS,
} from '@/lib/import-export/limits';
import {
  IMPORT_STAGING_CLIENT_MAX_BYTES,
  IMPORT_STAGING_CLIENT_MAX_ROWS,
  chunkStagedImportRows,
  parseProductsImportBytes,
} from '@/lib/import-export/products-parser';
import { AuthenticationRequiredError, OwnerAuthorizationError } from '@/lib/security/owner';

function renderWithIntl(ui: React.ReactNode, locale: 'id' | 'en' = 'id') {
  return render(
    <NextIntlClientProvider locale={locale} messages={locale === 'id' ? idMessages : enMessages}>
      {ui}
    </NextIntlClientProvider>,
  );
}

describe('M4 Phase 4C — Products Import Parser, Routes & UI', () => {
  beforeAll(() => {
    if (typeof File.prototype.arrayBuffer !== 'function') {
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

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('CSV & XLSX parser (products-parser.ts)', () => {
    it('parses UTF-8 CSV with BOM, preserving leading zeros, exact Code 128 case, and exact numeric strings', async () => {
      const csv =
        '\uFEFFproduct_name,sku,base_unit,minimum_stock,tracks_expiry,barcode,barcode_symbology,purchase_price,selling_price,secondary_barcodes\r\n' +
        '"Kopi ""Robusta"", 250g",00123,pcs,10.2500,false,0089912345678,EAN_13,45000.5000,60000.0000,CODE_128:CaseMix01\r\n';
      const res = await parseProductsImportBytes(new TextEncoder().encode(csv), 'csv');
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.rowCount).toBe(1);
      expect(res.rows[0]).toEqual({
        rowNumber: 1,
        rawPayload: {
          product_name: 'Kopi "Robusta", 250g',
          sku: '00123',
          base_unit: 'pcs',
          minimum_stock: '10.2500',
          tracks_expiry: 'false',
          barcode: '0089912345678',
          barcode_symbology: 'EAN_13',
          purchase_price: '45000.5000',
          selling_price: '60000.0000',
          secondary_barcodes: 'CODE_128:CaseMix01',
        },
      });
    });

    it('parses real XLSX produced by write-excel-file with trim:false and raw numeric strings', async () => {
      const { default: writeExcelFile } = await import('write-excel-file/node');
      const buf = await writeExcelFile(
        [
          [
            { value: 'product_name' },
            { value: 'sku' },
            { value: 'base_unit' },
            { value: 'minimum_stock' },
            { value: 'tracks_expiry' },
            { value: 'barcode' },
            { value: 'barcode_symbology' },
            { value: 'purchase_price' },
          ],
          [
            { value: 'Susu Segar', type: String },
            { value: '00987', type: String },
            { value: 'pcs', type: String },
            { value: 5, type: Number },
            { value: true, type: Boolean },
            { value: '0012345678905', type: String },
            { value: '', type: String },
            { value: 12345.6789, type: Number },
          ],
        ],
        { dateFormat: 'yyyy-mm-dd' },
      ).toBuffer();

      const res = await parseProductsImportBytes(new Uint8Array(buf), 'xlsx');
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.rowCount).toBe(1);
      expect(res.rows[0]?.rawPayload).toMatchObject({
        product_name: 'Susu Segar',
        sku: '00987',
        base_unit: 'pcs',
        minimum_stock: '5',
        tracks_expiry: 'true',
        barcode: '0012345678905',
        barcode_symbology: '',
        purchase_price: '12345.6789',
      });
    });

    it('rejects missing required headers, duplicate headers, empty data rows, malformed CSV, and > 10,000 rows', async () => {
      const missingRes = await parseProductsImportBytes(
        new TextEncoder().encode('product_name,sku\nKopi,SKU-1\n'),
        'csv',
      );
      expect(missingRes).toEqual({
        ok: false,
        reason: 'missing_required_columns',
        missingColumns: ['base_unit', 'minimum_stock', 'tracks_expiry'],
      });

      const dupHeaderRes = await parseProductsImportBytes(
        new TextEncoder().encode(
          'product_name,sku,SKU,base_unit,minimum_stock,tracks_expiry\nA,1,2,pcs,0,false\n',
        ),
        'csv',
      );
      expect(dupHeaderRes).toEqual({
        ok: false,
        reason: 'duplicate_headers',
        duplicateHeaders: ['sku'],
      });

      const emptyRowsRes = await parseProductsImportBytes(
        new TextEncoder().encode('product_name,sku,base_unit,minimum_stock,tracks_expiry\n\n'),
        'csv',
      );
      expect(emptyRowsRes).toEqual({ ok: false, reason: 'empty_data_rows' });

      const malformedRes = await parseProductsImportBytes(
        new TextEncoder().encode(
          'product_name,sku,base_unit,minimum_stock,tracks_expiry\n"Unclosed quote,SKU-1,pcs,1,false\n',
        ),
        'csv',
      );
      expect(malformedRes).toEqual({ ok: false, reason: 'malformed_csv' });

      const lines = ['product_name,sku,base_unit,minimum_stock,tracks_expiry'];
      for (let i = 1; i <= 10_001; i += 1) {
        lines.push(`P${i},SKU-${i},pcs,0,false`);
      }
      const tooManyRes = await parseProductsImportBytes(
        new TextEncoder().encode(lines.join('\n')),
        'csv',
      );
      expect(tooManyRes).toEqual({
        ok: false,
        reason: 'too_many_rows',
        rowCount: 10_001,
      });
    });

    it('accepts independent base_unit_code & base_unit_name headers and chunks rows within row & byte bounds', async () => {
      const csv =
        'product_name,sku,base_unit_code,base_unit_name,minimum_stock,tracks_expiry\n' +
        'Teh,T1,pcs,Pieces,1,false\n';
      const parsed = await parseProductsImportBytes(new TextEncoder().encode(csv), 'csv');
      expect(parsed.ok).toBe(true);

      const sampleRows = Array.from({ length: 6 }, (_, i) => ({
        rowNumber: i + 1,
        rawPayload: { product_name: 'X'.repeat(2000), sku: `S-${i + 1}` },
      }));
      const chunks = chunkStagedImportRows(sampleRows, 5, 5000);
      expect(chunks.length).toBeGreaterThanOrEqual(3);
      expect(chunks.flat().length).toBe(6);
    });

    it('accepts exactly 10,000 data rows and rejects 10,001 data rows', async () => {
      const header = 'product_name,sku,base_unit,minimum_stock,tracks_expiry';
      const exactLines = [header];
      for (let i = 1; i <= IMPORT_MAX_DATA_ROWS; i += 1) {
        exactLines.push(`P${i},SKU-${i},pcs,0,false`);
      }

      const exactRes = await parseProductsImportBytes(
        new TextEncoder().encode(exactLines.join('\n')),
        'csv',
      );
      expect(exactRes.ok).toBe(true);
      if (exactRes.ok) {
        expect(exactRes.rowCount).toBe(10_000);
        expect(exactRes.rows[0]?.rowNumber).toBe(1);
        expect(exactRes.rows[9_999]?.rowNumber).toBe(10_000);
      }

      exactLines.push('P10001,SKU-10001,pcs,0,false');
      const overRes = await parseProductsImportBytes(
        new TextEncoder().encode(exactLines.join('\n')),
        'csv',
      );
      expect(overRes).toEqual({
        ok: false,
        reason: 'too_many_rows',
        rowCount: 10_001,
      });
    });

    it('accepts file content at exactly 10 MB (10,485,760 bytes) and rejects 10 MB + 1 byte', () => {
      const exactBytes = new Uint8Array(IMPORT_MAX_FILE_BYTES);
      exactBytes.fill(0x61); // 'a' (valid UTF-8 ASCII)
      const headerBytes = new TextEncoder().encode(
        'product_name,sku,base_unit,minimum_stock,tracks_expiry\n',
      );
      exactBytes.set(headerBytes, 0);

      expect(
        validateImportFileMetadata({
          filename: 'exact-10mb.csv',
          sizeBytes: exactBytes.byteLength,
        }),
      ).toEqual({ ok: true, format: 'csv' });
      expect(
        validateImportFile(
          { filename: 'exact-10mb.csv', sizeBytes: exactBytes.byteLength },
          exactBytes,
        ),
      ).toMatchObject({ ok: true, format: 'csv', sizeBytes: IMPORT_MAX_FILE_BYTES });

      const overBytes = new Uint8Array(IMPORT_MAX_FILE_BYTES + 1);
      overBytes.fill(0x61);
      expect(
        validateImportFileMetadata({ filename: 'over-10mb.csv', sizeBytes: overBytes.byteLength }),
      ).toEqual({ ok: false, reason: 'file_too_large' });
      expect(
        validateImportFile(
          { filename: 'over-10mb.csv', sizeBytes: overBytes.byteLength },
          overBytes,
        ),
      ).toEqual({
        ok: false,
        reason: 'file_too_large',
        sizeBytes: IMPORT_MAX_FILE_BYTES + 1,
      });
    });

    it('keeps default staging chunks within 250 rows / 850 KB and hard-clamps below DB 500 rows / 1 MB limits', () => {
      const enc = new TextEncoder();

      // Case A: 600 small rows -> split by default 250-row cap ([250, 250, 100])
      const smallRows = Array.from({ length: 600 }, (_, i) => ({
        rowNumber: i + 1,
        rawPayload: { product_name: `Item ${i + 1}`, sku: `S-${i + 1}` },
      }));
      const smallChunks = chunkStagedImportRows(smallRows);
      expect(smallChunks.map((c) => c.length)).toEqual([250, 250, 100]);
      for (const chunk of smallChunks) {
        expect(chunk.length).toBeLessThanOrEqual(IMPORT_STAGING_CLIENT_MAX_ROWS);
        expect(chunk.length).toBeLessThanOrEqual(IMPORT_STAGING_CHUNK_MAX_ROWS);
        const httpSerialized = JSON.stringify({ rows: chunk });
        const rpcSerialized = JSON.stringify(
          chunk.map((r) => ({ row_number: r.rowNumber, raw_payload: r.rawPayload })),
        );
        expect(enc.encode(httpSerialized).byteLength).toBeLessThanOrEqual(
          IMPORT_STAGING_CLIENT_MAX_BYTES,
        );
        expect(enc.encode(rpcSerialized).byteLength).toBeLessThanOrEqual(
          IMPORT_STAGING_CLIENT_MAX_BYTES,
        );
        expect(enc.encode(rpcSerialized).byteLength).toBeLessThanOrEqual(
          IMPORT_STAGING_CHUNK_MAX_BYTES,
        );
      }

      // Case B: 120 large rows (~12 KB each = ~1.44 MB total) -> split by 850 KB byte cap well before 250 rows
      const largeRows = Array.from({ length: 120 }, (_, i) => ({
        rowNumber: i + 1,
        rawPayload: {
          product_name: `Large ${i + 1}`,
          sku: `L-${i + 1}`,
          description: 'D'.repeat(12_000),
        },
      }));
      const largeChunks = chunkStagedImportRows(largeRows);
      expect(largeChunks.length).toBeGreaterThanOrEqual(2);
      expect(largeChunks.flat().length).toBe(120);
      for (const chunk of largeChunks) {
        expect(chunk.length).toBeLessThan(IMPORT_STAGING_CLIENT_MAX_ROWS);
        const httpSerialized = JSON.stringify({ rows: chunk });
        const rpcSerialized = JSON.stringify(
          chunk.map((r) => ({ row_number: r.rowNumber, raw_payload: r.rawPayload })),
        );
        expect(enc.encode(httpSerialized).byteLength).toBeLessThanOrEqual(
          IMPORT_STAGING_CLIENT_MAX_BYTES,
        );
        expect(enc.encode(rpcSerialized).byteLength).toBeLessThanOrEqual(
          IMPORT_STAGING_CLIENT_MAX_BYTES,
        );
        expect(enc.encode(rpcSerialized).byteLength).toBeLessThanOrEqual(
          IMPORT_STAGING_CHUNK_MAX_BYTES,
        );
      }

      // Case C: Caller passing values above DB hard caps is clamped to <= 500 rows & <= 1 MB
      const clampedChunks = chunkStagedImportRows(smallRows, 9999, 9_999_999);
      expect(clampedChunks.map((c) => c.length)).toEqual([500, 100]);
      for (const chunk of clampedChunks) {
        expect(chunk.length).toBeLessThanOrEqual(IMPORT_STAGING_CHUNK_MAX_ROWS);
        const serialized = JSON.stringify(
          chunk.map((r) => ({ row_number: r.rowNumber, raw_payload: r.rawPayload })),
        );
        expect(enc.encode(serialized).byteLength).toBeLessThanOrEqual(
          IMPORT_STAGING_CHUNK_MAX_BYTES,
        );
      }
    });
  });

  describe('Phase 4C Route Handlers (/stage, /validate, /start, /commit, /cancel)', () => {
    const jobId = '22222222-2222-4222-8222-222222222222';
    const routeCtx = { params: Promise.resolve({ jobId }) };

    it('enforces 401/403 authorization and 413 1 MB payload cap on /stage', async () => {
      mockRequireAuthenticatedOwner.mockRejectedValueOnce(new AuthenticationRequiredError());
      const res401 = await stageRoute(
        new Request(`http://localhost/api/imports/${jobId}/stage`, { method: 'POST', body: '{}' }),
        routeCtx,
      );
      expect(res401.status).toBe(401);

      mockRequireAuthenticatedOwner.mockRejectedValueOnce(new OwnerAuthorizationError());
      const res403 = await validateRoute(
        new Request(`http://localhost/api/imports/${jobId}/validate`, { method: 'POST' }),
        routeCtx,
      );
      expect(res403.status).toBe(403);

      mockRequireAuthenticatedOwner.mockResolvedValueOnce({ supabase: { rpc: vi.fn() } });
      const hugeBody = JSON.stringify({
        rows: [{ rowNumber: 1, rawPayload: { description: 'A'.repeat(1_050_000) } }],
      });
      const res413 = await stageRoute(
        new Request(`http://localhost/api/imports/${jobId}/stage`, {
          method: 'POST',
          body: hugeBody,
        }),
        routeCtx,
      );
      expect(res413.status).toBe(413);

      // 501 rows exceeds IMPORT_STAGING_CHUNK_MAX_ROWS (500) -> rejected 400 before RPC
      const rpcSpy = vi.fn();
      mockRequireAuthenticatedOwner.mockResolvedValueOnce({ supabase: { rpc: rpcSpy } });
      const tooManyRowsBody = JSON.stringify({
        rows: Array.from({ length: 501 }, (_, i) => ({
          rowNumber: i + 1,
          rawPayload: { sku: `S-${i + 1}` },
        })),
      });
      const res400Rows = await stageRoute(
        new Request(`http://localhost/api/imports/${jobId}/stage`, {
          method: 'POST',
          body: tooManyRowsBody,
        }),
        routeCtx,
      );
      expect(res400Rows.status).toBe(400);
      expect(rpcSpy).not.toHaveBeenCalled();
    });

    it('maps 501 IMPORT_WORKER_NOT_READY (opening_stock) and 503 MAINTENANCE_ACTIVE cleanly', async () => {
      mockRequireAuthenticatedOwner.mockResolvedValueOnce({
        supabase: {
          rpc: vi.fn().mockResolvedValue({
            data: null,
            error: {
              code: '0A000',
              message: 'Validation worker not ready',
              details: 'stockwise_code=IMPORT_WORKER_NOT_READY',
            },
          }),
        },
      });
      const res501 = await validateRoute(
        new Request(`http://localhost/api/imports/${jobId}/validate`, { method: 'POST' }),
        routeCtx,
      );
      expect(res501.status).toBe(501);

      mockRequireAuthenticatedOwner.mockResolvedValueOnce({
        supabase: {
          rpc: vi.fn().mockResolvedValue({
            data: null,
            error: {
              code: '55P03',
              message: 'Maintenance mode active',
              details: 'stockwise_code=MAINTENANCE_ACTIVE',
            },
          }),
        },
      });
      const res503 = await commitRoute(
        new Request(`http://localhost/api/imports/${jobId}/commit`, {
          method: 'POST',
          body: JSON.stringify({ leaseToken: '33333333-3333-4333-8333-333333333333' }),
        }),
        routeCtx,
      );
      expect(res503.status).toBe(503);

      mockRequireAuthenticatedOwner.mockResolvedValueOnce({
        supabase: {
          rpc: vi.fn().mockResolvedValue({
            data: {
              job_id: jobId,
              status: 'processing',
              lease_token: '33333333-3333-4333-8333-333333333333',
              lease_expires_at: '2026-12-14T12:00:00Z',
              resumed: false,
              remaining_valid_rows: 2,
            },
            error: null,
          }),
        },
      });
      const startOk = await startRoute(
        new Request(`http://localhost/api/imports/${jobId}/start`, { method: 'POST' }),
        routeCtx,
      );
      expect(startOk.status).toBe(200);

      mockRequireAuthenticatedOwner.mockResolvedValueOnce({
        supabase: {
          rpc: vi.fn().mockResolvedValue({
            data: {
              job_id: jobId,
              status: 'cancelled',
              processed_rows: 0,
              succeeded_rows: 0,
              skipped_rows: 0,
              failed_rows: 0,
              aborted_remaining_rows: 0,
              idempotent_replay: false,
            },
            error: null,
          }),
        },
      });
      const cancelOk = await cancelRoute(
        new Request(`http://localhost/api/imports/${jobId}/cancel`, { method: 'POST' }),
        routeCtx,
      );
      expect(cancelOk.status).toBe(200);
    });
  });

  describe('ImportExportWorkspace UI workflow (preview, commit, safe retry & maintenance lock)', () => {
    it('locks upload/commit during maintenance and preserves exactly 2 import-type radios', () => {
      renderWithIntl(<ImportExportWorkspace maintenanceActive />);
      expect(screen.getByTestId('import-maintenance-locked')).toBeInTheDocument();
      expect(screen.getAllByRole('radio')).toHaveLength(2);
      expect(screen.getByTestId('import-upload-validate-button')).toBeDisabled();
    });

    it('runs upload -> verify -> stage -> server validation preview -> failed commit retry -> confirmed completion', async () => {
      mockUploadImportFileAuthenticated.mockResolvedValue({ ok: true });

      let commitCallCount = 0;
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/api/imports/jobs') {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                jobId: 'job-4c-1',
                storageBucket: 'stockwise-temp',
                storagePath: 'imports/job-4c-1/file.csv',
                uploadStrategy: 'standard',
                status: 'uploaded',
                idempotentReplay: false,
              },
            }),
            { status: 201 },
          );
        }
        if (url === '/api/imports/job-4c-1/verify') {
          return new Response(JSON.stringify({ ok: true, data: { status: 'uploaded' } }), {
            status: 200,
          });
        }
        if (url === '/api/imports/job-4c-1/stage') {
          return new Response(JSON.stringify({ ok: true, data: { totalRows: 2 } }), {
            status: 200,
          });
        }
        if (url === '/api/imports/job-4c-1/validate') {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                jobId: 'job-4c-1',
                totalRows: 2,
                validRows: 1,
                creatableRows: 1,
                duplicateSkipRows: 0,
                invalidRows: 1,
              },
            }),
            { status: 200 },
          );
        }
        if (url.startsWith('/api/imports/job-4c-1/errors')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                job: { id: 'job-4c-1' },
                totalMatching: 2,
                returnedCount: 2,
                hasMore: false,
                nextAfterRowNumber: null,
                rows: [
                  {
                    id: 'r1',
                    rowNumber: 1,
                    groupKey: 'row:1',
                    validationStatus: 'valid',
                    errors: [],
                    rawPayload: { sku: 'OK-1', product_name: 'Kopi Baru' },
                    targetProductId: null,
                    createdProductId: null,
                    createdTransactionId: null,
                    processedAt: null,
                  },
                  {
                    id: 'r2',
                    rowNumber: 2,
                    groupKey: 'row:2',
                    validationStatus: 'invalid',
                    errors: [
                      {
                        code: 'CATEGORY_NOT_FOUND',
                        message_key: 'importExport.rowErrors.categoryNotFound',
                        field: 'category',
                        params: { value: 'Hantu' },
                        source: 'validation',
                      },
                    ],
                    rawPayload: { sku: 'BAD-2', product_name: 'Produk Error' },
                    targetProductId: null,
                    createdProductId: null,
                    createdTransactionId: null,
                    processedAt: null,
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url === '/api/imports/job-4c-1/start') {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                jobId: 'job-4c-1',
                leaseToken: 'lease-4c-1',
                remainingValidRows: 1,
              },
            }),
            { status: 200 },
          );
        }
        if (url === '/api/imports/job-4c-1/commit') {
          commitCallCount += 1;
          if (commitCallCount === 1) {
            return new Response(
              JSON.stringify({ ok: false, code: 'INTERNAL_ERROR', messageKey: 'errors.internal' }),
              { status: 500 },
            );
          }
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                jobId: 'job-4c-1',
                status: 'completed_with_errors',
                totalRows: 2,
                processedRows: 1,
                succeededRows: 1,
                skippedRows: 0,
                failedRows: 0,
                invalidRows: 1,
                done: true,
              },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      });

      renderWithIntl(<ImportExportWorkspace />);

      const csvBytes = new TextEncoder().encode(
        'product_name,sku,base_unit,minimum_stock,tracks_expiry,category\n' +
          'Kopi Baru,OK-1,pcs,5,false,\n' +
          'Produk Error,BAD-2,pcs,5,false,Hantu\n',
      );
      const csvFile = new File([csvBytes], 'products.csv', { type: 'text/csv' });

      fireEvent.change(screen.getByTestId('import-file-input'), {
        target: { files: [csvFile] },
      });
      fireEvent.click(screen.getByTestId('import-upload-validate-button'));

      // Preview renders authoritative counts & localized error text before commit
      await waitFor(() => {
        expect(screen.getByTestId('import-validation-preview')).toBeInTheDocument();
        expect(screen.getByTestId('import-preview-creatable')).toHaveTextContent('1');
        expect(screen.getByTestId('import-preview-invalid')).toHaveTextContent('1');
        expect(screen.getByText(/Kategori "Hantu" tidak ditemukan/)).toBeInTheDocument();
      });

      // Attempt 1 commit fails transiently -> MUST NOT show completion summary, shows retry button
      fireEvent.click(screen.getByTestId('import-commit-button'));
      await waitFor(() => {
        expect(screen.getByTestId('import-workflow-error')).toBeInTheDocument();
        expect(screen.getByTestId('import-retry-commit-button')).toBeInTheDocument();
      });
      expect(screen.queryByTestId('import-commit-summary')).not.toBeInTheDocument();

      // Retry commit reuses active lease -> succeeds & refreshes history
      fireEvent.click(screen.getByTestId('import-retry-commit-button'));
      await waitFor(() => {
        expect(screen.getByTestId('import-commit-summary')).toBeInTheDocument();
      });
      expect(mockRefresh).toHaveBeenCalledTimes(1);
      expect(commitCallCount).toBe(2);

      fetchMock.mockRestore();
    });
  });

  describe('Localization parity (Phase 4C ID & EN)', () => {
    const flatten = (value: unknown, prefix = ''): string[] =>
      value && typeof value === 'object'
        ? Object.entries(value).flatMap(([k, v]) => flatten(v, prefix ? `${prefix}.${k}` : k))
        : [prefix];

    it('keeps 100% key parity across importExport and errors in ID and EN', () => {
      expect(flatten(idMessages.importExport).sort()).toEqual(
        flatten(enMessages.importExport).sort(),
      );
      expect(flatten(idMessages.errors).sort()).toEqual(flatten(enMessages.errors).sort());
    });
  });
});
