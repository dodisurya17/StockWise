import fs from 'node:fs';
import path from 'node:path';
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

import { POST as commitRoute } from '@/app/api/imports/[jobId]/commit/route';
import { POST as validateRoute } from '@/app/api/imports/[jobId]/validate/route';
import { ImportExportWorkspace } from '@/components/import-export/ImportExportWorkspace';
import { STOCKWISE_CODE_TO_MESSAGE_KEY } from '@/lib/import-export/errors';
import { IMPORT_MAX_DATA_ROWS } from '@/lib/import-export/limits';
import {
  groupOpeningStockRowsBySkuPreview,
  parseOpeningStockImportBytes,
} from '@/lib/import-export/opening-stock-parser';

function renderWithIntl(ui: React.ReactNode, locale: 'id' | 'en' = 'id') {
  return render(
    <NextIntlClientProvider locale={locale} messages={locale === 'id' ? idMessages : enMessages}>
      {ui}
    </NextIntlClientProvider>,
  );
}

function lookup(catalog: unknown, key: string): unknown {
  return key
    .split('.')
    .reduce<unknown>(
      (node, part) =>
        node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined,
      catalog,
    );
}

const encode = (s: string) => new TextEncoder().encode(s);

describe('M4 Phase 4D — Opening Stock Import parser, routes & UI', () => {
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

  describe('opening-stock-parser.ts', () => {
    it('parses CSV with BOM preserving leading zeros, batch case, exact decimals, and drops unknown columns', async () => {
      const csv =
        '﻿SKU,quantity,Unit,unit_cost,batch_number,expiry_date,manufactured_date,notes,extra\r\n' +
        '00123,12.5000,kg,45000.1234,bAtCh-01,2027-06-30,2026-12-01,"Rak ""A"", baris 2",ignored\r\n' +
        ',,,,,,,,\r\n' +
        'NON-1,3,pcs,0,,,,,\r\n';
      const res = await parseOpeningStockImportBytes(encode(csv), 'csv');
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.rowCount).toBe(2);
      expect(res.rows[0]).toEqual({
        rowNumber: 1,
        rawPayload: {
          sku: '00123',
          quantity: '12.5000',
          unit: 'kg',
          unit_cost: '45000.1234',
          batch_number: 'bAtCh-01',
          expiry_date: '2027-06-30',
          manufactured_date: '2026-12-01',
          notes: 'Rak "A", baris 2',
        },
      });
      expect(res.rows[1]?.rowNumber).toBe(2);
      expect(res.rows[1]?.rawPayload).not.toHaveProperty('extra');
    });

    it('accepts unit_code or unit_name in place of unit', async () => {
      const res = await parseOpeningStockImportBytes(
        encode('sku,quantity,unit_code,unit_cost\nA,1,pcs,10\n'),
        'csv',
      );
      expect(res.ok).toBe(true);
      const res2 = await parseOpeningStockImportBytes(
        encode('sku,quantity,unit_name,unit_cost\nA,1,Pieces,10\n'),
        'csv',
      );
      expect(res2.ok).toBe(true);
    });

    it('parses real XLSX: raw numeric strings and Date cells as UTC YYYY-MM-DD', async () => {
      const { default: writeExcelFile } = await import('write-excel-file/node');
      const buf = await writeExcelFile(
        [
          [
            { value: 'sku' },
            { value: 'quantity' },
            { value: 'unit' },
            { value: 'unit_cost' },
            { value: 'batch_number' },
            { value: 'expiry_date' },
          ],
          [
            { value: '00987', type: String },
            { value: 2.5, type: Number },
            { value: 'kg', type: String },
            { value: 12345.6789, type: Number },
            { value: 'B-001', type: String },
            { value: new Date(Date.UTC(2027, 1, 28)), type: Date },
          ],
        ],
        { dateFormat: 'yyyy-mm-dd' },
      ).toBuffer();

      const res = await parseOpeningStockImportBytes(new Uint8Array(buf), 'xlsx');
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.rows[0]?.rawPayload).toEqual({
        sku: '00987',
        quantity: '2.5',
        unit: 'kg',
        unit_cost: '12345.6789',
        batch_number: 'B-001',
        expiry_date: '2027-02-28',
      });
    });

    it('rejects empty files, missing/duplicate headers, header-only files, and > 10,000 rows', async () => {
      expect(await parseOpeningStockImportBytes(new Uint8Array(), 'csv')).toEqual({
        ok: false,
        reason: 'empty_file',
      });

      const missing = await parseOpeningStockImportBytes(encode('sku,quantity\nA,1\n'), 'csv');
      expect(missing).toMatchObject({
        ok: false,
        reason: 'missing_required_columns',
        missingColumns: ['unit', 'unit_cost'],
      });

      const dup = await parseOpeningStockImportBytes(
        encode('sku,SKU,quantity,unit,unit_cost\nA,A,1,pcs,1\n'),
        'csv',
      );
      expect(dup).toMatchObject({
        ok: false,
        reason: 'duplicate_headers',
        duplicateHeaders: ['sku'],
      });

      expect(
        await parseOpeningStockImportBytes(encode('sku,quantity,unit,unit_cost\n'), 'csv'),
      ).toEqual({ ok: false, reason: 'empty_data_rows' });

      expect(
        await parseOpeningStockImportBytes(Uint8Array.from([0x73, 0xe9, 0x0a]), 'csv'),
      ).toEqual({ ok: false, reason: 'malformed_csv' });

      const header = 'sku,quantity,unit,unit_cost\n';
      const okRows = 'A,1,pcs,1\n'.repeat(IMPORT_MAX_DATA_ROWS);
      const atLimit = await parseOpeningStockImportBytes(encode(header + okRows), 'csv');
      expect(atLimit.ok).toBe(true);
      const over = await parseOpeningStockImportBytes(
        encode(header + okRows + 'A,1,pcs,1\n'),
        'csv',
      );
      expect(over).toMatchObject({ ok: false, reason: 'too_many_rows' });
    });

    it('previews groups by trimmed, case-insensitive SKU in first-row order (non-authoritative)', () => {
      const groups = groupOpeningStockRowsBySkuPreview([
        { rowNumber: 1, rawPayload: { sku: ' B-1 ' } },
        { rowNumber: 2, rawPayload: { sku: 'a-1' } },
        { rowNumber: 3, rawPayload: { sku: 'b-1' } },
        { rowNumber: 4, rawPayload: { sku: 'A-1' } },
      ]);
      expect(groups.map((g) => [g.displaySku, g.rowNumbers])).toEqual([
        ['B-1', [1, 3]],
        ['a-1', [2, 4]],
      ]);
    });
  });

  describe('Localized structured error coverage', () => {
    it('every message_key emitted by the Phase 4D migration exists in ID and EN', () => {
      const sql = fs.readFileSync(
        path.resolve(
          __dirname,
          '../../supabase/migrations/20261214000120_opening_stock_import_workers.sql',
        ),
        'utf8',
      );
      const keys = new Set(
        Array.from(
          sql.matchAll(/'((?:importExport\.rowErrors|errors)\.[A-Za-z]+)'/g),
          (m) => m[1]!,
        ),
      );
      expect(keys.size).toBeGreaterThan(20);
      for (const key of keys) {
        expect(lookup(enMessages, key), `en: ${key}`).toEqual(expect.any(String));
        expect(lookup(idMessages, key), `id: ${key}`).toEqual(expect.any(String));
      }
    });

    it('every STOCKWISE_CODE_TO_MESSAGE_KEY entry resolves in ID and EN', () => {
      for (const [code, key] of Object.entries(STOCKWISE_CODE_TO_MESSAGE_KEY)) {
        expect(lookup(enMessages, key), `en: ${code} -> ${key}`).toEqual(expect.any(String));
        expect(lookup(idMessages, key), `id: ${code} -> ${key}`).toEqual(expect.any(String));
      }
    });
  });

  describe('Route handlers expose group-level results', () => {
    const jobId = '11111111-1111-4111-8111-111111111111';
    const routeCtx = { params: Promise.resolve({ jobId }) };

    it('/validate returns group counters', async () => {
      mockRequireAuthenticatedOwner.mockResolvedValueOnce({
        supabase: {
          rpc: vi.fn().mockResolvedValue({
            data: {
              job_id: jobId,
              status: 'validated',
              total_rows: 4,
              valid_rows: 3,
              creatable_rows: 3,
              duplicate_skip_rows: 0,
              invalid_rows: 1,
              total_groups: 3,
              valid_groups: 2,
              duplicate_skip_groups: 0,
              invalid_groups: 1,
              error_summary: [],
              validated_at: '2026-12-14T00:00:00Z',
              idempotent_replay: false,
            },
            error: null,
          }),
        },
      });
      const res = await validateRoute(
        new Request(`http://localhost/api/imports/${jobId}/validate`, { method: 'POST' }),
        routeCtx,
      );
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.data).toMatchObject({ totalGroups: 3, validGroups: 2, invalidGroups: 1 });
    });

    it('/commit maps per-group transactions and counters', async () => {
      const rpc = vi.fn().mockResolvedValue({
        data: {
          job_id: jobId,
          status: 'processing',
          chunk_processed: 3,
          chunk_succeeded: 3,
          chunk_skipped: 0,
          chunk_failed: 0,
          chunk_groups_processed: 1,
          chunk_groups_succeeded: 1,
          chunk_groups_skipped: 0,
          chunk_groups_failed: 0,
          chunk_transactions: [
            {
              product_id: '22222222-2222-4222-8222-222222222222',
              product_sku: 'OS-A',
              product_name: 'Susu',
              transaction_id: '33333333-3333-4333-8333-333333333333',
              transaction_number: 'TRX-OPN-000001',
              row_count: 3,
              idempotent_replay: false,
            },
          ],
          transactions_created: 1,
          remaining_valid_rows: 1,
          remaining_valid_groups: 1,
          total_rows: 4,
          valid_rows: 4,
          invalid_rows: 0,
          processed_rows: 3,
          succeeded_rows: 3,
          skipped_rows: 0,
          failed_rows: 0,
          error_summary: [],
          done: false,
        },
        error: null,
      });
      mockRequireAuthenticatedOwner.mockResolvedValueOnce({ supabase: { rpc } });
      const res = await commitRoute(
        new Request(`http://localhost/api/imports/${jobId}/commit`, {
          method: 'POST',
          body: JSON.stringify({ leaseToken: '44444444-4444-4444-8444-444444444444' }),
        }),
        routeCtx,
      );
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.data).toMatchObject({
        chunkGroupsSucceeded: 1,
        transactionsCreated: 1,
        remainingValidGroups: 1,
        done: false,
        chunkTransactions: [
          {
            productSku: 'OS-A',
            transactionNumber: 'TRX-OPN-000001',
            rowCount: 3,
            idempotentReplay: false,
          },
        ],
      });
    });
  });

  describe('ImportExportWorkspace Opening Stock workflow', () => {
    it('enables the Opening Stock workflow with atomic-group notice and opening-stock duplicate policy', () => {
      renderWithIntl(<ImportExportWorkspace />, 'en');
      fireEvent.click(screen.getByTestId('import-type-opening_stock'));
      expect(screen.getByTestId('import-opening-stock-atomic-notice')).toHaveTextContent(
        'none of that product is posted',
      );
      expect(screen.getByTestId('import-duplicate-policy')).toHaveTextContent(
        'already have opening stock',
      );
      expect(screen.getByTestId('import-upload-validate-button')).toBeInTheDocument();
    });

    it('runs upload -> validate preview (groups, batch, group error) -> chunked commit -> transaction summary', async () => {
      mockUploadImportFileAuthenticated.mockResolvedValue({ ok: true });
      const jobsBodies: unknown[] = [];
      const stagedRows: unknown[] = [];
      let commitCalls = 0;

      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        const json = (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), { status });
        if (url === '/api/imports/jobs') {
          jobsBodies.push(JSON.parse(String(init?.body)));
          return json(
            {
              ok: true,
              data: {
                jobId: 'job-4d',
                storageBucket: 'stockwise-temp',
                storagePath: 'imports/job-4d/f.csv',
                uploadStrategy: 'standard',
                status: 'uploaded',
                idempotentReplay: false,
              },
            },
            201,
          );
        }
        if (url === '/api/imports/job-4d/verify') return json({ ok: true, data: {} });
        if (url === '/api/imports/job-4d/stage') {
          stagedRows.push(...(JSON.parse(String(init?.body)) as { rows: unknown[] }).rows);
          return json({ ok: true, data: {} });
        }
        if (url === '/api/imports/job-4d/validate') {
          return json({
            ok: true,
            data: {
              jobId: 'job-4d',
              totalRows: 4,
              validRows: 3,
              creatableRows: 3,
              duplicateSkipRows: 0,
              invalidRows: 1,
              validGroups: 2,
            },
          });
        }
        if (url.startsWith('/api/imports/job-4d/errors')) {
          return json({
            ok: true,
            data: {
              job: { id: 'job-4d' },
              totalMatching: 2,
              returnedCount: 2,
              hasMore: false,
              nextAfterRowNumber: null,
              rows: [
                {
                  id: 'r1',
                  rowNumber: 1,
                  groupKey: 'p-a',
                  validationStatus: 'valid',
                  errors: [],
                  rawPayload: { sku: 'OS-A', batch_number: 'A1' },
                  targetProductId: 'p-a',
                  targetProductName: 'Susu Segar',
                  createdProductId: null,
                  createdTransactionId: null,
                  processedAt: null,
                },
                {
                  id: 'r4',
                  rowNumber: 4,
                  groupKey: 'p-x',
                  validationStatus: 'invalid',
                  errors: [
                    {
                      code: 'GROUP_HAS_INVALID_ROWS',
                      message_key: 'importExport.rowErrors.groupHasInvalidRows',
                      field: 'sku',
                      params: { sku: 'OS-X', firstRow: 3 },
                      source: 'validation',
                    },
                  ],
                  rawPayload: { sku: 'OS-X', batch_number: 'X2' },
                  targetProductId: 'p-x',
                  createdProductId: null,
                  createdTransactionId: null,
                  processedAt: null,
                },
              ],
            },
          });
        }
        if (url === '/api/imports/job-4d/start') {
          return json({
            ok: true,
            data: { jobId: 'job-4d', leaseToken: 'lease-4d', remainingValidRows: 3 },
          });
        }
        if (url === '/api/imports/job-4d/commit') {
          commitCalls += 1;
          const base = {
            jobId: 'job-4d',
            totalRows: 4,
            skippedRows: 0,
            failedRows: 0,
            invalidRows: 1,
          };
          if (commitCalls === 1) {
            return json({
              ok: true,
              data: {
                ...base,
                status: 'processing',
                processedRows: 2,
                succeededRows: 2,
                chunkTransactions: [
                  {
                    productId: 'p-a',
                    productSku: 'OS-A',
                    productName: 'Susu Segar',
                    transactionId: 'tx-a',
                    transactionNumber: 'TRX-OPN-000101',
                    rowCount: 2,
                    idempotentReplay: false,
                  },
                ],
                transactionsCreated: 1,
                done: false,
              },
            });
          }
          return json({
            ok: true,
            data: {
              ...base,
              status: 'completed_with_errors',
              processedRows: 3,
              succeededRows: 3,
              chunkTransactions: [
                {
                  productId: 'p-c',
                  productSku: 'OS-C',
                  productName: 'Minyak',
                  transactionId: 'tx-c',
                  transactionNumber: 'TRX-OPN-000102',
                  rowCount: 1,
                  idempotentReplay: false,
                },
              ],
              transactionsCreated: 2,
              done: true,
            },
          });
        }
        return json({ ok: false }, 404);
      });

      renderWithIntl(<ImportExportWorkspace />, 'en');
      fireEvent.click(screen.getByTestId('import-type-opening_stock'));

      const csv =
        'sku,quantity,unit,unit_cost,batch_number,expiry_date\n' +
        'OS-A,10,pcs,1000,A1,2027-01-31\n' +
        'OS-A,5,pcs,1200,A2,2027-02-28\n' +
        'OS-X,1,pcs,1,X1,2027-01-01\n' +
        'OS-X,-1,pcs,1,X2,2027-01-01\n';
      fireEvent.change(screen.getByTestId('import-file-input'), {
        target: { files: [new File([encode(csv)], 'opening.csv', { type: 'text/csv' })] },
      });
      fireEvent.click(screen.getByTestId('import-upload-validate-button'));

      await waitFor(() => {
        expect(screen.getByTestId('import-validation-preview')).toBeInTheDocument();
        expect(screen.getByTestId('import-preview-groups')).toHaveTextContent('2');
        expect(screen.getByText(/Batch A1/)).toBeInTheDocument();
        expect(screen.getByText(/Susu Segar/)).toBeInTheDocument();
        expect(
          screen.getByText(/another row of product "OS-X" \(row #3\) has an error/),
        ).toBeInTheDocument();
      });

      expect(jobsBodies[0]).toMatchObject({ importType: 'opening_stock' });
      expect(stagedRows).toHaveLength(4);
      expect(stagedRows[3]).toMatchObject({
        rowNumber: 4,
        rawPayload: { sku: 'OS-X', quantity: '-1', batch_number: 'X2' },
      });
      expect(screen.getByTestId('import-commit-button')).toHaveTextContent(
        'Post Opening Stock (3 rows, 2 products)',
      );

      fireEvent.click(screen.getByTestId('import-commit-button'));
      await waitFor(() => {
        expect(screen.getByTestId('import-commit-summary')).toBeInTheDocument();
      });
      expect(commitCalls).toBe(2);
      expect(screen.getByTestId('import-commit-summary-text')).toHaveTextContent(
        '3 rows posted in 2 transactions',
      );
      const txList = screen.getByTestId('import-posted-transactions');
      expect(txList).toHaveTextContent('TRX-OPN-000101 · OS-A (2 rows)');
      expect(txList).toHaveTextContent('TRX-OPN-000102 · OS-C (1 rows)');
      expect(mockRefresh).toHaveBeenCalledTimes(1);

      fetchMock.mockRestore();
    });
  });
});
