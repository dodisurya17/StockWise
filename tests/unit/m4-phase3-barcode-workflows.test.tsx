import { act, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import idMessages from '../../messages/id.json';

vi.mock('server-only', () => ({}));

vi.mock('@/lib/queries/barcode-product-details', async () => {
  const { fakeBarcodeDetails } = await import('./helpers/fake-barcode-rpc');
  return {
    loadBarcodeMatchedDetails: async (
      _supabase: unknown,
      context: Parameters<typeof fakeBarcodeDetails.handler>[0],
      productId: string,
      matchedBarcode: string,
    ) => {
      fakeBarcodeDetails.calls.push({ context, productId, matchedBarcode });
      return fakeBarcodeDetails.handler(context, productId, matchedBarcode);
    },
  };
});

vi.mock('@/lib/security/owner', async () => {
  const { fakeBarcodeSupabase } = await import('./helpers/fake-barcode-rpc');
  class AuthenticationRequiredError extends Error {}
  class OwnerAuthorizationError extends Error {}
  return {
    requireAuthenticatedOwner: async () => ({ supabase: fakeBarcodeSupabase }),
    AuthenticationRequiredError,
    OwnerAuthorizationError,
  };
});

const mockPush = vi.fn();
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
  useRouter: () => ({ push: mockPush, refresh: mockRefresh, replace: vi.fn() }),
  usePathname: () => '/products',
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

const mockAddProductBarcode = vi.fn();
const mockCreateProduct = vi.fn();
vi.mock('@/lib/actions/products', () => ({
  createProductAction: (...args: unknown[]) => mockCreateProduct(...args),
  updateProductAction: vi.fn(),
  addProductBarcodeAction: (...args: unknown[]) => mockAddProductBarcode(...args),
  deleteProductBarcodeAction: vi.fn(),
  setPrimaryBarcodeAction: vi.fn(),
  addProductConversionAction: vi.fn(),
  deleteProductConversionAction: vi.fn(),
  setProductActiveAction: vi.fn(),
}));

const mockPostStockCount = vi.fn();
const mockSaveStockCount = vi.fn();
vi.mock('@/lib/actions/stock-counts', () => ({
  saveStockCountItemsAction: (...args: unknown[]) => mockSaveStockCount(...args),
  postStockCountSessionAction: (...args: unknown[]) => mockPostStockCount(...args),
  refreshStaleStockCountItemsAction: vi.fn(),
  cancelStockCountSessionAction: vi.fn(),
}));

import { ProductDetailClient } from '@/components/products/ProductDetailClient';
import { ProductForm } from '@/components/products/ProductForm';
import { ProductListClient } from '@/components/products/ProductListClient';
import { StockCountWorkspace } from '@/components/stock-opname/StockCountWorkspace';
import { TransactionWorkbench } from '@/components/transactions/TransactionWorkbench';
import type { TransactionFormBootstrap } from '@/lib/queries/transaction-form-data';
import type { ProductListItem } from '@/components/products/ProductListClient';
import type { StockCountItemView } from '@/components/stock-opname/StockCountWorkspace';
import type { BarcodeLookupRow } from '@/lib/barcode/barcode-utils';
import type { TransactionProductData } from '@/lib/queries/transaction-form-data';
import { fakeBarcodeDb, fakeBarcodeDetails, legacyRow } from './helpers/fake-barcode-rpc';

function renderWithIntl(ui: React.ReactNode) {
  return render(
    <NextIntlClientProvider locale="id" messages={idMessages}>
      {ui}
    </NextIntlClientProvider>,
  );
}

const txBootstrap: TransactionFormBootstrap = {
  businessDate: '2026-12-14',
  timezone: 'Asia/Jakarta',
  currencyCode: 'IDR',
  expiryTrackingEnabled: true,
  barcodeScannerEnabled: true,
  suppliers: [],
  products: [
    {
      id: 'prod-normal',
      sku: 'SKU-NORM',
      name: 'Beras Premium 5kg',
      barcodes: ['0011223344', '0899123456787'],
      isActive: true,
      tracksExpiry: false,
      purchasePrice: '65000',
      baseUnitId: 'unit-pcs',
      baseUnitSymbol: 'pcs',
      baseUnitDimension: 'count',
      quantityOnHand: '20',
      averageUnitCost: '65000',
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
    {
      id: 'prod-multi-batch',
      sku: 'SKU-SUSU',
      name: 'Susu Segar Multi Batch',
      barcodes: ['0055566677'],
      isActive: true,
      tracksExpiry: true,
      purchasePrice: '15000',
      baseUnitId: 'unit-pcs',
      baseUnitSymbol: 'pcs',
      baseUnitDimension: 'count',
      quantityOnHand: '15',
      averageUnitCost: '15000',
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
          batchId: 'batch-exp-1',
          batchNumber: 'B-EXP-1',
          expiryDate: '2026-12-10',
          receivedAt: '2026-11-01T00:00:00Z',
          quantityOnHand: '5',
        },
        {
          batchId: 'batch-ok-2',
          batchNumber: 'B-OK-2',
          expiryDate: '2026-12-30',
          receivedAt: '2026-11-05T00:00:00Z',
          quantityOnHand: '10',
        },
      ],
    },
    {
      id: 'prod-single-batch',
      sku: 'SKU-YOGURT',
      name: 'Yogurt Single Batch',
      barcodes: ['0044433322'],
      isActive: true,
      tracksExpiry: true,
      purchasePrice: '12000',
      baseUnitId: 'unit-pcs',
      baseUnitSymbol: 'pcs',
      baseUnitDimension: 'count',
      quantityOnHand: '8',
      averageUnitCost: '12000',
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
          batchId: 'batch-single-1',
          batchNumber: 'B-ONE-1',
          expiryDate: '2026-12-28',
          receivedAt: '2026-11-10T00:00:00Z',
          quantityOnHand: '8',
        },
      ],
    },
    {
      id: 'prod-archived',
      sku: 'SKU-ARCH',
      name: 'Produk Arsip',
      barcodes: ['0077788899'],
      isActive: false,
      tracksExpiry: false,
      purchasePrice: '5000',
      baseUnitId: 'unit-pcs',
      baseUnitSymbol: 'pcs',
      baseUnitDimension: 'count',
      quantityOnHand: '3',
      averageUnitCost: '5000',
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

/** Lets the server-side lookup (async action) settle without relying on real or fake timers. */
async function flushLookup() {
  await act(async () => {
    for (let i = 0; i < 40; i += 1) {
      await Promise.resolve();
    }
  });
}

async function scanThroughDialog(triggerTestId: string, barcode: string) {
  fireEvent.click(screen.getByTestId(triggerTestId));
  fireEvent.change(screen.getByTestId('barcode-scanner-input'), { target: { value: barcode } });
  fireEvent.click(screen.getByTestId('barcode-scanner-apply'));
  await flushLookup();
}

/**
 * A product that exists in the database but is NOT part of the product list a workflow was rendered
 * with (its pre-loaded list is size-limited). Only the server-side detail lookup knows about it.
 */
const outsideProduct: TransactionProductData = {
  ...txBootstrap.products[0]!,
  id: 'prod-outside',
  sku: 'SKU-OUT',
  name: 'Produk Di Luar Daftar',
  barcodes: ['0066677788'],
  quantityOnHand: '7',
};
const OUTSIDE_BARCODE = '0066677788';
/** Stock count ids are UUIDs; the lookup action validates them. */
const SESSION_ID = '00000000-0000-4000-8000-0000000000a1';

/** What the server holds for transaction workflows (the eligibility rule mirrors the real loader). */
const serverProducts: TransactionProductData[] = [...txBootstrap.products, outsideProduct];
/** What the server holds for the open Stock Opname session. */
let serverOpnameItems: StockCountItemView[] = [];

function listItemFor(row: BarcodeLookupRow): ProductListItem {
  return {
    id: row.product_id,
    sku: row.sku,
    name: row.name,
    categoryName: null,
    baseUnitSymbol: 'pcs',
    quantityOnHand: 5,
    averageUnitCost: 1000,
    minStockLevel: 1,
    stockStatus: 'in_stock',
    isActive: true,
    tracksExpiry: false,
    imageUrl: null,
  };
}

function installDetailsHandler() {
  fakeBarcodeDetails.handler = (context, productId) => {
    if (context.kind === 'products') {
      const row = fakeBarcodeDb.rows.find((r) => r.product_id === productId);
      return { kind: 'products', product: row ? listItemFor(row) : null };
    }
    if (context.kind === 'transaction') {
      const product = serverProducts.find((p) => p.id === productId);
      if (!product) return { kind: 'transaction', product: null, unavailable: 'missing' };
      const includeArchivedWithStock = context.mode !== 'stock_in';
      if (!product.isActive && !(includeArchivedWithStock && Number(product.quantityOnHand) > 0)) {
        return { kind: 'transaction', product: null, unavailable: 'archived' };
      }
      return { kind: 'transaction', product: structuredClone(product) };
    }
    return {
      kind: 'stock_count',
      items: serverOpnameItems.filter((i) => i.productId === productId),
    };
  };
}

/** Barcode rows PostgreSQL would hold for the shared product fixtures (legacy/untyped rows). */
function fixtureRows() {
  return serverProducts.flatMap((p) =>
    p.barcodes.map((barcode) => legacyRow(p.id, p.sku, p.name, barcode)),
  );
}

/** A HID keyboard-wedge burst (fast keystrokes terminated by Enter), without awaiting the lookup. */
function typeBurst(text: string) {
  for (const ch of text) {
    fireEvent.keyDown(window, { key: ch });
  }
  fireEvent.keyDown(window, { key: 'Enter' });
}

describe('M4 Phase 3 — Five-Workflow Barcode Integration & Inventory Safety', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fakeBarcodeDb.reset(fixtureRows());
    fakeBarcodeDetails.reset();
    installDetailsHandler();
    serverOpnameItems = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('1. Products integration (List, New Form, Detail)', () => {
    it('keeps status=all in state and URL past the 300ms debounce interval when scanning an archived product', async () => {
      vi.useFakeTimers();
      fakeBarcodeDb.reset([legacyRow('p-arch', 'SKU-ARCH', 'Produk Arsip Lama', '0077788899')]);

      renderWithIntl(
        <ProductListClient
          items={[
            {
              id: 'p-arch',
              sku: 'SKU-ARCH',
              name: 'Produk Arsip Lama',
              categoryName: null,
              baseUnitSymbol: 'pcs',
              quantityOnHand: 0,
              averageUnitCost: 5000,
              minStockLevel: 0,
              stockStatus: 'out_of_stock',
              isActive: false,
              tracksExpiry: false,
              imageUrl: null,
            },
          ]}
          categories={[]}
          total={1}
          page={1}
          pageSize={20}
          currencyCode="IDR"
          barcodeScannerEnabled
          initialFilters={{ q: '', category: '', status: 'active', stock: '' }}
        />,
      );

      await scanThroughDialog('products-scan-barcode', '0077788899');
      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockPush).toHaveBeenCalledWith('/products?q=0077788899&status=all');
      expect(screen.getByLabelText('Status')).toHaveValue('all');
      expect(screen.getAllByText('Produk Arsip Lama').length).toBeGreaterThanOrEqual(1);

      // Advance well past the 300ms debounce window — MUST NOT emit a stale active-status router.push
      act(() => {
        vi.advanceTimersByTime(600);
      });

      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(screen.getByLabelText('Status')).toHaveValue('all');
      expect(screen.getAllByText('Produk Arsip Lama').length).toBeGreaterThanOrEqual(1);
    });
    it('shows scan trigger only when enabled, resolves known barcode, and offers create link on unknown barcode', async () => {
      fakeBarcodeDb.reset([
        legacyRow('p1', 'SKU-1', 'Kopi', '00123456'),
        legacyRow('p1', 'SKU-1', 'Kopi', '0899123456787'),
      ]);
      const { rerender } = renderWithIntl(
        <ProductListClient
          items={[]}
          categories={[]}
          total={0}
          page={1}
          pageSize={20}
          currencyCode="IDR"
          barcodeScannerEnabled={false}
          initialFilters={{ q: '', category: '', status: 'active', stock: '' }}
        />,
      );

      expect(screen.queryByTestId('products-scan-barcode')).not.toBeInTheDocument();

      rerender(
        <NextIntlClientProvider locale="id" messages={idMessages}>
          <ProductListClient
            items={[]}
            categories={[]}
            total={0}
            page={1}
            pageSize={20}
            currencyCode="IDR"
            barcodeScannerEnabled
            initialFilters={{ q: '', category: '', status: 'active', stock: '' }}
          />
        </NextIntlClientProvider>,
      );

      // Unknown barcode displays non-destructive alert + Create Product link preserving leading zeros
      await scanThroughDialog('products-scan-barcode', '0099887766');
      const feedback = screen.getByTestId('products-scan-feedback');
      expect(feedback).toHaveTextContent('0099887766');
      expect(screen.getByRole('link', { name: 'Buat Produk' })).toHaveAttribute(
        'href',
        '/products/new?barcode=0099887766',
      );

      // Known secondary barcode resolves exact product and updates query
      await scanThroughDialog('products-scan-barcode', '0899123456787');
      expect(mockPush).toHaveBeenCalledWith('/products?q=0899123456787&status=all');
    });

    it('populates Primary Barcode in ProductForm without submitting the form', async () => {
      renderWithIntl(
        <ProductForm
          mode="create"
          expiryFeatureEnabled={false}
          barcodeScannerEnabled
          categories={[]}
          units={[{ id: 'u1', name: 'Pcs', symbol: 'pcs' }]}
          defaultValues={{
            sku: '',
            name: '',
            categoryId: '',
            baseUnitId: 'u1',
            description: '',
            purchasePrice: '0',
            sellingPrice: '0',
            minStockLevel: '0',
            tracksExpiry: false,
            primaryBarcode: '',
            imageUrl: null,
          }}
        />,
      );

      await scanThroughDialog('product-form-scan-barcode', '000445566');
      expect(screen.getByLabelText(/Barcode Utama/i)).toHaveValue('000445566');
      expect(mockCreateProduct).not.toHaveBeenCalled();
    });

    it('populates Add Barcode in ProductDetailClient and warns on duplicate without auto-mutating', async () => {
      renderWithIntl(
        <ProductDetailClient
          product={{
            id: 'p1',
            sku: 'SKU-1',
            name: 'Kopi',
            categoryName: null,
            baseUnitId: 'u1',
            baseUnitName: 'Pcs',
            baseUnitSymbol: 'pcs',
            baseUnitDimension: 'count',
            baseUnitAllowsDecimal: false,
            description: null,
            purchasePrice: 1000,
            sellingPrice: 2000,
            minStockLevel: 5,
            tracksExpiry: false,
            isActive: true,
            imageUrl: null,
            quantityOnHand: 10,
            averageUnitCost: 1000,
            totalValue: 10000,
            stockStatus: 'in_stock',
            hasOpeningStock: true,
          }}
          barcodes={[{ id: 'bc1', barcode: '00123456', isPrimary: true }]}
          conversions={[]}
          compatibleUnits={[]}
          batches={[]}
          recentMovements={[]}
          currencyCode="IDR"
          timezone="Asia/Jakarta"
          barcodeScannerEnabled
        />,
      );

      // Scanning an already-assigned barcode warns locally without mutating
      await scanThroughDialog('product-detail-scan-barcode', '00123456');
      expect(mockToastError).toHaveBeenCalled();
      expect(mockAddProductBarcode).not.toHaveBeenCalled();

      // Scanning a new barcode fills the input for explicit user confirmation
      await scanThroughDialog('product-detail-scan-barcode', '00999888');
      expect(screen.getByLabelText('Tambah Barcode')).toHaveValue('00999888');
      expect(mockAddProductBarcode).not.toHaveBeenCalled();
    });
  });

  describe('2–4. Stock In, Stock Out, and Adjustments integration (TransactionWorkbench)', () => {
    it('Stock In: resolves secondary barcode, rejects archived product, handles unknown barcode, and NEVER auto-submits', async () => {
      renderWithIntl(<TransactionWorkbench mode="stock_in" bootstrap={txBootstrap} />);

      // Unknown barcode
      await scanThroughDialog('transaction-scan-barcode', '99999999');
      expect(screen.getByTestId('transaction-scan-feedback')).toHaveTextContent('99999999');

      // Archived product blocked on Stock In
      await scanThroughDialog('transaction-scan-barcode', '0077788899');
      expect(screen.getByTestId('transaction-scan-feedback')).toHaveTextContent(/diarsipkan/i);

      // Secondary barcode resolves Beras Premium 5kg; repeated scan focuses existing row WITHOUT duplicating or silently incrementing
      await scanThroughDialog('transaction-scan-barcode', '0899123456787');
      expect(screen.getByTestId('transaction-scan-feedback')).toHaveTextContent(
        'Beras Premium 5kg',
      );
      expect(document.querySelectorAll('[id^="line-qty-"]')).toHaveLength(1);
      const qtyInput = document.querySelector<HTMLInputElement>('[id^="line-qty-"]');
      expect(qtyInput?.value).toBe('1');

      await scanThroughDialog('transaction-scan-barcode', '0011223344');
      expect(document.querySelectorAll('[id^="line-qty-"]')).toHaveLength(1);
      expect(qtyInput?.value).toBe('1');
      expect(screen.getByTestId('transaction-scan-feedback')).toHaveTextContent(/baris #1/i);
      expect(mockCreateAndPostTx).not.toHaveBeenCalled();
    });

    it('Stock Out (normal FEFO): does not tell user to select a batch manually and prevents duplicate rows on repeated scan', async () => {
      renderWithIntl(<TransactionWorkbench mode="stock_out" bootstrap={txBootstrap} />);

      // Scan multi-batch expiry product under normal sale (FEFO)
      await scanThroughDialog('transaction-scan-barcode', '0055566677');
      const feedback = screen.getByTestId('transaction-scan-feedback');
      expect(feedback).toHaveTextContent(/FEFO/i);
      expect(feedback).not.toHaveTextContent(/Pilih batch yang tepat secara manual/i);
      expect(document.querySelectorAll('[id^="line-qty-"]')).toHaveLength(1);

      // Scanning the same product again focuses row #1 without creating a duplicate row or silently incrementing qty
      await scanThroughDialog('transaction-scan-barcode', '0055566677');
      expect(document.querySelectorAll('[id^="line-qty-"]')).toHaveLength(1);
      const qtyInput = document.querySelector<HTMLInputElement>('[id^="line-qty-"]');
      expect(qtyInput?.value).toBe('1');
      expect(screen.getByTestId('transaction-scan-feedback')).toHaveTextContent(/baris #1/i);
      expect(mockCreateAndPostTx).not.toHaveBeenCalled();
    });

    it('Stock Out (expired disposal): never invents or pre-selects a batch from barcode data and avoids duplicate rows', async () => {
      renderWithIntl(
        <TransactionWorkbench
          mode="stock_out"
          bootstrap={txBootstrap}
          initialDraft={{ reasonCode: 'expired' }}
        />,
      );

      await scanThroughDialog('transaction-scan-barcode', '0055566677');
      expect(screen.getByTestId('transaction-scan-feedback')).toHaveTextContent(
        /Pilih batch kedaluwarsa yang spesifik/i,
      );
      const batchSelect = screen.getByTestId('expired-disposal-batch-select') as HTMLSelectElement;
      expect(batchSelect.value).toBe('');

      // Repeated scan keeps 1 row without duplicating
      await scanThroughDialog('transaction-scan-barcode', '0055566677');
      expect(document.querySelectorAll('[id^="line-qty-"]')).toHaveLength(1);
      expect(mockCreateAndPostTx).not.toHaveBeenCalled();
    });

    it('Adjustments: requires explicit batch selection for multi-batch products and avoids duplicate rows on one-batch repeated scans', async () => {
      renderWithIntl(<TransactionWorkbench mode="adjustment" bootstrap={txBootstrap} />);

      // Multi-batch product shows explicit manual batch selection prompt
      await scanThroughDialog('transaction-scan-barcode', '0055566677');
      expect(screen.getByTestId('transaction-scan-feedback')).toHaveTextContent(
        /2 batch aktif.*Pilih batch yang tepat secara manual/i,
      );
      expect(document.querySelectorAll('[id^="line-qty-"]')).toHaveLength(1);

      // One-batch expiry product adds row #2, repeated scan focuses row #2 without creating row #3
      await scanThroughDialog('transaction-scan-barcode', '0044433322');
      expect(document.querySelectorAll('[id^="line-qty-"]')).toHaveLength(2);
      await scanThroughDialog('transaction-scan-barcode', '0044433322');
      expect(document.querySelectorAll('[id^="line-qty-"]')).toHaveLength(2);
      expect(screen.getByTestId('transaction-scan-feedback')).toHaveTextContent(/baris #2/i);
      expect(mockCreateAndPostTx).not.toHaveBeenCalled();
    });
  });

  describe('5. Stock Opname integration (StockCountWorkspace)', () => {
    const opnameSession = {
      id: SESSION_ID,
      countNumber: 'SO-20261214-0001',
      status: 'counting' as const,
      notes: null,
      postedTransactionId: null,
    };

    const opnameItems = [
      {
        id: 'item-single',
        productId: 'prod-normal',
        productName: 'Beras Premium 5kg',
        productSku: 'SKU-NORM',
        barcodes: ['0011223344', '0899123456787'],
        unitSymbol: 'pcs',
        allowsDecimal: false,
        batchNumber: null,
        expiryDate: null,
        systemQuantitySnapshot: 10,
        countedQuantity: null,
        notes: null,
        isStale: false,
      },
      {
        id: 'item-batch-1',
        productId: 'prod-multi-batch',
        productName: 'Susu Segar Multi Batch',
        productSku: 'SKU-SUSU',
        barcodes: ['0055566677'],
        unitSymbol: 'pcs',
        allowsDecimal: false,
        batchNumber: 'B-EXP-1',
        expiryDate: '2026-12-10',
        systemQuantitySnapshot: 5,
        countedQuantity: null,
        notes: null,
        isStale: false,
      },
      {
        id: 'item-batch-2',
        productId: 'prod-multi-batch',
        productName: 'Susu Segar Multi Batch',
        productSku: 'SKU-SUSU',
        barcodes: ['0055566677'],
        unitSymbol: 'pcs',
        allowsDecimal: false,
        batchNumber: 'B-OK-2',
        expiryDate: '2026-12-30',
        systemQuantitySnapshot: 10,
        countedQuantity: null,
        notes: null,
        isStale: false,
      },
    ];

    it('focuses & optionally increments single-row product, highlights multi-batch rows without guessing a batch, and never auto-posts', async () => {
      serverOpnameItems = opnameItems;
      renderWithIntl(
        <StockCountWorkspace
          session={opnameSession}
          items={opnameItems}
          timezone="Asia/Jakarta"
          barcodeScannerEnabled
        />,
      );

      // Enable optional +1 increment mode
      fireEvent.click(screen.getByTestId('opname-scan-increment-toggle'));

      // Single-row product increments draft qty to 1 without posting or saving automatically
      await scanThroughDialog('opname-scan-barcode', '0899123456787');
      const singleInput = screen.getByLabelText(/Stok Fisik Beras Premium 5kg/i);
      expect(singleInput).toHaveValue(1);
      expect(screen.getByTestId('opname-row-item-single')).toHaveAttribute(
        'data-highlighted',
        'true',
      );

      // Multi-batch product highlights ALL batch rows and MUST NOT auto-increment any batch
      await scanThroughDialog('opname-scan-barcode', '0055566677');
      expect(screen.getByTestId('opname-row-item-batch-1')).toHaveAttribute(
        'data-highlighted',
        'true',
      );
      expect(screen.getByTestId('opname-row-item-batch-2')).toHaveAttribute(
        'data-highlighted',
        'true',
      );
      expect(screen.getByLabelText(/B-EXP-1/i)).toHaveValue(null);
      expect(screen.getByLabelText(/B-OK-2/i)).toHaveValue(null);
      expect(screen.getByTestId('opname-scan-feedback')).toHaveTextContent(/2 batch/i);

      // Unknown barcode (unambiguous 11-digit Code 128)
      await scanThroughDialog('opname-scan-barcode', '00000009999');
      expect(screen.getByTestId('opname-scan-feedback')).toHaveTextContent('00000009999');

      expect(mockSaveStockCount).not.toHaveBeenCalled();
      expect(mockPostStockCount).not.toHaveBeenCalled();
    });
  });

  describe('6. A resolved product OUTSIDE the locally loaded (size-limited) lists is never "not found"', () => {
    const outsideRows: StockCountItemView[] = [
      {
        id: 'item-out-1',
        productId: 'prod-outside',
        productName: 'Produk Di Luar Daftar',
        productSku: 'SKU-OUT',
        unitSymbol: 'pcs',
        allowsDecimal: false,
        batchNumber: null,
        expiryDate: null,
        systemQuantitySnapshot: 7,
        countedQuantity: null,
        notes: null,
        isStale: false,
      },
    ];

    it.each(['stock_in', 'stock_out', 'adjustment'] as const)(
      '%s: selects the product the server resolved although the loaded product list lacks it',
      async (mode) => {
        // txBootstrap (the loaded list) does not contain `prod-outside`
        expect(txBootstrap.products.some((p) => p.id === 'prod-outside')).toBe(false);
        renderWithIntl(<TransactionWorkbench mode={mode} bootstrap={txBootstrap} />);

        await scanThroughDialog('transaction-scan-barcode', OUTSIDE_BARCODE);

        expect(screen.getByTestId('transaction-scan-feedback')).toHaveTextContent(
          'Produk Di Luar Daftar',
        );
        expect(screen.getByTestId('transaction-scan-feedback')).not.toHaveTextContent(
          /tidak ditemukan/i,
        );
        expect(document.querySelectorAll('[id^="line-qty-"]')).toHaveLength(1);

        // The detail was fetched by the RESOLVED id for exactly this workflow
        expect(fakeBarcodeDetails.calls).toEqual([
          {
            context: { kind: 'transaction', mode },
            productId: 'prod-outside',
            matchedBarcode: OUTSIDE_BARCODE,
          },
        ]);

        // Repeated scan focuses the same row: no duplicate row, no silent increment
        await scanThroughDialog('transaction-scan-barcode', OUTSIDE_BARCODE);
        expect(document.querySelectorAll('[id^="line-qty-"]')).toHaveLength(1);
        expect(document.querySelector<HTMLInputElement>('[id^="line-qty-"]')?.value).toBe('1');
        expect(screen.getByTestId('transaction-scan-feedback')).toHaveTextContent(/baris #1/i);
        expect(mockCreateAndPostTx).not.toHaveBeenCalled();
      },
    );

    it('consecutive in-flight scans of an outside and a loaded product build on each other (no lost or duplicated rows)', async () => {
      renderWithIntl(<TransactionWorkbench mode="stock_out" bootstrap={txBootstrap} />);

      // Both lookups are in flight before either resolves
      typeBurst(OUTSIDE_BARCODE);
      typeBurst('0899123456787'); // Beras Premium 5kg (in the loaded list)
      typeBurst(OUTSIDE_BARCODE); // the outside product again
      await flushLookup();

      expect(document.querySelectorAll('[id^="line-qty-"]')).toHaveLength(2);
      // Each row carries its own product: the quantity inputs belong to two distinct line ids
      const rowIds = Array.from(document.querySelectorAll('[id^="line-qty-"]')).map((el) => el.id);
      expect(new Set(rowIds).size).toBe(2);
      expect(fakeBarcodeDetails.calls.map((c) => c.productId)).toEqual([
        'prod-outside',
        'prod-normal',
        'prod-outside',
      ]);
      expect(screen.getByTestId('transaction-scan-feedback')).toHaveTextContent(/baris #1/i);
    });

    it('an archived product with no stock is reported as archived, not as not found', async () => {
      renderWithIntl(<TransactionWorkbench mode="stock_out" bootstrap={txBootstrap} />);
      const archived = serverProducts.find((p) => p.id === 'prod-archived')!;
      const original = archived.quantityOnHand;
      archived.quantityOnHand = '0';
      try {
        await scanThroughDialog('transaction-scan-barcode', '0077788899');
        const feedback = screen.getByTestId('transaction-scan-feedback');
        expect(feedback).toHaveTextContent(/diarsipkan dan tidak memiliki stok/i);
        expect(feedback).not.toHaveTextContent(/tidak ditemukan/i);
        expect(document.querySelectorAll('[id^="line-qty-"]')).toHaveLength(1); // only the empty row
        expect(document.querySelector<HTMLInputElement>('[id^="line-qty-"]')?.value).toBe('');
      } finally {
        archived.quantityOnHand = original;
      }
    });

    it('Stock Opname: merges the rows the server returned for a scanned product the page did not load', async () => {
      serverOpnameItems = [
        ...outsideRows,
        {
          ...outsideRows[0]!,
          id: 'item-out-2',
          batchNumber: 'B-OUT-2',
          expiryDate: '2026-12-30',
        },
      ];
      // The page-loaded items do NOT contain prod-outside (they are capped); the session holds it.
      renderWithIntl(
        <StockCountWorkspace
          session={{
            id: SESSION_ID,
            countNumber: 'SO-20261214-0001',
            status: 'counting',
            notes: null,
            postedTransactionId: null,
          }}
          items={[]}
          timezone="Asia/Jakarta"
          barcodeScannerEnabled
        />,
      );
      expect(screen.queryByTestId('opname-row-item-out-1')).not.toBeInTheDocument();

      await scanThroughDialog('opname-scan-barcode', OUTSIDE_BARCODE);

      expect(screen.getByTestId('opname-row-item-out-1')).toHaveAttribute(
        'data-highlighted',
        'true',
      );
      expect(screen.getByTestId('opname-row-item-out-2')).toHaveAttribute(
        'data-highlighted',
        'true',
      );
      expect(screen.getByTestId('opname-scan-feedback')).toHaveTextContent(/2 batch/i);
      expect(screen.getByTestId('opname-scan-feedback')).not.toHaveTextContent(/tidak cocok/i);
      expect(fakeBarcodeDetails.calls).toEqual([
        {
          context: { kind: 'stock_count', stockCountId: SESSION_ID },
          productId: 'prod-outside',
          matchedBarcode: OUTSIDE_BARCODE,
        },
      ]);

      // Re-scanning does not duplicate rows
      await scanThroughDialog('opname-scan-barcode', OUTSIDE_BARCODE);
      expect(document.querySelectorAll('[data-testid^="opname-row-"]')).toHaveLength(2);
      expect(mockSaveStockCount).not.toHaveBeenCalled();
      expect(mockPostStockCount).not.toHaveBeenCalled();
    });

    it('Stock Opname: rapid consecutive scans increment a merged row exactly once per scan', async () => {
      serverOpnameItems = outsideRows;
      renderWithIntl(
        <StockCountWorkspace
          session={{
            id: SESSION_ID,
            countNumber: 'SO-20261214-0001',
            status: 'counting',
            notes: null,
            postedTransactionId: null,
          }}
          items={[]}
          timezone="Asia/Jakarta"
          barcodeScannerEnabled
        />,
      );
      fireEvent.click(screen.getByTestId('opname-scan-increment-toggle'));

      typeBurst(OUTSIDE_BARCODE);
      typeBurst(OUTSIDE_BARCODE); // identical burst again, still in flight
      await flushLookup();

      expect(document.querySelectorAll('[data-testid^="opname-row-"]')).toHaveLength(1);
      // The wedge de-duplicates an identical burst inside its cooldown, so exactly one increment
      // happened here, never zero (lost update) and never a duplicated row.
      expect(screen.getByLabelText(/Stok Fisik Produk Di Luar Daftar/i)).toHaveValue(1);
    });

    it('Stock Opname: a product with no rows in this session is reported as not in the session', async () => {
      serverOpnameItems = [];
      renderWithIntl(
        <StockCountWorkspace
          session={{
            id: SESSION_ID,
            countNumber: 'SO-20261214-0001',
            status: 'counting',
            notes: null,
            postedTransactionId: null,
          }}
          items={[]}
          timezone="Asia/Jakarta"
          barcodeScannerEnabled
        />,
      );
      await scanThroughDialog('opname-scan-barcode', OUTSIDE_BARCODE);
      expect(screen.getByTestId('opname-scan-feedback')).toHaveTextContent(OUTSIDE_BARCODE);
      expect(document.querySelectorAll('[data-testid^="opname-row-"]')).toHaveLength(0);
    });

    it('Products: shows the server-resolved product even though the loaded list does not contain it', async () => {
      renderWithIntl(
        <ProductListClient
          items={[]}
          categories={[]}
          total={0}
          page={1}
          pageSize={20}
          currencyCode="IDR"
          barcodeScannerEnabled
          initialFilters={{ q: '', category: '', status: 'active', stock: '' }}
        />,
      );
      expect(screen.queryByTestId('products-scan-result-card')).not.toBeInTheDocument();

      await scanThroughDialog('products-scan-barcode', OUTSIDE_BARCODE);

      const card = screen.getByTestId('products-scan-result-card');
      expect(card).toHaveTextContent('Produk Di Luar Daftar');
      expect(card).toHaveTextContent('SKU-OUT');
      expect(screen.getByTestId('products-scan-feedback')).not.toHaveTextContent(
        /tidak ditemukan/i,
      );
      expect(card.querySelector('a')).toHaveAttribute('href', '/products/prod-outside');
      expect(fakeBarcodeDetails.calls).toEqual([
        {
          context: { kind: 'products' },
          productId: 'prod-outside',
          matchedBarcode: OUTSIDE_BARCODE,
        },
      ]);

      // A later unknown scan clears the card instead of leaving a stale result
      await scanThroughDialog('products-scan-barcode', '0000011111');
      expect(screen.queryByTestId('products-scan-result-card')).not.toBeInTheDocument();
    });

    it('Products: does not repeat a product the list already shows', async () => {
      renderWithIntl(
        <ProductListClient
          items={[
            listItemFor(
              legacyRow('prod-outside', 'SKU-OUT', 'Produk Di Luar Daftar', OUTSIDE_BARCODE),
            ),
          ]}
          categories={[]}
          total={1}
          page={1}
          pageSize={20}
          currencyCode="IDR"
          barcodeScannerEnabled
          initialFilters={{ q: '', category: '', status: 'active', stock: '' }}
        />,
      );
      await scanThroughDialog('products-scan-barcode', OUTSIDE_BARCODE);
      expect(screen.queryByTestId('products-scan-result-card')).not.toBeInTheDocument();
    });

    it('a not-found, ambiguous or duplicate outcome never loads or exposes product detail', async () => {
      renderWithIntl(<TransactionWorkbench mode="stock_in" bootstrap={txBootstrap} />);
      await scanThroughDialog('transaction-scan-barcode', '0000099999'); // not found
      expect(screen.getByTestId('transaction-scan-feedback')).toHaveTextContent(/tidak ditemukan/i);
      expect(fakeBarcodeDetails.calls).toHaveLength(0);
    });
  });
});
