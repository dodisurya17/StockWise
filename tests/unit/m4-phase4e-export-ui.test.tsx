import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import enMessages from '../../messages/en.json';
import idMessages from '../../messages/id.json';

import {
  DataExportPanel,
  buildExportUrl,
  isExportBlockedBySystem,
} from '@/components/import-export/DataExportPanel';
import { ImportHistoryPanel } from '@/components/import-export/ImportHistoryPanel';
import { downloadExport } from '@/lib/import-export/browser-download';
import { EXPORT_DATASETS } from '@/lib/import-export/export-format';
import { formatImportRowErrorParams, type ImportJobHistoryItem } from '@/lib/import-export/errors';

function renderWithIntl(ui: React.ReactNode, locale: 'id' | 'en' = 'en') {
  return render(
    <NextIntlClientProvider locale={locale} messages={locale === 'id' ? idMessages : enMessages}>
      {ui}
    </NextIntlClientProvider>,
  );
}

function exportResponse(
  body: string,
  headers: Record<string, string> = {},
  init: { status?: number } = {},
): Response {
  return new Response(body, {
    status: init.status ?? 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition':
        'attachment; filename="stockwise_products_20261214_100000.csv"; filename*=UTF-8\'\'stockwise_products_20261214_100000.csv',
      'X-Export-Row-Count': '3',
      'X-Export-Truncated': 'false',
      'X-Export-Limit': '10000',
      'X-Export-Json-Only-Barcodes': '0',
      ...headers,
    },
  });
}

const createObjectURL = vi.fn(() => 'blob:mock');
const revokeObjectURL = vi.fn();

beforeEach(() => {
  Object.assign(URL, { createObjectURL, revokeObjectURL });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  createObjectURL.mockClear();
});

describe('Phase 4E export helpers', () => {
  it('blocks exports only for recovery_required, unavailable, or an active restore', () => {
    expect(isExportBlockedBySystem('idle', null)).toBe(false);
    expect(isExportBlockedBySystem('active', 'backup')).toBe(false);
    expect(isExportBlockedBySystem('active', 'maintenance')).toBe(false);
    expect(isExportBlockedBySystem('active', 'restore')).toBe(true);
    expect(isExportBlockedBySystem('recovery_required', 'backup')).toBe(true);
    expect(isExportBlockedBySystem('unavailable', null)).toBe(true);
  });

  it('builds export URLs with encoded parameters only', () => {
    expect(
      buildExportUrl({
        dataset: 'stock_in',
        format: 'csv',
        locale: 'id',
        from: '2026-12-01',
        to: '2026-12-14',
      }),
    ).toBe('/api/exports/stock_in?format=csv&locale=id&from=2026-12-01&to=2026-12-14');
    expect(
      buildExportUrl({ dataset: 'products', format: 'xlsx', locale: 'en', includeArchived: true }),
    ).toBe('/api/exports/products?format=xlsx&locale=en&includeArchived=true');
  });

  it('has localized titles for all 8 datasets in ID and EN', () => {
    for (const d of EXPORT_DATASETS) {
      expect(enMessages.importExport.export.datasets[d].title).toBeTruthy();
      expect(idMessages.importExport.export.datasets[d].title).toBeTruthy();
    }
  });
});

describe('Phase 4E downloadExport (success only after the full body is received)', () => {
  it('reports success with filename, count and truncation from headers after the Blob arrives', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        exportResponse('a,b\r\n', { 'X-Export-Truncated': 'true', 'X-Export-Row-Count': '10000' }),
      ),
    );
    const saved: string[] = [];
    const outcome = await downloadExport('/api/exports/products?format=csv', 'x.csv', {
      saveBlob: (_blob, name) => saved.push(name),
    });
    expect(outcome).toMatchObject({
      ok: true,
      filename: 'stockwise_products_20261214_100000.csv',
      rowCount: 10000,
      truncated: true,
    });
    expect(saved).toEqual(['stockwise_products_20261214_100000.csv']);
  });

  it('reports failure (and never saves) when the body stream breaks', async () => {
    const broken = exportResponse('x');
    vi.spyOn(broken, 'blob').mockRejectedValue(new TypeError('network error'));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => broken),
    );
    const saveBlob = vi.fn();
    const outcome = await downloadExport('/api/exports/products?format=csv', 'x.csv', { saveBlob });
    expect(outcome).toEqual({
      ok: false,
      messageKey: 'importExport.export.errors.network',
      status: 0,
    });
    expect(saveBlob).not.toHaveBeenCalled();
  });

  it('reports failure when fewer bytes than X-Export-Byte-Length were received', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => exportResponse('abc', { 'X-Export-Byte-Length': '999' })),
    );
    const saveBlob = vi.fn();
    const outcome = await downloadExport('/u', 'x.csv', { saveBlob });
    expect(outcome.ok).toBe(false);
    expect(saveBlob).not.toHaveBeenCalled();
  });

  it('surfaces the structured server messageKey on error responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ok: false,
              code: 'FEATURE_DISABLED',
              messageKey: 'errors.importExportDisabled',
            }),
            {
              status: 403,
              headers: { 'Content-Type': 'application/json' },
            },
          ),
      ),
    );
    expect(await downloadExport('/u', 'x.csv')).toEqual({
      ok: false,
      messageKey: 'errors.importExportDisabled',
      status: 403,
    });
  });

  it('maps a network failure before any response to a localized network error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
    );
    expect(await downloadExport('/u', 'x.csv')).toMatchObject({
      ok: false,
      messageKey: 'importExport.export.errors.network',
    });
  });
});

