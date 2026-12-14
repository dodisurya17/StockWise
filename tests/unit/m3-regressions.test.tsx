import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import idMessages from '../../messages/id.json';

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
  usePathname: () => '/dashboard',
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

const mockCreateAndPost = vi.fn();
const mockReverseTx = vi.fn();
vi.mock('@/lib/actions/inventory-transactions', () => ({
  createAndPostInventoryTransactionAction: (...args: unknown[]) => mockCreateAndPost(...args),
  reverseInventoryTransactionAction: (...args: unknown[]) => mockReverseTx(...args),
}));

const mockCreateProduct = vi.fn();
const mockUpdateProduct = vi.fn();
vi.mock('@/lib/actions/products', () => ({
  createProductAction: (...args: unknown[]) => mockCreateProduct(...args),
  updateProductAction: (...args: unknown[]) => mockUpdateProduct(...args),
  setProductActiveAction: vi.fn(),
  addProductBarcodeAction: vi.fn(),
  setPrimaryBarcodeAction: vi.fn(),
  deleteProductBarcodeAction: vi.fn(),
  addProductConversionAction: vi.fn(),
  deleteProductConversionAction: vi.fn(),
}));

const mockCreateStockCount = vi.fn();
const mockSaveStockCountItems = vi.fn();
const mockRefreshStale = vi.fn();
const mockCancelStockCount = vi.fn();
const mockPostStockCount = vi.fn();
vi.mock('@/lib/actions/stock-counts', () => ({
  createStockCountSessionAction: (...args: unknown[]) => mockCreateStockCount(...args),
  saveStockCountItemsAction: (...args: unknown[]) => mockSaveStockCountItems(...args),
  refreshStaleStockCountItemsAction: (...args: unknown[]) => mockRefreshStale(...args),
  cancelStockCountSessionAction: (...args: unknown[]) => mockCancelStockCount(...args),
  postStockCountSessionAction: (...args: unknown[]) => mockPostStockCount(...args),
}));

vi.mock('@/lib/actions/suppliers', () => ({
  createSupplierAction: vi.fn(),
  updateSupplierAction: vi.fn(),
  deleteSupplierAction: vi.fn(),
}));

// The barcode scanner resolves scans through a server action; this suite does not scan.
vi.mock('@/lib/actions/barcode-lookup', () => ({
  lookupBarcodeAction: vi.fn(),
}));

import { StockHistoryClient } from '@/components/history/StockHistoryClient';
import { TransactionDetailClient } from '@/components/history/TransactionDetailClient';
import { ProductDetailClient } from '@/components/products/ProductDetailClient';
import { ProductForm } from '@/components/products/ProductForm';
import { ProductCombobox } from '@/components/shared/ProductCombobox';
import { CreateStockCountForm } from '@/components/stock-opname/CreateStockCountForm';
import { StockCountWorkspace } from '@/components/stock-opname/StockCountWorkspace';
import { SupplierManager } from '@/components/suppliers/SupplierManager';

function renderWithIntl(ui: React.ReactNode) {
  return render(
    <NextIntlClientProvider locale="id" messages={idMessages}>
      {ui}
    </NextIntlClientProvider>,
  );
}

