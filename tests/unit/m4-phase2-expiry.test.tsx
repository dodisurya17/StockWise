import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import idMessages from '../../messages/id.json';

vi.mock('server-only', () => ({}));

const mockPush = vi.fn();
const mockRefresh = vi.fn();
const mockReplace = vi.fn();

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
  useRouter: () => ({
    push: mockPush,
    refresh: mockRefresh,
    replace: mockReplace,
  }),
  usePathname: () => '/expiry',
}));

const mockToastSuccess = vi.fn();
const mockToastError = vi.fn();
vi.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

const mockCreateAndPostTx = vi.fn();
vi.mock('@/lib/actions/inventory-transactions', () => ({
  createAndPostInventoryTransactionAction: (...args: unknown[]) => mockCreateAndPostTx(...args),
}));

const mockRequirePageAppContext = vi.fn();
vi.mock('@/lib/queries/app-context', () => ({
  requirePageAppContext: (...args: unknown[]) => mockRequirePageAppContext(...args),
}));

const mockLoadMetrics = vi.fn();
vi.mock('@/lib/queries/inventory-metrics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/queries/inventory-metrics')>();
  return {
    ...actual,
    loadCanonicalInventoryMetrics: (...args: unknown[]) => mockLoadMetrics(...args),
  };
});

vi.mock('next-intl/server', () => ({
  getTranslations: vi.fn().mockResolvedValue((key: string) => key),
}));

import ExpiryAlertsPage from '@/app/[locale]/(app)/expiry/page';
import { ExpiryAlertsWorkspace } from '@/components/expiry/ExpiryAlertsWorkspace';
import { AppSidebar } from '@/components/layout/AppSidebar';
import { MobileNavigation } from '@/components/layout/MobileNavigation';
import { TransactionWorkbench } from '@/components/transactions/TransactionWorkbench';
import { IDLE_SYSTEM_OPERATION_STATUS } from '@/lib/constants/features';
import { APP_ROUTES, MAIN_NAV_ITEMS, filterNavItemsByFeatures } from '@/lib/constants/navigation';
import {
  classifyExpiryBucket,
  compareFefoBatches,
  evaluateExpiryStatus,
  matchesExpiryCategory,
  normalizeExpiryWarningThresholds,
  planFefoAllocations,
} from '@/lib/inventory/calculations';
import { resolveStockOutInitialDraft } from '@/lib/inventory/stock-out-prefill';
import type { AuthenticatedAppContext } from '@/lib/queries/app-context';
import type { ExpiryBatchSnapshot } from '@/lib/queries/inventory-metrics';
import {
  type TransactionFormBootstrap,
  getBusinessLocalDateIso,
} from '@/lib/queries/transaction-form-data';

function renderWithIntl(ui: React.ReactNode) {
  return render(
    <NextIntlClientProvider locale="id" messages={idMessages}>
      {ui}
    </NextIntlClientProvider>,
  );
}

function makeBatch(overrides: Partial<ExpiryBatchSnapshot> = {}): ExpiryBatchSnapshot {
  return {
    batchId: '11111111-1111-4111-8111-111111111111',
    productId: '22222222-2222-4222-8222-222222222222',
    productName: 'Susu UHT 1L',
    productSku: 'SKU-SUSU-01',
    productIsActive: true,
    baseUnitId: '00000000-0000-4000-8000-000000000101',
    batchNumber: 'BATCH-EXP-01',
    expiryDate: '2026-12-10',
    receivedAt: '2026-11-01T00:00:00Z',
    quantityOnHand: 5,
    quantityOnHandText: '5',
    unitSymbol: 'pcs',
    averageUnitCost: 15000,
    estimatedValue: 75000,
    level: 'expired',
    bucket: 'expired',
    daysUntilExpiry: -4,
    matchedThresholdDays: null,
    ...overrides,
  };
}