describe('Phase 4E DataExportPanel', () => {
  it('offers the 7 workspace datasets (expiry only when enabled), XLSX recommended by default', () => {
    const { rerender } = renderWithIntl(
      <DataExportPanel
        maintenanceState="idle"
        maintenanceOperation={null}
        expiryTrackingEnabled={false}
      />,
    );
    expect(screen.queryByTestId('export-dataset-expiry')).toBeNull();
    expect(screen.getByTestId('export-dataset-products')).toBeChecked();
    expect(screen.getByTestId('export-format-xlsx')).toBeChecked();
    expect(screen.queryByTestId('export-csv-warning')).toBeNull();
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <DataExportPanel
          maintenanceState="idle"
          maintenanceOperation={null}
          expiryTrackingEnabled
        />
      </NextIntlClientProvider>,
    );
    for (const d of [
      'products',
      'current_stock',
      'stock_movements',
      'stock_in',
      'stock_out',
      'expiry',
      'stock_opname',
    ]) {
      expect(screen.getByTestId(`export-dataset-${d}`)).toBeInTheDocument();
    }
  });

  it('shows the CSV round-trip warning recommending XLSX when CSV is chosen', () => {
    renderWithIntl(
      <DataExportPanel maintenanceState="idle" maintenanceOperation={null} expiryTrackingEnabled />,
    );
    fireEvent.click(screen.getByTestId('export-format-csv'));
    expect(screen.getByTestId('export-csv-warning')).toHaveTextContent(/xlsx/i);
    expect(screen.getByTestId('export-csv-warning')).toHaveTextContent(/not reliable in every/i);
  });

  it('shows date range for ledger datasets and validates from <= to', () => {
    renderWithIntl(
      <DataExportPanel maintenanceState="idle" maintenanceOperation={null} expiryTrackingEnabled />,
    );
    expect(screen.queryByTestId('export-from')).toBeNull();
    expect(screen.getByTestId('export-include-archived')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('export-dataset-stock_in'));
    expect(screen.queryByTestId('export-include-archived')).toBeNull();
    fireEvent.change(screen.getByTestId('export-from'), { target: { value: '2026-12-10' } });
    fireEvent.change(screen.getByTestId('export-to'), { target: { value: '2026-12-01' } });
    expect(screen.getByTestId('export-download')).toBeDisabled();
  });

  it('announces success only after the response body is received, with count and truncation warning', async () => {
    let release: (r: Response) => void = () => undefined;
    const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    renderWithIntl(
      <DataExportPanel maintenanceState="idle" maintenanceOperation={null} expiryTrackingEnabled />,
    );
    fireEvent.click(screen.getByTestId('export-download'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      '/api/exports/products?format=xlsx&locale=en',
    );
    expect(screen.getByTestId('export-download')).toBeDisabled();
    expect(screen.queryByTestId('export-success')).toBeNull();

    release(
      exportResponse('data', { 'X-Export-Row-Count': '10000', 'X-Export-Truncated': 'true' }),
    );
    expect(await screen.findByTestId('export-success')).toHaveTextContent('10,000 rows');
    expect(screen.getByTestId('export-filename')).toHaveTextContent(
      'stockwise_products_20261214_100000.csv',
    );
    expect(screen.getByTestId('export-truncated')).toHaveTextContent('10,000');
    expect(createObjectURL).toHaveBeenCalledTimes(1);
  });

  it('shows no truncation warning when the export is complete', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => exportResponse('data')),
    );
    renderWithIntl(
      <DataExportPanel maintenanceState="idle" maintenanceOperation={null} expiryTrackingEnabled />,
    );
    fireEvent.click(screen.getByTestId('export-download'));
    expect(await screen.findByTestId('export-success')).toHaveTextContent('3 rows');
    expect(screen.queryByTestId('export-truncated')).toBeNull();
  });

  it('shows a localized error and no success state on failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ok: false,
              code: 'MAINTENANCE_ACTIVE',
              messageKey: 'importExport.export.errors.systemUnavailable',
            }),
            { status: 503 },
          ),
      ),
    );
    renderWithIntl(
      <DataExportPanel maintenanceState="idle" maintenanceOperation={null} expiryTrackingEnabled />,
      'id',
    );
    fireEvent.click(screen.getByTestId('export-download'));
    expect(await screen.findByTestId('export-error')).toHaveTextContent(
      idMessages.importExport.export.errors.systemUnavailable,
    );
    expect(screen.queryByTestId('export-success')).toBeNull();
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('keeps export available with a notice during active maintenance', () => {
    renderWithIntl(
      <DataExportPanel
        maintenanceState="active"
        maintenanceOperation="backup"
        expiryTrackingEnabled
      />,
    );
    expect(screen.getByTestId('export-maintenance-notice')).toBeInTheDocument();
    expect(screen.getByTestId('export-download')).toBeEnabled();
  });

  it.each([
    ['recovery_required', 'backup'],
    ['unavailable', null],
    ['active', 'restore'],
  ] as const)('fails closed for %s/%s with a localized error', (state, op) => {
    renderWithIntl(
      <DataExportPanel maintenanceState={state} maintenanceOperation={op} expiryTrackingEnabled />,
    );
    expect(screen.getByTestId('export-unavailable')).toBeInTheDocument();
    expect(screen.getByTestId('export-download')).toBeDisabled();
  });
});