describe('Milestone 3 audit regression tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
  });

  it('ProductCombobox supports keyboard navigation, accessible search label, description, and localized close label', () => {
    const onChange = vi.fn();
    render(
      <ProductCombobox
        id="prod-picker"
        options={[
          {
            id: 'p1',
            sku: 'SKU-1',
            name: 'Air Mineral',
            barcodes: ['08991'],
            baseUnitSymbol: 'pcs',
            quantityOnHand: '10',
            tracksExpiry: false,
            isActive: true,
          },
          {
            id: 'p2',
            sku: 'SKU-2',
            name: 'Teh Botol',
            barcodes: ['08992'],
            baseUnitSymbol: 'pcs',
            quantityOnHand: '5',
            tracksExpiry: false,
            isActive: true,
          },
        ]}
        value=""
        onChange={onChange}
        placeholder="Pilih produk"
        searchPlaceholder="Cari nama, SKU, atau barcode"
        emptyMessage="Tidak ditemukan"
        stockLabel="Stok"
        closeLabel="Tutup"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Pilih produk' }));

    const searchInput = screen.getByRole('combobox', { name: 'Cari nama, SKU, atau barcode' });
    expect(searchInput).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Tutup' })).toBeInTheDocument();

    fireEvent.keyDown(searchInput, { key: 'ArrowDown' });
    fireEvent.keyDown(searchInput, { key: 'Enter' });

    expect(onChange).toHaveBeenCalledWith('p2');
  });

  it('ProductDetailClient exposes accessible names for icon-only buttons and preserves Opening Stock idempotency key on retry', async () => {
    mockCreateAndPost
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce({ ok: false, code: 'INTERNAL_ERROR', messageKey: 'errors.internal' })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          transaction_id: 'tx-1',
          transaction_number: 'OPN-001',
          transaction_type: 'opening_stock',
          posted_at: '2026-12-13T00:00:00Z',
          idempotent_replay: false,
        },
      });

    renderWithIntl(
      <ProductDetailClient
        product={{
          id: '00000000-0000-4000-8000-000000000001',
          sku: 'SKU-1',
          name: 'Air Mineral',
          categoryName: 'Minuman',
          baseUnitId: 'u-pcs',
          baseUnitName: 'Piece',
          baseUnitSymbol: 'pcs',
          baseUnitDimension: 'count',
          baseUnitAllowsDecimal: false,
          description: null,
          purchasePrice: 2000,
          sellingPrice: 3000,
          minStockLevel: 5,
          tracksExpiry: false,
          isActive: true,
          imageUrl: null,
          quantityOnHand: 0,
          averageUnitCost: 0,
          totalValue: 0,
          stockStatus: 'out_of_stock',
          hasOpeningStock: false,
        }}
        barcodes={[
          { id: 'b1', barcode: '0899111', isPrimary: true },
          { id: 'b2', barcode: '0899222', isPrimary: false },
        ]}
        conversions={[
          {
            id: 'c1',
            fromUnitId: 'u-box',
            fromUnitName: 'Box',
            fromUnitSymbol: 'box',
            conversionFactor: 12,
          },
        ]}
        compatibleUnits={[]}
        batches={[]}
        recentMovements={[]}
        currencyCode="IDR"
        timezone="Asia/Jakarta"
      />,
    );

    // Accessible names on icon-only buttons
    expect(screen.getByRole('button', { name: /Jadikan Utama.*0899222/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Hapus 0899111/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Hapus Box/ })).toBeInTheDocument();

    // Open Opening Stock dialog and trigger 3 submissions (network reject -> error -> success)
    fireEvent.click(screen.getByRole('button', { name: 'Catat Stok Awal' }));
    fireEvent.change(screen.getByLabelText(/Jumlah/), { target: { value: '10' } });

    const submitBtn = screen.getByRole('button', { name: 'Posting Stok Awal' });
    fireEvent.click(submitBtn);
    await waitFor(() => expect(submitBtn).not.toBeDisabled());

    fireEvent.click(submitBtn);
    await waitFor(() => expect(submitBtn).not.toBeDisabled());

    fireEvent.click(submitBtn);
    await waitFor(() => expect(mockCreateAndPost).toHaveBeenCalledTimes(3));

    const key1 = (mockCreateAndPost.mock.calls[0]?.[0] as { idempotency_key: string })
      .idempotency_key;
    const key2 = (mockCreateAndPost.mock.calls[1]?.[0] as { idempotency_key: string })
      .idempotency_key;
    const key3 = (mockCreateAndPost.mock.calls[2]?.[0] as { idempotency_key: string })
      .idempotency_key;

    expect(key1).toBeTruthy();
    expect(key2).toBe(key1);
    expect(key3).toBe(key1);
  });

  it('TransactionDetailClient preserves Reversal idempotency key across failure retries and unlocks pending state', async () => {
    mockReverseTx
      .mockRejectedValueOnce(new Error('Timeout'))
      .mockResolvedValueOnce({ ok: false, code: 'INTERNAL_ERROR', messageKey: 'errors.internal' })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          transaction_id: 'rev-1',
          transaction_number: 'REV-001',
          transaction_type: 'reversal',
          posted_at: '2026-12-13T00:00:00Z',
          idempotent_replay: false,
        },
      });

    renderWithIntl(
      <TransactionDetailClient
        data={{
          id: 'tx-orig',
          transactionNumber: 'ADJ-001',
          transactionType: 'adjustment',
          supplierName: null,
          referenceNumber: null,
          reasonCode: 'correction',
          notes: 'test',
          postedAt: '2026-12-13T00:00:00Z',
          reversalOf: null,
          reversedBy: null,
          items: [],
          movements: [],
          currencyCode: 'IDR',
          timezone: 'Asia/Jakarta',
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Reverse Transaksi (Penuh)' }));
    fireEvent.change(screen.getByLabelText(/Alasan Reversal/), {
      target: { value: 'Salah input' },
    });

    const dialog = screen.getByRole('dialog');
    const confirmBtn = dialog.querySelector('button:last-child') as HTMLButtonElement;

    fireEvent.click(confirmBtn);
    await waitFor(() => expect(confirmBtn).not.toBeDisabled());

    fireEvent.click(confirmBtn);
    await waitFor(() => expect(confirmBtn).not.toBeDisabled());

    fireEvent.click(confirmBtn);
    await waitFor(() => expect(mockReverseTx).toHaveBeenCalledTimes(3));

    const k1 = (mockReverseTx.mock.calls[0]?.[0] as { idempotency_key: string }).idempotency_key;
    const k2 = (mockReverseTx.mock.calls[1]?.[0] as { idempotency_key: string }).idempotency_key;
    const k3 = (mockReverseTx.mock.calls[2]?.[0] as { idempotency_key: string }).idempotency_key;

    expect(k2).toBe(k1);
    expect(k3).toBe(k1);
  });

  it('StockCountWorkspace blocks decimal quantities on integer-only units, avoids mid-post router.refresh(), and preserves idempotency key on retry', async () => {
    mockSaveStockCountItems.mockResolvedValue({ ok: true, data: undefined });
    mockPostStockCount
      .mockResolvedValueOnce({ ok: false, code: 'INTERNAL_ERROR', messageKey: 'errors.internal' })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          stock_count_id: 'sc-1',
          count_number: 'SO-001',
          status: 'posted',
          posted_transaction_id: null,
          variance_item_count: 0,
        },
      });

    renderWithIntl(
      <StockCountWorkspace
        session={{
          id: 'sc-1',
          countNumber: 'SO-001',
          status: 'counting',
          notes: null,
          postedTransactionId: null,
        }}
        items={[
          {
            id: 'sci-1',
            productId: 'p1',
            productName: 'Botol Air',
            productSku: 'SKU-1',
            unitSymbol: 'pcs',
            allowsDecimal: false,
            batchNumber: null,
            expiryDate: null,
            systemQuantitySnapshot: 10,
            countedQuantity: null,
            notes: null,
            isStale: false,
          },
        ]}
        timezone="Asia/Jakarta"
      />,
    );

    const qtyInput = screen.getByLabelText(/Stok Fisik Botol Air/);
    fireEvent.change(qtyInput, { target: { value: '9.5' } });

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Satuan ini tidak mengizinkan angka desimal. Masukkan bilangan bulat.',
    );
    expect(qtyInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Simpan Penghitungan' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Posting Hasil Opname' })).toBeDisabled();

    // Correct to whole number
    fireEvent.change(qtyInput, { target: { value: '10' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // First post attempt fails -> must NOT call router.refresh() during save, must retain idempotency key
    fireEvent.click(screen.getByRole('button', { name: 'Posting Hasil Opname' }));
    const confirmFirst = screen
      .getByRole('dialog')
      .querySelector('button:last-child') as HTMLButtonElement;
    fireEvent.click(confirmFirst);

    await waitFor(() => expect(mockPostStockCount).toHaveBeenCalledTimes(1));
    expect(mockRefresh).not.toHaveBeenCalled();

    // Second post attempt succeeds with the exact same idempotency_key
    fireEvent.click(screen.getByRole('button', { name: 'Posting Hasil Opname' }));
    const confirmSecond = screen
      .getByRole('dialog')
      .querySelector('button:last-child') as HTMLButtonElement;
    fireEvent.click(confirmSecond);

    await waitFor(() => expect(mockPostStockCount).toHaveBeenCalledTimes(2));
    const keyA = (mockPostStockCount.mock.calls[0]?.[0] as { idempotency_key: string })
      .idempotency_key;
    const keyB = (mockPostStockCount.mock.calls[1]?.[0] as { idempotency_key: string })
      .idempotency_key;
    expect(keyB).toBe(keyA);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('CreateStockCountForm disables submission when category scope has no categories', () => {
    renderWithIntl(<CreateStockCountForm categories={[]} products={[]} />);

    fireEvent.change(screen.getByLabelText(/Cakupan Produk/), { target: { value: 'category' } });
    expect(screen.getByRole('button', { name: 'Buat Sesi Opname' })).toBeDisabled();
    expect(mockCreateStockCount).not.toHaveBeenCalled();
  });

  it('ProductForm renders inline primaryBarcode field error returned under primaryBarcode key', async () => {
    mockCreateProduct.mockResolvedValueOnce({
      ok: false,
      code: 'VALIDATION_ERROR',
      messageKey: 'errors.validationFailed',
      fieldErrors: { primaryBarcode: ['errors.duplicateBarcode'] },
    });

    renderWithIntl(
      <ProductForm
        mode="create"
        expiryFeatureEnabled={false}
        categories={[]}
        units={[{ id: 'u1', name: 'Piece', symbol: 'pcs' }]}
        defaultValues={{
          sku: 'SKU-1',
          name: 'Produk A',
          categoryId: '',
          baseUnitId: 'u1',
          description: '',
          purchasePrice: '1000',
          sellingPrice: '2000',
          minStockLevel: '1',
          tracksExpiry: false,
          primaryBarcode: '08991234',
          imageUrl: null,
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));

    await waitFor(() => {
      expect(screen.getByText('Barcode sudah terdaftar pada produk lain.')).toBeInTheDocument();
    });
    expect(screen.getByLabelText(/Barcode Utama/)).toHaveAttribute('aria-invalid', 'true');
  });

  it('SupplierManager provides Delete action in mobile cards and StockHistoryClient renders mobile links & Reversed badge', () => {
    const { unmount } = renderWithIntl(
      <SupplierManager
        suppliers={[
          {
            id: 'sup-1',
            name: 'PT Sumber Jaya',
            contactPerson: 'Budi',
            phone: '08123',
            email: null,
            address: null,
            notes: null,
            isActive: true,
          },
        ]}
      />,
    );

    // Desktop + mobile both render a delete trigger for the supplier
    const deleteButtons = screen.getAllByRole('button', { name: /Hapus/ });
    expect(deleteButtons.length).toBeGreaterThanOrEqual(2);
    unmount();

    const { rerender } = renderWithIntl(
      <StockHistoryClient
        activeTab="transactions"
        initialFilters={{ type: '', from: '', to: '', q: '' }}
        page={1}
        pageSize={25}
        transactionsTotal={1}
        movementsTotal={1}
        transactions={[
          {
            id: 'tx-1',
            transactionNumber: 'ADJ-001',
            transactionType: 'adjustment',
            referenceNumber: null,
            reasonCode: 'correction',
            supplierName: null,
            postedAt: '2026-12-13T00:00:00Z',
            itemCount: 1,
            isReversed: true,
            reversalOfId: null,
          },
        ]}
        movements={[
          {
            id: 'mv-1',
            transactionId: 'tx-1',
            transactionNumber: 'ADJ-001',
            transactionType: 'adjustment',
            productId: 'p-1',
            productName: 'Air Mineral',
            productSku: 'SKU-1',
            batchNumber: null,
            quantityDelta: 2,
            unitSymbol: 'pcs',
            unitCostSnapshot: 2000,
            valueDelta: 4000,
            createdAt: '2026-12-13T00:00:00Z',
          },
        ]}
        currencyCode="IDR"
        timezone="Asia/Jakarta"
      />,
    );

    // Reversed status appears in both desktop and mobile cards
    expect(screen.getAllByText('Dibatalkan (Reversal)').length).toBeGreaterThanOrEqual(2);

    // Render movements tab and confirm mobile cards contain product & transaction detail links
    rerender(
      <NextIntlClientProvider locale="id" messages={idMessages}>
        <StockHistoryClient
          activeTab="movements"
          initialFilters={{ type: '', from: '', to: '', q: '' }}
          page={1}
          pageSize={25}
          transactionsTotal={1}
          movementsTotal={1}
          transactions={[]}
          movements={[
            {
              id: 'mv-1',
              transactionId: 'tx-1',
              transactionNumber: 'ADJ-001',
              transactionType: 'adjustment',
              productId: 'p-1',
              productName: 'Air Mineral',
              productSku: 'SKU-1',
              batchNumber: null,
              quantityDelta: 2,
              unitSymbol: 'pcs',
              unitCostSnapshot: 2000,
              valueDelta: 4000,
              createdAt: '2026-12-13T00:00:00Z',
            },
          ]}
          currencyCode="IDR"
          timezone="Asia/Jakarta"
        />
      </NextIntlClientProvider>,
    );
    const txLinks = screen.getAllByRole('link', { name: 'ADJ-001' });
    const prodLinks = screen.getAllByRole('link', { name: 'Air Mineral' });
    expect(txLinks.length).toBeGreaterThanOrEqual(2);
    expect(prodLinks.length).toBeGreaterThanOrEqual(2);
  });
});
