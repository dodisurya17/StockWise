import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import enMessages from '../../messages/en.json';
import idMessages from '../../messages/id.json';

vi.mock('server-only', () => ({}));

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
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/import-export',
}));

const mockRequirePageAppContext = vi.fn();
vi.mock('@/lib/queries/app-context', () => ({
  requirePageAppContext: (...args: unknown[]) => mockRequirePageAppContext(...args),
}));

vi.mock('next-intl/server', () => ({
  getTranslations: vi.fn().mockResolvedValue((key: string) => key),
}));

import ImportExportPage from '@/app/[locale]/(app)/import-export/page';
import { ImportExportWorkspace } from '@/components/import-export/ImportExportWorkspace';
import { AppSidebar } from '@/components/layout/AppSidebar';
import { MobileNavigation } from '@/components/layout/MobileNavigation';
import { APP_ROUTES, MAIN_NAV_ITEMS, filterNavItemsByFeatures } from '@/lib/constants/navigation';
import type { AuthenticatedAppContext } from '@/lib/queries/app-context';

function renderWithIntl(ui: React.ReactNode, locale: 'id' | 'en' = 'id') {
  return render(
    <NextIntlClientProvider locale={locale} messages={locale === 'id' ? idMessages : enMessages}>
      {ui}
    </NextIntlClientProvider>,
  );
}

const contextWith = (importExport: boolean) =>
  ({
    owner: {
      supabase: {
        from: () => ({
          select: () => ({
            in: () => ({
              order: () => ({
                limit: async () => ({ data: [], error: null }),
              }),
            }),
          }),
        }),
      },
    },
    enabledFeatures: {
      barcode_scanner: false,
      expiry_tracking: false,
      import_export: importExport,
      backup_restore: false,
    },
    settings: { timezone: 'Asia/Jakarta', currencyCode: 'IDR', onboardingCompleted: true },
  }) as unknown as AuthenticatedAppContext;

const pageParams = { params: Promise.resolve({ locale: 'id' }) };

