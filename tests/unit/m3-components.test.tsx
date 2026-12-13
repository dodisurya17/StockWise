import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import idMessages from '../../messages/id.json';
import { StockMovementChart } from '@/components/dashboard/StockMovementChart';
import { FormField } from '@/components/shared/FormField';
import { StatCard } from '@/components/shared/StatCard';
import { Input } from '@/components/ui/input';

describe('M3 shared & dashboard UI components', () => {
  it('renders FormField with label, required mark, and inline error alert', () => {
    render(
      <FormField id="sku" label="SKU" required error="SKU wajib diisi">
        <Input id="sku" aria-invalid />
      </FormField>,
    );

    expect(screen.getByLabelText(/SKU/)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('SKU wajib diisi');
  });

  it('renders StatCard with label, tabular value, and helper', () => {
    render(<StatCard label="Produk Aktif" value="42" helper="40 tersedia" />);
    expect(screen.getByText('Produk Aktif')).toBeInTheDocument();
    expect(screen.getByText('42')).toBeInTheDocument();
    expect(screen.getByText('40 tersedia')).toBeInTheDocument();
  });

  it('renders StockMovementChart empty state and accessible textual summary when data exists', () => {
    const { rerender } = render(
      <NextIntlClientProvider locale="id" messages={idMessages}>
        <StockMovementChart data={[{ date: '2026-12-13', inCount: 0, outCount: 0 }]} />
      </NextIntlClientProvider>,
    );

    expect(
      screen.getByText('Belum ada aktivitas mutasi stok dalam 14 hari terakhir.'),
    ).toBeInTheDocument();

    rerender(
      <NextIntlClientProvider locale="id" messages={idMessages}>
        <StockMovementChart data={[{ date: '2026-12-13', inCount: 4, outCount: 2 }]} />
      </NextIntlClientProvider>,
    );

    expect(
      screen.getByText('Total 14 hari terakhir: 4 mutasi masuk dan 2 mutasi keluar.'),
    ).toBeInTheDocument();
  });
});
