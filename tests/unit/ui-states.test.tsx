import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { EmptyState } from '@/components/shared/EmptyState';
import { ErrorState } from '@/components/shared/ErrorState';
import { LoadingState } from '@/components/shared/LoadingState';
import { StatusBadge } from '@/components/shared/StatusBadge';

describe('Shared accessible UI state components', () => {
  it('renders StatusBadge with explicit text and decorative icon', () => {
    const { container } = render(<StatusBadge tone="warning" label="Stok Menipis" />);

    expect(screen.getByText('Stok Menipis')).toBeInTheDocument();
    const svg = container.querySelector('svg');
    expect(svg).toHaveAttribute('aria-hidden', 'true');
  });

  it('renders EmptyState with semantic heading and description', () => {
    render(
      <EmptyState
        title="Belum ada produk"
        description="Tambahkan produk pertama untuk mulai mengelola inventaris."
      />,
    );

    expect(screen.getByRole('heading', { name: 'Belum ada produk' })).toBeInTheDocument();
    expect(
      screen.getByText('Tambahkan produk pertama untuk mulai mengelola inventaris.'),
    ).toBeInTheDocument();
  });

  it('renders LoadingState with accessible status role', () => {
    render(<LoadingState label="Memuat data..." rows={2} />);

    expect(screen.getByRole('status', { name: 'Memuat data...' })).toBeInTheDocument();
  });

  it('renders ErrorState with alert role and working retry action', () => {
    const onRetry = vi.fn();

    render(
      <ErrorState
        title="Terjadi kesalahan"
        description="Permintaan gagal diproses."
        retryLabel="Coba Lagi"
        onRetry={onRetry}
      />,
    );

    expect(screen.getByRole('alert')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Coba Lagi' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