describe('M4 Phase 4A - Import & Export foundation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('navigation and route registration', () => {
    it('registers /import-export and a nav item gated by the import_export feature', () => {
      expect(APP_ROUTES.importExport).toBe('/import-export');
      const item = MAIN_NAV_ITEMS.find((i) => i.id === 'import-export');
      expect(item).toMatchObject({
        href: '/import-export',
        labelKey: 'nav.importExport',
        requiredFeature: 'import_export',
      });
    });

    it('hides the nav item unless import_export is enabled (and by default)', () => {
      const has = (features: Record<string, boolean>) =>
        filterNavItemsByFeatures(MAIN_NAV_ITEMS, features).some((i) => i.id === 'import-export');
      expect(has({ import_export: false })).toBe(false);
      expect(has({})).toBe(false);
      expect(has({ import_export: true })).toBe(true);
      // other optional modules do not unlock it
      expect(has({ expiry_tracking: true, barcode_scanner: true, backup_restore: true })).toBe(
        false,
      );
    });

    it('shows the localized label in desktop and mobile navigation only when enabled', () => {
      const { unmount } = renderWithIntl(
        <AppSidebar
          collapsed={false}
          onToggleCollapse={() => {}}
          enabledFeatures={{ import_export: false }}
        />,
      );
      expect(screen.queryByText('Impor & Ekspor')).not.toBeInTheDocument();
      unmount();

      renderWithIntl(
        <AppSidebar
          collapsed={false}
          onToggleCollapse={() => {}}
          enabledFeatures={{ import_export: true }}
        />,
      );
      expect(screen.getByText('Impor & Ekspor')).toBeInTheDocument();
      expect(screen.getByText('Impor & Ekspor').closest('a')?.getAttribute('href')).toBe(
        '/import-export',
      );

      renderWithIntl(
        <MobileNavigation
          drawerOpen
          onDrawerOpenChange={() => {}}
          enabledFeatures={{ import_export: true }}
        />,
      );
      expect(screen.getAllByText('Impor & Ekspor').length).toBeGreaterThanOrEqual(2);
    });
  });

  describe('page authorization and feature gating (server-side)', () => {
    it('authenticates through requirePageAppContext and shows the disabled card when the feature is off', async () => {
      mockRequirePageAppContext.mockResolvedValueOnce(contextWith(false));
      render(await ImportExportPage(pageParams));

      expect(mockRequirePageAppContext).toHaveBeenCalledWith('id');
      expect(screen.getByTestId('import-export-feature-disabled')).toBeInTheDocument();
      expect(screen.queryByTestId('import-export-workspace')).not.toBeInTheDocument();
      expect(screen.queryByTestId('import-file-input')).not.toBeInTheDocument();
    });

    it('renders the workspace when the feature is enabled', async () => {
      mockRequirePageAppContext.mockResolvedValueOnce(contextWith(true));
      renderWithIntl(await ImportExportPage(pageParams));

      expect(screen.getByTestId('import-export-workspace')).toBeInTheDocument();
      expect(screen.queryByTestId('import-export-feature-disabled')).not.toBeInTheDocument();
    });

    it('does not render anything when authentication redirects (unauthenticated / not onboarded)', async () => {
      mockRequirePageAppContext.mockRejectedValueOnce(new Error('Redirecting to login'));
      await expect(ImportExportPage(pageParams)).rejects.toThrow('Redirecting to login');
    });
  });

  describe('workspace local pre-check', () => {
    // jsdom's File lacks Blob.arrayBuffer(), which every real browser provides.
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

    const fileOf = (name: string, bytes: Uint8Array | string, type = '') => {
      const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
      return new File([data as BlobPart], name, { type });
    };

    async function pick(file: File) {
      const input = screen.getByTestId('import-file-input') as HTMLInputElement;
      fireEvent.change(input, { target: { files: [file] } });
      fireEvent.click(screen.getByTestId('import-check-button'));
    }

    it('offers only Products and Opening Stock, defaulting to Products, and states the limits', () => {
      renderWithIntl(<ImportExportWorkspace />);
      expect(screen.getByTestId('import-type-products')).toBeChecked();
      expect(screen.getByTestId('import-type-opening_stock')).not.toBeChecked();
      expect(screen.getAllByRole('radio')).toHaveLength(2);
      expect(screen.getByTestId('import-limits')).toHaveTextContent('10 MB');
      expect(screen.getByTestId('import-limits')).toHaveTextContent('10,000');
      fireEvent.click(screen.getByTestId('import-type-opening_stock'));
      expect(screen.getByTestId('import-type-opening_stock')).toBeChecked();
    });

    it('states that the check is local and non-authoritative', () => {
      renderWithIntl(<ImportExportWorkspace />);
      expect(screen.getByTestId('import-precheck-notice')).toHaveTextContent(
        'Server tetap memvalidasi ulang',
      );
    });

    it('disables the check button until a file is chosen', () => {
      renderWithIntl(<ImportExportWorkspace />);
      expect(screen.getByTestId('import-check-button')).toBeDisabled();
    });

    it('accepts a valid UTF-8 CSV, regardless of the browser-declared MIME type', async () => {
      renderWithIntl(<ImportExportWorkspace />);
      await pick(fileOf('produk.csv', 'sku,nama\nA1,Kopi\n', 'application/vnd.ms-excel'));
      await waitFor(() => expect(screen.getByTestId('import-precheck-ok')).toBeInTheDocument());
    });

    it.each([
      ['legacy.xls', 'x', 'legacy_xls_extension'],
      ['macro.xlsm', 'x', 'macro_enabled_extension'],
      ['notes.txt', 'x', 'unsupported_extension'],
      ['bad.csv', Uint8Array.from([0x73, 0xe9, 0x0a]), 'csv_invalid_utf8'],
      ['fake.xlsx', 'sku,nama\nA1,Kopi\n', 'xlsx_not_zip'],
    ] as const)('rejects %s (case %#) with a visible explanation', async (name, data, reason) => {
      renderWithIntl(<ImportExportWorkspace />);
      await pick(fileOf(name, data));
      const rejected = await screen.findByTestId('import-precheck-rejected');
      expect(rejected.querySelector('[data-reason]')?.getAttribute('data-reason')).toBe(reason);
      expect(rejected.textContent ?? '').not.toContain('importExport.rejection');
    });

    it('rejects an oversized file from its size alone, without reading it', async () => {
      renderWithIntl(<ImportExportWorkspace />);
      const big = fileOf('big.csv', 'a');
      Object.defineProperty(big, 'size', { value: 10 * 1024 * 1024 + 1 });
      const arrayBuffer = vi.spyOn(big, 'arrayBuffer');
      await pick(big);
      const rejected = await screen.findByTestId('import-precheck-rejected');
      expect(rejected.querySelector('[data-reason]')?.getAttribute('data-reason')).toBe(
        'file_too_large',
      );
      expect(arrayBuffer).not.toHaveBeenCalled();
    });

    it('clears a previous result when another file or import type is selected', async () => {
      renderWithIntl(<ImportExportWorkspace />);
      await pick(fileOf('legacy.xls', 'x'));
      await screen.findByTestId('import-precheck-rejected');
      fireEvent.click(screen.getByTestId('import-type-opening_stock'));
      expect(screen.queryByTestId('import-precheck-rejected')).not.toBeInTheDocument();
    });
  });

  describe('localization parity', () => {
    const flatten = (value: unknown, prefix = ''): string[] =>
      value && typeof value === 'object'
        ? Object.entries(value).flatMap(([k, v]) => flatten(v, prefix ? `${prefix}.${k}` : k))
        : [prefix];

    it('provides identical importExport keys and non-empty strings in Indonesian and English', () => {
      const id = flatten(idMessages.importExport).sort();
      const en = flatten(enMessages.importExport).sort();
      expect(id).toEqual(en);
      expect(id.length).toBeGreaterThan(40);
      for (const catalog of [idMessages, enMessages]) {
        expect(catalog.pages.importExport.title.length).toBeGreaterThan(0);
        expect(catalog.nav.importExport.length).toBeGreaterThan(0);
      }
    });
  });
});