describe('Phase 4E Import History errors export', () => {
  const job: ImportJobHistoryItem = {
    id: 'a1b2c3d4-0000-4000-8000-000000000001',
    importType: 'products',
    fileFormat: 'csv',
    originalFilename: 'p.csv',
    status: 'failed',
    duplicatePolicy: 'reject',
    totalRows: 3,
    validRows: 1,
    invalidRows: 2,
    processedRows: 0,
    succeededRows: 0,
    skippedRows: 0,
    failedRows: 0,
    errorSummary: [],
    lastErrorCode: null,
    createdAt: '2026-12-14T00:00:00Z',
    validatedAt: null,
    completedAt: null,
    expiresAt: '2026-12-21T00:00:00Z',
  };

  it('renders per-job error export only when enabled and the job has error rows', () => {
    const { rerender } = renderWithIntl(
      <ImportHistoryPanel jobs={[job]} timezone="Asia/Jakarta" />,
    );
    expect(screen.queryByTestId(`import-errors-export-${job.id}`)).toBeNull();
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ImportHistoryPanel
          jobs={[job, { ...job, id: 'b1b2c3d4-0000-4000-8000-000000000002', invalidRows: 0 }]}
          timezone="Asia/Jakarta"
          errorExportEnabled
        />
      </NextIntlClientProvider>,
    );
    expect(screen.getByTestId(`import-errors-export-${job.id}`)).toBeInTheDocument();
    expect(
      screen.queryByTestId('import-errors-export-b1b2c3d4-0000-4000-8000-000000000002'),
    ).toBeNull();
  });

  it('downloads the job errors and reports the received row count', async () => {
    const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(async () =>
      exportResponse('x', { 'X-Export-Row-Count': '2' }),
    );
    vi.stubGlobal('fetch', fetchMock);
    renderWithIntl(<ImportHistoryPanel jobs={[job]} timezone="Asia/Jakarta" errorExportEnabled />);
    fireEvent.click(screen.getByTestId(`import-errors-export-csv-${job.id}`));
    expect(await screen.findByTestId(`import-errors-export-success-${job.id}`)).toHaveTextContent(
      '2 rows',
    );
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `/api/exports/import_errors?format=csv&locale=en&jobId=${job.id}`,
    );
  });

  it.each([
    ['recovery_required', 'backup'],
    ['unavailable', null],
    ['active', 'restore'],
  ] as const)(
    'disables Import Errors downloads and shows localized notice for %s/%s',
    (state, op) => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      renderWithIntl(
        <ImportHistoryPanel
          jobs={[job]}
          timezone="Asia/Jakarta"
          errorExportEnabled
          maintenanceState={state}
          maintenanceOperation={op}
        />,
      );
      expect(screen.getByTestId(`import-errors-export-unavailable-${job.id}`)).toHaveTextContent(
        enMessages.importExport.export.errors.systemUnavailable,
      );
      expect(screen.getByTestId(`import-errors-export-xlsx-${job.id}`)).toBeDisabled();
      expect(screen.getByTestId(`import-errors-export-csv-${job.id}`)).toBeDisabled();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['active', 'backup'],
    ['active', 'maintenance'],
  ] as const)(
    'keeps Import Errors downloads enabled with maintenance notice during %s/%s',
    async (state, op) => {
      const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(async () =>
        exportResponse('x', { 'X-Export-Row-Count': '2' }),
      );
      vi.stubGlobal('fetch', fetchMock);
      renderWithIntl(
        <ImportHistoryPanel
          jobs={[job]}
          timezone="Asia/Jakarta"
          errorExportEnabled
          maintenanceState={state}
          maintenanceOperation={op}
        />,
      );
      expect(screen.getByTestId(`import-errors-export-maintenance-${job.id}`)).toHaveTextContent(
        enMessages.importExport.export.maintenanceNotice,
      );
      expect(screen.queryByTestId(`import-errors-export-unavailable-${job.id}`)).toBeNull();
      expect(screen.getByTestId(`import-errors-export-csv-${job.id}`)).toBeEnabled();
      fireEvent.click(screen.getByTestId(`import-errors-export-csv-${job.id}`));
      expect(await screen.findByTestId(`import-errors-export-success-${job.id}`)).toHaveTextContent(
        '2 rows',
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );
});