describe('M4 Phase 2 — Expiry Alerts Classification, Timezone, Auth, FEFO & Disposal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Expiry threshold classification & timezone date boundaries', () => {
    it('classifies every threshold boundary accurately (expired, <=1d, <=7d, <=14d, <=30d, >30d)', () => {
      const today = '2026-12-14';
      const cases = [
        { date: '2026-12-13', days: -1, level: 'expired', bucket: 'expired' },
        { date: '2026-12-14', days: 0, level: 'expiring_soon', bucket: 'due_1d' },
        { date: '2026-12-15', days: 1, level: 'expiring_soon', bucket: 'due_1d' },
        { date: '2026-12-16', days: 2, level: 'expiring_soon', bucket: 'due_7d' },
        { date: '2026-12-21', days: 7, level: 'expiring_soon', bucket: 'due_7d' },
        { date: '2026-12-22', days: 8, level: 'expiring_soon', bucket: 'due_14d' },
        { date: '2026-12-28', days: 14, level: 'expiring_soon', bucket: 'due_14d' },
        { date: '2026-12-29', days: 15, level: 'expiring_soon', bucket: 'due_30d' },
        { date: '2027-01-13', days: 30, level: 'expiring_soon', bucket: 'due_30d' },
        { date: '2027-01-14', days: 31, level: 'ok', bucket: 'safe' },
      ] as const;

      for (const c of cases) {
        const res = evaluateExpiryStatus({ expiryDate: c.date, businessDate: today });
        expect(res.daysUntilExpiry).toBe(c.days);
        expect(res.level).toBe(c.level);
        expect(classifyExpiryBucket(res.daysUntilExpiry)).toBe(c.bucket);
      }

      // Exclusive category membership checks (every batch belongs to exactly ONE bucket)
      const exclusiveBuckets = [
        'expired',
        'due_1d',
        'due_7d',
        'due_14d',
        'due_30d',
        'safe',
      ] as const;

      for (const c of cases) {
        const matchedBuckets = exclusiveBuckets.filter((bucket) =>
          matchesExpiryCategory(c.days, bucket),
        );
        expect(matchedBuckets).toEqual([c.bucket]);
        expect(matchesExpiryCategory(c.days, 'all')).toBe(true);
      }

      // Explicitly assert zero overlap between adjacent categories
      expect(matchesExpiryCategory(1, 'due_1d')).toBe(true);
      expect(matchesExpiryCategory(1, 'due_7d')).toBe(false);
      expect(matchesExpiryCategory(7, 'due_7d')).toBe(true);
      expect(matchesExpiryCategory(7, 'due_14d')).toBe(false);
      expect(matchesExpiryCategory(14, 'due_14d')).toBe(true);
      expect(matchesExpiryCategory(14, 'due_30d')).toBe(false);
      expect(matchesExpiryCategory(30, 'due_30d')).toBe(true);
      expect(matchesExpiryCategory(30, 'safe')).toBe(false);
      expect(matchesExpiryCategory(31, 'safe')).toBe(true);

      // Sum of exclusive bucket counts across a mixed set equals total batch count
      const totalMatched = exclusiveBuckets.reduce(
        (sum, bucket) => sum + cases.filter((c) => matchesExpiryCategory(c.days, bucket)).length,
        0,
      );
      expect(totalMatched).toBe(cases.length);

      // Threshold normalization deduplicates and sorts ascending
      expect(normalizeExpiryWarningThresholds([30, 7, 14, 7, 1, -5, 999])).toEqual([1, 7, 14, 30]);
      expect(normalizeExpiryWarningThresholds([])).toEqual([1, 7, 14, 30]);
    });

    it('evaluates expiry against business timezone date (Asia/Jakarta UTC+7 crossing midnight ahead of UTC)', () => {
      // 2026-12-14 18:00 UTC is already 2026-12-15 01:00 in Asia/Jakarta (UTC+7)
      const utcInstant = new Date('2026-12-14T18:00:00Z');
      const utcDate = getBusinessLocalDateIso('UTC', utcInstant);
      const jakartaDate = getBusinessLocalDateIso('Asia/Jakarta', utcInstant);

      expect(utcDate).toBe('2026-12-14');
      expect(jakartaDate).toBe('2026-12-15');

      // A batch expiring 2026-12-14 is still due today in UTC, but EXPIRED in Asia/Jakarta
      expect(evaluateExpiryStatus({ expiryDate: '2026-12-14', businessDate: utcDate }).level).toBe(
        'expiring_soon',
      );
      expect(
        evaluateExpiryStatus({ expiryDate: '2026-12-14', businessDate: jakartaDate }).level,
      ).toBe('expired');

      // Blank or invalid timezone falls back safely to Asia/Jakarta
      expect(getBusinessLocalDateIso('', utcInstant)).toBe('2026-12-15');
      expect(getBusinessLocalDateIso('Invalid/Zone', utcInstant)).toBe('2026-12-15');
    });

    it('sorts batches deterministically in FEFO order and blocks expired batches on ordinary Stock Out', () => {
      const batches = [
        {
          batchId: 'b-3',
          batchNumber: 'B3',
          expiryDate: '2026-12-20',
          receivedAt: '2026-12-02T00:00:00Z',
          quantityOnHand: '10',
        },
        {
          batchId: 'b-2',
          batchNumber: 'B2',
          expiryDate: '2026-12-20',
          receivedAt: '2026-12-01T00:00:00Z',
          quantityOnHand: '4',
        },
        {
          batchId: 'b-1',
          batchNumber: 'B1',
          expiryDate: '2026-12-10',
          receivedAt: '2026-11-01T00:00:00Z',
          quantityOnHand: '5',
        },
      ];

      const sorted = [...batches].sort(compareFefoBatches);
      expect(sorted.map((b) => b.batchId)).toEqual(['b-1', 'b-2', 'b-3']);

      // Normal sale must NEVER allocate expired batch b-1
      const saleAlloc = planFefoAllocations({
        batches,
        requestedBaseQuantity: '6',
        businessDate: '2026-12-14',
        reasonCode: 'sale',
      });
      expect(saleAlloc.map((a) => ({ id: a.batchId, qty: a.allocatedQuantity }))).toEqual([
        { id: 'b-2', qty: '4.0000' },
        { id: 'b-3', qty: '2.0000' },
      ]);

      // Requesting 15 for normal sale must fail (only 14 non-expired eligible)
      expect(() =>
        planFefoAllocations({
          batches,
          requestedBaseQuantity: '15',
          businessDate: '2026-12-14',
          reasonCode: 'sale',
        }),
      ).toThrow(/Insufficient eligible batch stock/i);

      // Expired disposal explicitly allows expired batch b-1 first
      const disposalAlloc = planFefoAllocations({
        batches,
        requestedBaseQuantity: '5',
        businessDate: '2026-12-14',
        reasonCode: 'expired',
      });
      expect(disposalAlloc).toEqual([
        expect.objectContaining({ batchId: 'b-1', allocatedQuantity: '5.0000', isExpired: true }),
      ]);
    });
  });

  describe('Feature-gated navigation & server-side /expiry authorization', () => {
    it('shows Expiry Alerts in desktop AppSidebar and MobileNavigation only when expiry_tracking is enabled', () => {
      expect(APP_ROUTES.expiry).toBe('/expiry');
      expect(
        filterNavItemsByFeatures(MAIN_NAV_ITEMS, { expiry_tracking: false }).some(
          (i) => i.id === 'expiry',
        ),
      ).toBe(false);
      expect(
        filterNavItemsByFeatures(MAIN_NAV_ITEMS, { expiry_tracking: true }).some(
          (i) => i.id === 'expiry',
        ),
      ).toBe(true);

      const { rerender } = renderWithIntl(
        <AppSidebar
          collapsed={false}
          onToggleCollapse={() => {}}
          enabledFeatures={{ expiry_tracking: false }}
        />,
      );
      expect(screen.queryByText('Peringatan Kedaluwarsa')).not.toBeInTheDocument();

      rerender(
        <NextIntlClientProvider locale="id" messages={idMessages}>
          <AppSidebar
            collapsed={false}
            onToggleCollapse={() => {}}
            enabledFeatures={{ expiry_tracking: true }}
          />
        </NextIntlClientProvider>,
      );
      expect(screen.getByText('Peringatan Kedaluwarsa')).toBeInTheDocument();

      renderWithIntl(
        <MobileNavigation
          drawerOpen
          onDrawerOpenChange={() => {}}
          enabledFeatures={{ expiry_tracking: true }}
        />,
      );
      expect(screen.getAllByText('Peringatan Kedaluwarsa').length).toBeGreaterThanOrEqual(2);
    });

    it('enforces server-side feature guard on /expiry and skips batch metrics query when expiry_tracking is disabled', async () => {
      const disabledContext = {
        enabledFeatures: {
          barcode_scanner: false,
          expiry_tracking: false,
          import_export: false,
          backup_restore: false,
        },
        settings: { timezone: 'Asia/Jakarta', currencyCode: 'IDR' },
        maintenance: IDLE_SYSTEM_OPERATION_STATUS,
      } as unknown as AuthenticatedAppContext;

      mockRequirePageAppContext.mockResolvedValueOnce(disabledContext);

      const element = await ExpiryAlertsPage({
        params: Promise.resolve({ locale: 'id' }),
        searchParams: Promise.resolve({}),
      });

      render(element);

      expect(mockRequirePageAppContext).toHaveBeenCalledWith('id');
      expect(mockLoadMetrics).not.toHaveBeenCalled();
      expect(screen.getByTestId('expiry-page-feature-disabled')).toBeInTheDocument();
    });
  });

  describe('ExpiryAlertsWorkspace UI states, pagination, search & guided disposal', () => {
    it('renders empty state cleanly when no active expiry batches exist', () => {
      renderWithIntl(
        <ExpiryAlertsWorkspace
          batches={[]}
          businessDate="2026-12-14"
          timezone="Asia/Jakarta"
          currencyCode="IDR"
          maintenance={IDLE_SYSTEM_OPERATION_STATUS}
        />,
      );

      expect(screen.getByText('Belum ada batch terlacak aktif')).toBeInTheDocument();
    });

    it('filters by category and search, paginates >20 rows, and preserves exact batch quantities & links', () => {
      const generated: ExpiryBatchSnapshot[] = [
        makeBatch({
          batchId: 'b-exp',
          batchNumber: 'EXP-UNIQUE-99',
          productName: 'Yogurt Berry',
          productSku: 'SKU-YOG-99',
          quantityOnHand: 3,
          quantityOnHandText: '3',
          daysUntilExpiry: -2,
          bucket: 'expired',
          level: 'expired',
        }),
        ...Array.from({ length: 22 }, (_, i) =>
          makeBatch({
            batchId: `b-soon-${i}`,
            batchNumber: `SOON-${String(i + 1).padStart(2, '0')}`,
            productName: `Produk Uji ${i + 1}`,
            productSku: `SKU-UJI-${i + 1}`,
            quantityOnHand: i + 1,
            quantityOnHandText: String(i + 1),
            expiryDate: '2026-12-20',
            daysUntilExpiry: 6,
            bucket: 'due_7d',
            level: 'expiring_soon',
          }),
        ),
      ];

      renderWithIntl(
        <ExpiryAlertsWorkspace
          batches={generated}
          businessDate="2026-12-14"
          timezone="Asia/Jakarta"
          currencyCode="IDR"
          maintenance={IDLE_SYSTEM_OPERATION_STATUS}
        />,
      );

      // Total 23 rows -> page 1 shows 20 rows, Next button advances to page 2
      expect(screen.getByText(/Menampilkan 1–20 dari 23 data/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Lanjut' }));
      expect(screen.getByText(/Menampilkan 21–23 dari 23 data/)).toBeInTheDocument();

      // Search isolates exact batch
      const searchBox = screen.getByPlaceholderText(/Cari nama produk, SKU, atau nomor batch/i);
      fireEvent.change(searchBox, { target: { value: 'EXP-UNIQUE-99' } });
      expect(screen.getByTestId('expiry-row-EXP-UNIQUE-99')).toBeInTheDocument();
      expect(screen.getByTestId('expiry-row-EXP-UNIQUE-99')).toHaveTextContent('3 pcs');

      // Search with no match renders empty-filter state
      fireEvent.change(searchBox, { target: { value: 'TIDAK-ADA-BATCH' } });
      expect(screen.getByText('Tidak ada batch yang cocok')).toBeInTheDocument();
    });

    it('posts targeted expired disposal via authoritative RPC, preserves idempotency key on retry, and locks during maintenance', async () => {
      const expiredBatch = makeBatch();

      mockCreateAndPostTx
        .mockResolvedValueOnce({
          ok: false,
          code: 'MAINTENANCE_ACTIVE',
          messageKey: 'errors.maintenanceActive',
        })
        .mockResolvedValueOnce({
          ok: true,
          data: {
            transaction_id: 'tx-disp-1',
            transaction_number: 'TRX-OUT-20261214-000010',
            transaction_type: 'stock_out',
            posted_at: '2026-12-14T03:00:00Z',
            idempotent_replay: false,
          },
        });

      const { rerender } = renderWithIntl(
        <ExpiryAlertsWorkspace
          batches={[expiredBatch]}
          businessDate="2026-12-14"
          timezone="Asia/Jakarta"
          currencyCode="IDR"
          maintenance={IDLE_SYSTEM_OPERATION_STATUS}
        />,
      );

      fireEvent.click(screen.getByTestId('dispose-batch-BATCH-EXP-01'));
      expect(screen.getByText('Catat Pembuangan Stok Kedaluwarsa')).toBeInTheDocument();

      // Exceeding batch quantity is blocked client-side before RPC call
      const qtyInput = screen.getByLabelText(/Jumlah Pembuangan/i);
      fireEvent.change(qtyInput, { target: { value: '99' } });
      fireEvent.click(screen.getByTestId('confirm-expired-disposal'));
      expect(screen.getByTestId('expiry-disposal-error')).toBeInTheDocument();
      expect(mockCreateAndPostTx).not.toHaveBeenCalled();

      // Valid quantity: first attempt fails with maintenance error
      fireEvent.change(qtyInput, { target: { value: '5' } });
      fireEvent.click(screen.getByTestId('confirm-expired-disposal'));

      await waitFor(() => {
        expect(mockCreateAndPostTx).toHaveBeenCalledTimes(1);
      });
      const firstPayload = mockCreateAndPostTx.mock.calls[0]?.[0];
      expect(firstPayload).toMatchObject({
        transaction_type: 'stock_out',
        reason_code: 'expired',
        items: [
          {
            product_id: expiredBatch.productId,
            entered_quantity: '5',
            entered_unit_id: expiredBatch.baseUnitId,
            batch_id: expiredBatch.batchId,
          },
        ],
      });

      // Retry without changing inputs preserves exact idempotency_key and succeeds
      fireEvent.click(screen.getByTestId('confirm-expired-disposal'));
      await waitFor(() => {
        expect(mockCreateAndPostTx).toHaveBeenCalledTimes(2);
      });
      const secondPayload = mockCreateAndPostTx.mock.calls[1]?.[0];
      expect(secondPayload.idempotency_key).toBe(firstPayload.idempotency_key);

      await waitFor(() => {
        expect(screen.getByTestId('expiry-disposal-success')).toHaveTextContent(
          'TRX-OUT-20261214-000010',
        );
      });
      expect(mockRefresh).toHaveBeenCalledTimes(1);

      // Maintenance active disables disposal action
      rerender(
        <NextIntlClientProvider locale="id" messages={idMessages}>
          <ExpiryAlertsWorkspace
            batches={[expiredBatch]}
            businessDate="2026-12-14"
            timezone="Asia/Jakarta"
            currencyCode="IDR"
            maintenance={{
              state: 'active',
              operationType: 'backup',
              startedAt: '2026-12-14T02:00:00Z',
              leaseExpiresAt: null,
              heartbeatAt: null,
            }}
          />
        </NextIntlClientProvider>,
      );
      expect(screen.getByTestId('dispose-batch-BATCH-EXP-01')).toBeDisabled();
    });

    it('recovers cleanly from thrown network exceptions during disposal and preserves idempotency key on retry', async () => {
      const expiredBatch = makeBatch();

      mockCreateAndPostTx
        .mockRejectedValueOnce(new Error('Network request failed'))
        .mockResolvedValueOnce({
          ok: true,
          data: {
            transaction_id: 'tx-disp-net-1',
            transaction_number: 'TRX-OUT-20261214-000011',
            transaction_type: 'stock_out',
            posted_at: '2026-12-14T03:05:00Z',
            idempotent_replay: false,
          },
        });

      renderWithIntl(
        <ExpiryAlertsWorkspace
          batches={[expiredBatch]}
          businessDate="2026-12-14"
          timezone="Asia/Jakarta"
          currencyCode="IDR"
          maintenance={IDLE_SYSTEM_OPERATION_STATUS}
        />,
      );

      fireEvent.click(screen.getByTestId('dispose-batch-BATCH-EXP-01'));
      const confirmBtn = screen.getByTestId('confirm-expired-disposal');
      fireEvent.click(confirmBtn);

      await waitFor(() => {
        expect(screen.getByTestId('expiry-disposal-error')).toBeInTheDocument();
      });
      // Pending lock is released in finally so user can retry immediately
      expect(confirmBtn).not.toBeDisabled();

      const firstKey = mockCreateAndPostTx.mock.calls[0]?.[0]?.idempotency_key;
      fireEvent.click(confirmBtn);

      await waitFor(() => {
        expect(mockCreateAndPostTx).toHaveBeenCalledTimes(2);
      });
      expect(mockCreateAndPostTx.mock.calls[1]?.[0]?.idempotency_key).toBe(firstKey);
      await waitFor(() => {
        expect(screen.getByTestId('expiry-disposal-success')).toHaveTextContent(
          'TRX-OUT-20261214-000011',
        );
      });
    });

    it('reconciles exclusive tab counts so the sum of exclusive categories equals All Batches', () => {
      const mixedBatches: ExpiryBatchSnapshot[] = [
        makeBatch({
          batchId: 'b-exp',
          batchNumber: 'B-EXP',
          daysUntilExpiry: -3,
          bucket: 'expired',
        }),
        makeBatch({
          batchId: 'b-0d',
          batchNumber: 'B-0D',
          daysUntilExpiry: 0,
          bucket: 'due_1d',
          level: 'expiring_soon',
        }),
        makeBatch({
          batchId: 'b-1d',
          batchNumber: 'B-1D',
          daysUntilExpiry: 1,
          bucket: 'due_1d',
          level: 'expiring_soon',
        }),
        makeBatch({
          batchId: 'b-5d',
          batchNumber: 'B-5D',
          daysUntilExpiry: 5,
          bucket: 'due_7d',
          level: 'expiring_soon',
        }),
        makeBatch({
          batchId: 'b-10d',
          batchNumber: 'B-10D',
          daysUntilExpiry: 10,
          bucket: 'due_14d',
          level: 'expiring_soon',
        }),
        makeBatch({
          batchId: 'b-25d',
          batchNumber: 'B-25D',
          daysUntilExpiry: 25,
          bucket: 'due_30d',
          level: 'expiring_soon',
        }),
        makeBatch({
          batchId: 'b-45d',
          batchNumber: 'B-45D',
          daysUntilExpiry: 45,
          bucket: 'safe',
          level: 'ok',
        }),
      ];

      renderWithIntl(
        <ExpiryAlertsWorkspace
          batches={mixedBatches}
          businessDate="2026-12-14"
          timezone="Asia/Jakarta"
          currencyCode="IDR"
          maintenance={IDLE_SYSTEM_OPERATION_STATUS}
        />,
      );

      expect(screen.getByTestId('expiry-tab-all')).toHaveTextContent('(7)');
      expect(screen.getByTestId('expiry-tab-expired')).toHaveTextContent('(1)');
      expect(screen.getByTestId('expiry-tab-due_1d')).toHaveTextContent('(2)');
      expect(screen.getByTestId('expiry-tab-due_7d')).toHaveTextContent('(1)');
      expect(screen.getByTestId('expiry-tab-due_14d')).toHaveTextContent('(1)');
      expect(screen.getByTestId('expiry-tab-due_30d')).toHaveTextContent('(1)');
      expect(screen.getByTestId('expiry-tab-safe')).toHaveTextContent('(1)');
    });
  });

  describe('Stock Out URL prefill validation & TransactionWorkbench expired disposal UI restrictions', () => {
    const bootstrapFixture: TransactionFormBootstrap = {
      businessDate: '2026-12-14',
      timezone: 'Asia/Jakarta',
      currencyCode: 'IDR',
      expiryTrackingEnabled: true,
      barcodeScannerEnabled: false,
      suppliers: [],
      products: [
        {
          id: 'prod-exp',
          sku: 'SKU-EXP',
          name: 'Susu Segar',
          barcodes: [],
          baseUnitId: 'unit-pcs',
          baseUnitSymbol: 'pcs',
          baseUnitDimension: 'count',
          purchasePrice: '10000',
          averageUnitCost: '10000',
          quantityOnHand: '15',
          tracksExpiry: true,
          isActive: true,
          units: [
            {
              unitId: 'unit-pcs',
              name: 'Pcs',
              symbol: 'pcs',
              dimension: 'count',
              allowsDecimal: false,
              conversionFactor: '1',
              isBase: true,
            },
          ],
          batches: [
            {
              batchId: 'batch-past',
              batchNumber: 'B-PAST',
              expiryDate: '2026-12-12',
              receivedAt: '2026-11-01T00:00:00Z',
              quantityOnHand: '5',
            },
            {
              batchId: 'batch-today',
              batchNumber: 'B-TODAY',
              expiryDate: '2026-12-14',
              receivedAt: '2026-11-02T00:00:00Z',
              quantityOnHand: '4',
            },
            {
              batchId: 'batch-future',
              batchNumber: 'B-FUTURE',
              expiryDate: '2026-12-25',
              receivedAt: '2026-11-03T00:00:00Z',
              quantityOnHand: '6',
            },
          ],
        },
        {
          id: 'prod-no-exp',
          sku: 'SKU-NOEXP',
          name: 'Piring Keramik',
          barcodes: [],
          baseUnitId: 'unit-pcs',
          baseUnitSymbol: 'pcs',
          baseUnitDimension: 'count',
          purchasePrice: '20000',
          averageUnitCost: '20000',
          quantityOnHand: '10',
          tracksExpiry: false,
          isActive: true,
          units: [
            {
              unitId: 'unit-pcs',
              name: 'Pcs',
              symbol: 'pcs',
              dimension: 'count',
              allowsDecimal: false,
              conversionFactor: '1',
              isBase: true,
            },
          ],
          batches: [],
        },
      ],
    };

    it('accepts expired batch URL prefill and rejects today, future, and non-expiry product prefills', () => {
      const valid = resolveStockOutInitialDraft(
        { productId: 'prod-exp', batchId: 'batch-past', reason: 'expired', qty: '5' },
        bootstrapFixture,
      );
      expect(valid).toEqual({
        reasonCode: 'expired',
        productId: 'prod-exp',
        enteredUnitId: 'unit-pcs',
        batchId: 'batch-past',
        enteredQuantity: '5',
      });

      const todayRejected = resolveStockOutInitialDraft(
        { productId: 'prod-exp', batchId: 'batch-today', reason: 'expired', qty: '2' },
        bootstrapFixture,
      );
      expect(todayRejected?.batchId).toBeUndefined();
      expect(todayRejected?.enteredQuantity).toBeUndefined();
      expect(todayRejected?.prefillRejectedReason).toBe('non_expired_batch');

      const futureRejected = resolveStockOutInitialDraft(
        { productId: 'prod-exp', batchId: 'batch-future', reason: 'expired', qty: '2' },
        bootstrapFixture,
      );
      expect(futureRejected?.batchId).toBeUndefined();
      expect(futureRejected?.prefillRejectedReason).toBe('non_expired_batch');

      const nonExpiryRejected = resolveStockOutInitialDraft(
        { productId: 'prod-no-exp', batchId: 'batch-past', reason: 'expired', qty: '2' },
        bootstrapFixture,
      );
      expect(nonExpiryRejected?.productId).toBeUndefined();
      expect(nonExpiryRejected?.batchId).toBeUndefined();
      expect(nonExpiryRejected?.prefillRejectedReason).toBe('non_expiry_product');
    });

    it('restricts expired disposal UI dropdown strictly to expired batches, removes Automatic FEFO, and requires explicit selection', () => {
      renderWithIntl(
        <TransactionWorkbench
          mode="stock_out"
          bootstrap={bootstrapFixture}
          initialDraft={{
            reasonCode: 'expired',
            productId: 'prod-exp',
            enteredUnitId: 'unit-pcs',
            enteredQuantity: '2',
          }}
        />,
      );

      const batchSelect = screen.getByTestId('expired-disposal-batch-select') as HTMLSelectElement;
      const optionTexts = Array.from(batchSelect.options).map((o) => o.textContent ?? '');

      // Only genuinely expired batch B-PAST is offered; today, future, and Automatic FEFO are excluded
      expect(optionTexts.some((txt) => txt.includes('B-PAST'))).toBe(true);
      expect(optionTexts.some((txt) => txt.includes('B-TODAY'))).toBe(false);
      expect(optionTexts.some((txt) => txt.includes('B-FUTURE'))).toBe(false);
      expect(optionTexts.some((txt) => /FEFO/i.test(txt))).toBe(false);

      // Submitting without choosing an expired batch fails client-side before calling Server Action
      fireEvent.click(screen.getByRole('button', { name: 'Posting Stok Keluar' }));
      expect(mockCreateAndPostTx).not.toHaveBeenCalled();
      expect(
        screen.getByText(
          'Pembuangan stok kedaluwarsa mewajibkan pemilihan batch kedaluwarsa secara eksplisit.',
        ),
      ).toBeInTheDocument();
    });

    it('does not expose expired reason_code on adjustment workbench', () => {
      renderWithIntl(<TransactionWorkbench mode="adjustment" bootstrap={bootstrapFixture} />);
      const adjSelect = document.getElementById('tx-adj-reason') as HTMLSelectElement;
      const values = Array.from(adjSelect.options).map((o) => o.value);
      expect(values).not.toContain('expired');
    });
  });
});