describe('M4 Phase 4A - pinned spreadsheet library compatibility (Node)', () => {
  it('papaparse parses RFC-4180 quoting and keeps strings untouched', async () => {
    const Papa = (await import('papaparse')).default;
    // Auto-detect reports UndetectableDelimiter on 2-column input, so the importer must pin it.
    const parsed = Papa.parse<string[]>('sku,name\r\n"00123","a, ""b"""\r\n', {
      header: false,
      delimiter: ',',
      skipEmptyLines: true, // otherwise a trailing newline yields a phantom empty row
    });
    expect(parsed.errors).toEqual([]);
    expect(parsed.data).toEqual([
      ['sku', 'name'],
      ['00123', 'a, "b"'],
    ]);
  });

  it('write-excel-file output round-trips through read-excel-file, keeping leading zeros as text', async () => {
    const { default: writeExcelFile } = await import('write-excel-file/node');
    const { default: readXlsxFile } = await import('read-excel-file/node');
    const buffer = await writeExcelFile(
      [
        [{ value: 'sku' }, { value: 'name' }],
        [
          { value: '0012345678905', type: String },
          { value: '=1+1', type: String },
        ],
      ],
      { dateFormat: 'yyyy-mm-dd' },
    ).toBuffer();
    const rows = await readXlsxFile(buffer);
    const sheet =
      Array.isArray(rows) && 'data' in (rows[0] as object)
        ? (rows[0] as { data: unknown[][] }).data
        : rows;
    expect(sheet[1]).toEqual(['0012345678905', '=1+1']);
  });
});