describe('Phase 4E ICU fallback parameters for import row errors', () => {
  const jobWithErrors: ImportJobHistoryItem = {
    id: 'd1b2c3d4-0000-4000-8000-000000000004',
    importType: 'products',
    fileFormat: 'csv',
    originalFilename: 'broken-params.csv',
    status: 'failed',
    duplicatePolicy: 'reject',
    totalRows: 2,
    validRows: 0,
    invalidRows: 2,
    processedRows: 0,
    succeededRows: 0,
    skippedRows: 0,
    failedRows: 0,
    errorSummary: [],
    lastErrorCode: null,
    createdAt: '2026-12-14T00:00:00Z',
    validatedAt: null,
    completedAt: null,
    expiresAt: '2026-12-21T00:00:00Z',
  };

  it('supplies safe defaults for all ICU placeholders without altering valid server params', () => {
    expect(formatImportRowErrorParams(undefined)).toEqual({
      value: '',
      sku: '',
      barcode: '',
      batchNumber: '',
      firstRow: '',
      max: '',
      expected: '',
    });

    expect(
      formatImportRowErrorParams({
        expected: 'A;B',
        batchNumber: 'LOT-01',
        firstRow: 5,
        ignoredObject: { nested: true },
        ignoredNull: null,
      }),
    ).toEqual({
      value: '',
      sku: '',
      barcode: '',
      batchNumber: 'LOT-01',
      firstRow: 5,
      max: '',
      expected: 'A;B',
    });
  });

  it('renders ICU row errors safely in ImportHistoryPanel even when expected/batchNumber params are missing or corrupted', async () => {
    const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              jobId: jobWithErrors.id,
              rows: [
                {
                  id: 'row-2',
                  rowNumber: 2,
                  validationStatus: 'invalid',
                  createdProductId: null,
                  createdTransactionId: null,
                  createdTransactionNumber: null,
                  targetProductSku: null,
                  errors: [
                    {
                      code: 'SECONDARY_BARCODES_PROJECTION_MISMATCH',
                      field: 'secondary_barcodes',
                      message_key: 'importExport.rowErrors.secondaryBarcodesProjectionMismatch',
                      params: {},
                      source: 'validate',
                    },
                    {
                      code: 'BATCH_EXPIRY_MISMATCH',
                      field: 'expiry_date',
                      message_key: 'importExport.rowErrors.batchExpiryMismatch',
                      params: { sku: 'SKU-1', batchNumber: null, value: { bad: true } },
                      source: 'validate',
                    },
                  ],
                },
                {
                  id: 'row-3',
                  rowNumber: 3,
                  validationStatus: 'invalid',
                  createdProductId: null,
                  createdTransactionId: null,
                  createdTransactionNumber: null,
                  targetProductSku: null,
                  errors: [
                    {
                      code: 'SECONDARY_BARCODES_PROJECTION_MISMATCH',
                      field: 'secondary_barcodes',
                      message_key: 'importExport.rowErrors.secondaryBarcodesProjectionMismatch',
                      params: { expected: 'CODE_128:A;B' },
                      source: 'validate',
                    },
                  ],
                },
              ],
              totalMatching: 2,
              hasMore: false,
              nextAfterRowNumber: 3,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);

    renderWithIntl(<ImportHistoryPanel jobs={[jobWithErrors]} timezone="Asia/Jakarta" />);
    fireEvent.click(screen.getByTestId(`import-history-toggle-${jobWithErrors.id}`));

    expect(await screen.findByText(/Expected "CODE_128:A;B"/i)).toBeInTheDocument();
    expect(screen.getByText(/Expected ""/i)).toBeInTheDocument();
    expect(screen.getByText(/Batch "" of "SKU-1"/i)).toBeInTheDocument();
  });
});

describe('Phase 4E CSV warning and JSON-only barcode notice', () => {
  const job: ImportJobHistoryItem = {
    id: 'c1b2c3d4-0000-4000-8000-000000000003',
    importType: 'products',
    fileFormat: 'csv',
    originalFilename: 'p.csv',
    status: 'failed',
    duplicatePolicy: 'reject',
    totalRows: 1,
    validRows: 0,
    invalidRows: 1,
    processedRows: 0,
    succeededRows: 0,
    skippedRows: 0,
    failedRows: 0,
    errorSummary: [],
    lastErrorCode: null,
    createdAt: '2026-12-14T00:00:00Z',
    validatedAt: null,
    completedAt: null,
    expiresAt: '2026-12-21T00:00:00Z',
  };

  it.each([
    [
      'en',
      enMessages,
      [
        '=, +, -, @',
        '＝ ＋ － ＠',
        'a tab',
        'a carriage return',
        'a line feed',
        'spaces come first',
        'not reliable in every spreadsheet application',
        'Excel (.xlsx)',
      ],
    ],
    [
      'id',
      idMessages,
      [
        '=, +, -, @',
        '＝ ＋ － ＠',
        'tab',
        'carriage return',
        'baris baru',
        'didahului spasi',
        'tidak dapat diandalkan di semua aplikasi spreadsheet',
        'Excel (.xlsx)',
      ],
    ],
  ] as const)(
    'the %s CSV warning covers every protected prefix, its limits and the XLSX advice',
    (_l, messages, parts) => {
      for (const part of parts) {
        expect(messages.importExport.export.csvWarning).toContain(part);
      }
    },
  );

  it('shows the complete CSV warning next to every Import Errors download (ID and EN)', () => {
    const { unmount } = renderWithIntl(
      <ImportHistoryPanel jobs={[job]} timezone="Asia/Jakarta" errorExportEnabled />,
    );
    expect(screen.getByTestId(`import-errors-csv-warning-${job.id}`)).toHaveTextContent(
      enMessages.importExport.export.csvWarning,
    );
    unmount();
    renderWithIntl(
      <ImportHistoryPanel jobs={[job]} timezone="Asia/Jakarta" errorExportEnabled />,
      'id',
    );
    expect(screen.getByTestId(`import-errors-csv-warning-${job.id}`)).toHaveTextContent(
      idMessages.importExport.export.csvWarning,
    );
  });

  it('explains that ";" barcodes are kept in secondary_barcodes_json (informational, nothing omitted)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<(input: RequestInfo | URL) => Promise<Response>>(async () =>
        exportResponse('x', { 'X-Export-Json-Only-Barcodes': '2' }),
      ),
    );
    renderWithIntl(
      <DataExportPanel maintenanceState="idle" maintenanceOperation={null} expiryTrackingEnabled />,
    );
    fireEvent.click(screen.getByTestId('export-download'));
    const note = await screen.findByTestId('export-json-only-barcodes');
    expect(note).toHaveTextContent('2 secondary barcodes contain a ";"');
    expect(note).toHaveTextContent('secondary_barcodes_json');
    expect(note).toHaveTextContent('Nothing was left out');
    expect(note).not.toHaveTextContent(/cannot|omitted/i);
  });

  it('has ID/EN messages for the new row error codes', () => {
    for (const key of [
      'invalidSecondaryBarcodesJson',
      'secondaryBarcodesProjectionMismatch',
    ] as const) {
      expect(enMessages.importExport.rowErrors[key]).toBeTruthy();
      expect(idMessages.importExport.rowErrors[key]).toBeTruthy();
    }
    expect(enMessages.importExport.rowErrors.secondaryBarcodesProjectionMismatch).toContain(
      '{expected}',
    );
    expect(idMessages.importExport.rowErrors.secondaryBarcodesProjectionMismatch).toContain(
      '{expected}',
    );
    expect('unrepresentableBarcodes' in enMessages.importExport.export).toBe(false);
  });
});
