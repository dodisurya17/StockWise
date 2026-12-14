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
  usePathname: () => '/settings',
}));

const mockToastSuccess = vi.fn();
const mockToastError = vi.fn();
vi.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

const mockSetFeatureEnabled = vi.fn();
vi.mock('@/lib/actions/settings', () => ({
  setFeatureEnabledAction: (...args: unknown[]) => mockSetFeatureEnabled(...args),
  updateBusinessProfileAction: vi.fn(),
  updatePreferencesAction: vi.fn(),
  updateInventorySettingsAction: vi.fn(),
  createUnitAction: vi.fn(),
  updateUnitAction: vi.fn(),
  updateOwnerProfileAction: vi.fn(),
  changeOwnerPasswordAction: vi.fn(),
}));

import { AppSidebar } from '@/components/layout/AppSidebar';
import { MaintenanceBanner } from '@/components/layout/MaintenanceBanner';
import { MobileNavigation } from '@/components/layout/MobileNavigation';
import { ReportsWorkspace } from '@/components/reports/ReportsWorkspace';
import { FeatureManagementTab } from '@/components/settings/FeatureManagementTab';
import { mapServerError } from '@/lib/actions/error-mapper';
import {
  IDLE_SYSTEM_OPERATION_STATUS,
  UNAVAILABLE_SYSTEM_OPERATION_STATUS,
  V1_FEATURE_KEYS,
  parseSystemOperationStatus,
} from '@/lib/constants/features';
import { loadAppContextForOwner } from '@/lib/queries/app-context';
import type { AuthenticatedOwnerContext } from '@/lib/security/owner';
import {
  APP_ROUTES,
  MAIN_NAV_ITEMS,
  type NavItemConfig,
  filterNavItemsByFeatures,
} from '@/lib/constants/navigation';
import {
  FeatureDisabledError,
  assertFeatureEnabled,
  isFeatureEnabled,
} from '@/lib/security/features';

function renderWithIntl(ui: React.ReactNode) {
  return render(
    <NextIntlClientProvider locale="id" messages={idMessages}>
      {ui}
    </NextIntlClientProvider>,
  );
}

describe('M4 Phase 0 — Feature Management, Maintenance Banner, Navigation Gating & Guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('FeatureManagementTab', () => {
    const baseFeatures = {
      barcode_scanner: false,
      expiry_tracking: true,
      import_export: false,
      backup_restore: false,
    };

    it('renders Core Inventory as Always On, PWA as Coming Soon Phase 1, and 4 interactive V1 switches', () => {
      renderWithIntl(
        <FeatureManagementTab
          initialEnabledFeatures={baseFeatures}
          maintenance={IDLE_SYSTEM_OPERATION_STATUS}
        />,
      );

      expect(screen.getByText('Core Inventory')).toBeInTheDocument();
      expect(screen.getByText('Selalu Aktif')).toBeInTheDocument();
      expect(screen.getByText('Progressive Web App (PWA)')).toBeInTheDocument();
      expect(screen.getByText('Segera Hadir — Tahap 1')).toBeInTheDocument();

      for (const key of V1_FEATURE_KEYS) {
        expect(screen.getByTestId(`feature-flag-row-${key}`)).toBeInTheDocument();
      }

      const switches = screen.getAllByRole('switch');
      expect(switches).toHaveLength(4);
      expect(screen.getByText('Purchase Order (PO)')).toBeInTheDocument();
    });

    it('toggles a V1 feature flag via authoritative action and refreshes on success', async () => {
      mockSetFeatureEnabled.mockResolvedValueOnce({
        ok: true,
        data: { featureKey: 'barcode_scanner', enabled: true },
        messageKey: 'settings.featureEnabledToast',
      });

      renderWithIntl(
        <FeatureManagementTab
          initialEnabledFeatures={baseFeatures}
          maintenance={IDLE_SYSTEM_OPERATION_STATUS}
        />,
      );

      const barcodeSwitch = screen.getByRole('switch', {
        name: /Pemindai Barcode/i,
      });
      expect(barcodeSwitch).toHaveAttribute('aria-checked', 'false');

      fireEvent.click(barcodeSwitch);

      await waitFor(() => {
        expect(mockSetFeatureEnabled).toHaveBeenCalledWith({
          featureKey: 'barcode_scanner',
          enabled: true,
        });
      });

      await waitFor(() => {
        expect(barcodeSwitch).toHaveAttribute('aria-checked', 'true');
      });
      expect(mockToastSuccess).toHaveBeenCalledTimes(1);
      expect(mockRefresh).toHaveBeenCalledTimes(1);
    });

    it('preserves state and renders inline alert when disable dependency blocks toggle', async () => {
      mockSetFeatureEnabled.mockResolvedValueOnce({
        ok: false,
        code: 'FEATURE_DEPENDENCY_BLOCKED',
        messageKey: 'errors.expiryTrackingDependency',
      });

      renderWithIntl(
        <FeatureManagementTab
          initialEnabledFeatures={baseFeatures}
          maintenance={IDLE_SYSTEM_OPERATION_STATUS}
        />,
      );

      const expirySwitch = screen.getByRole('switch', {
        name: /Pelacakan Kedaluwarsa/i,
      });
      expect(expirySwitch).toHaveAttribute('aria-checked', 'true');

      fireEvent.click(expirySwitch);

      await waitFor(() => {
        expect(screen.getByTestId('feature-toggle-error')).toBeInTheDocument();
      });

      expect(screen.getByText('Fitur Belum Dapat Dinonaktifkan')).toBeInTheDocument();
      expect(expirySwitch).toHaveAttribute('aria-checked', 'true');
      expect(expirySwitch).not.toBeDisabled();
      expect(mockToastError).toHaveBeenCalledTimes(1);
      expect(mockRefresh).toHaveBeenCalledTimes(1);
    });

    it('restores interactive state in finally block and refreshes server state when network error throws', async () => {
      mockSetFeatureEnabled.mockRejectedValueOnce(new Error('Network failure'));

      renderWithIntl(
        <FeatureManagementTab
          initialEnabledFeatures={baseFeatures}
          maintenance={IDLE_SYSTEM_OPERATION_STATUS}
        />,
      );

      const importSwitch = screen.getByRole('switch', {
        name: /Impor & Ekspor/i,
      });
      fireEvent.click(importSwitch);

      await waitFor(() => {
        expect(screen.getByTestId('feature-toggle-error')).toBeInTheDocument();
      });

      expect(importSwitch).not.toBeDisabled();
      expect(importSwitch).toHaveAttribute('aria-checked', 'false');
      expect(mockRefresh).toHaveBeenCalledTimes(1);
    });

    it('refreshes and syncs cross-tab maintenance and feature flags after a failed toggle', async () => {
      mockSetFeatureEnabled.mockResolvedValueOnce({
        ok: false,
        code: 'MAINTENANCE_ACTIVE',
        messageKey: 'errors.maintenanceActive',
      });

      const { rerender } = renderWithIntl(
        <FeatureManagementTab
          initialEnabledFeatures={baseFeatures}
          maintenance={IDLE_SYSTEM_OPERATION_STATUS}
        />,
      );

      const barcodeSwitch = screen.getByRole('switch', { name: /Pemindai Barcode/i });
      fireEvent.click(barcodeSwitch);

      await waitFor(() => {
        expect(screen.getByTestId('feature-toggle-error')).toBeInTheDocument();
      });
      expect(barcodeSwitch).toHaveAttribute('aria-checked', 'false');
      expect(mockRefresh).toHaveBeenCalledTimes(1);

      // Simulate refreshed server props arriving after another tab activated maintenance & toggled backup_restore
      rerender(
        <NextIntlClientProvider locale="id" messages={idMessages}>
          <FeatureManagementTab
            initialEnabledFeatures={{ ...baseFeatures, backup_restore: true }}
            maintenance={{
              state: 'active',
              operationType: 'restore',
              startedAt: '2026-12-14T02:00:00Z',
              leaseExpiresAt: '2026-12-14T02:05:00Z',
              heartbeatAt: '2026-12-14T02:01:00Z',
            }}
          />
        </NextIntlClientProvider>,
      );

      expect(screen.getByTestId('feature-maintenance-locked')).toBeInTheDocument();
      expect(screen.getByRole('switch', { name: /Cadangan & Pemulihan/i })).toHaveAttribute(
        'aria-checked',
        'true',
      );
      for (const sw of screen.getAllByRole('switch')) {
        expect(sw).toBeDisabled();
      }
    });

    it('disables all toggles during unavailable maintenance status and restores interactivity once verified idle', () => {
      const { rerender } = renderWithIntl(
        <FeatureManagementTab
          initialEnabledFeatures={baseFeatures}
          maintenance={UNAVAILABLE_SYSTEM_OPERATION_STATUS}
        />,
      );

      const alert = screen.getByTestId('feature-maintenance-unavailable');
      expect(alert).toHaveTextContent('Perubahan Fitur Dijeda Hingga Status Terverifikasi');
      for (const sw of screen.getAllByRole('switch')) {
        expect(sw).toBeDisabled();
      }

      // Clicking disabled switch must not trigger action
      fireEvent.click(screen.getByRole('switch', { name: /Pemindai Barcode/i }));
      expect(mockSetFeatureEnabled).not.toHaveBeenCalled();

      // Subsequent successful status read restores normal UI state
      rerender(
        <NextIntlClientProvider locale="id" messages={idMessages}>
          <FeatureManagementTab
            initialEnabledFeatures={baseFeatures}
            maintenance={IDLE_SYSTEM_OPERATION_STATUS}
          />
        </NextIntlClientProvider>,
      );

      expect(screen.queryByTestId('feature-maintenance-unavailable')).not.toBeInTheDocument();
      for (const sw of screen.getAllByRole('switch')) {
        expect(sw).not.toBeDisabled();
      }
    });

    it('disables all toggles when authoritative maintenance mode is active', () => {
      renderWithIntl(
        <FeatureManagementTab
          initialEnabledFeatures={baseFeatures}
          maintenance={{
            state: 'active',
            operationType: 'backup',
            startedAt: '2026-12-14T01:00:00Z',
            leaseExpiresAt: '2026-12-14T01:05:00Z',
            heartbeatAt: '2026-12-14T01:01:00Z',
          }}
        />,
      );

      expect(screen.getByText('Perubahan Fitur Dikunci Sementara')).toBeInTheDocument();
      for (const sw of screen.getAllByRole('switch')) {
        expect(sw).toBeDisabled();
      }
    });
  });

  describe('MaintenanceBanner, parseSystemOperationStatus & loadAppContextForOwner', () => {
    it('returns unavailable for null, malformed, or unknown payloads and idle only on explicit valid idle', () => {
      expect(parseSystemOperationStatus(null)).toEqual(UNAVAILABLE_SYSTEM_OPERATION_STATUS);
      expect(parseSystemOperationStatus(undefined)).toEqual(UNAVAILABLE_SYSTEM_OPERATION_STATUS);
      expect(parseSystemOperationStatus('idle')).toEqual(UNAVAILABLE_SYSTEM_OPERATION_STATUS);
      expect(parseSystemOperationStatus([])).toEqual(UNAVAILABLE_SYSTEM_OPERATION_STATUS);
      expect(parseSystemOperationStatus({})).toEqual(UNAVAILABLE_SYSTEM_OPERATION_STATUS);
      expect(parseSystemOperationStatus({ state: 'unknown_state' })).toEqual(
        UNAVAILABLE_SYSTEM_OPERATION_STATUS,
      );
      expect(parseSystemOperationStatus({ state: 'idle', started_at: 12345 })).toEqual(
        UNAVAILABLE_SYSTEM_OPERATION_STATUS,
      );
      expect(
        parseSystemOperationStatus({ state: 'active', operation_type: 'unexpected_op' }),
      ).toEqual(UNAVAILABLE_SYSTEM_OPERATION_STATUS);

      // Explicit valid idle strips any unexpected internal metadata
      const explicitIdle = parseSystemOperationStatus({
        state: 'idle',
        operation_type: null,
        started_at: null,
        lease_expires_at: null,
        heartbeat_at: null,
        fencing_token: 99,
        operation_id: 'secret-op-id',
      });
      expect(explicitIdle).toEqual(IDLE_SYSTEM_OPERATION_STATUS);
      expect('fencing_token' in explicitIdle).toBe(false);
      expect('operation_id' in explicitIdle).toBe(false);

      expect(
        parseSystemOperationStatus({
          state: 'active',
          operation_type: 'backup',
          started_at: '2026-12-14T01:00:00Z',
          lease_expires_at: '2026-12-14T01:05:00Z',
          heartbeat_at: '2026-12-14T01:01:00Z',
        }),
      ).toEqual({
        state: 'active',
        operationType: 'backup',
        startedAt: '2026-12-14T01:00:00Z',
        leaseExpiresAt: '2026-12-14T01:05:00Z',
        heartbeatAt: '2026-12-14T01:01:00Z',
      });

      expect(
        parseSystemOperationStatus({
          state: 'recovery_required',
          operation_type: 'restore',
          started_at: '2026-12-14T01:00:00Z',
          lease_expires_at: null,
          heartbeat_at: null,
        }),
      ).toEqual({
        state: 'recovery_required',
        operationType: 'restore',
        startedAt: '2026-12-14T01:00:00Z',
        leaseExpiresAt: null,
        heartbeatAt: null,
      });
    });

    it('maps RPC errors and thrown RPC rejections to unavailable in loadAppContextForOwner without crashing core context', async () => {
      function createOwnerContext(rpcImpl: () => Promise<unknown>): AuthenticatedOwnerContext {
        const mockSupabase = {
          from: vi.fn((table: string) => {
            if (table === 'business_settings') {
              return {
                select: vi.fn(() => ({
                  eq: vi.fn(() => ({
                    single: vi.fn().mockResolvedValue({
                      data: {
                        business_name: 'Toko Uji',
                        business_type: 'retail',
                        address: null,
                        phone: null,
                        email: null,
                        logo_path: null,
                        currency_code: 'IDR',
                        timezone: 'Asia/Jakarta',
                        expiry_warning_days: [30, 14, 7, 1],
                        default_unit_id: '00000000-0000-4000-8000-000000000101',
                        onboarding_step: 5,
                        onboarding_completed: true,
                        onboarding_completed_at: '2026-12-14T00:00:00Z',
                      },
                      error: null,
                    }),
                  })),
                })),
              };
            }
            if (table === 'locations') {
              return {
                select: vi.fn(() => ({
                  eq: vi.fn(() => ({
                    eq: vi.fn(() => ({
                      single: vi.fn().mockResolvedValue({
                        data: {
                          id: '00000000-0000-4000-8000-000000000201',
                          name: 'Gudang Utama',
                          code: 'MAIN',
                          address: null,
                        },
                        error: null,
                      }),
                    })),
                  })),
                })),
              };
            }
            return {
              select: vi.fn().mockResolvedValue({
                data: [{ feature_key: 'expiry_tracking', enabled: true }],
                error: null,
              }),
            };
          }),
          rpc: vi.fn(rpcImpl),
        };

        return {
          user: { id: 'owner-1', email: 'owner@test.local' } as AuthenticatedOwnerContext['user'],
          profile: {
            userId: 'owner-1',
            fullName: 'Owner Test',
            role: 'owner',
            preferredLanguage: 'id',
          },
          supabase: mockSupabase as unknown as AuthenticatedOwnerContext['supabase'],
        };
      }

      // RPC error response must never silently become idle
      const errorCtx = await loadAppContextForOwner(
        createOwnerContext(async () => ({
          data: null,
          error: { code: '57014', message: 'statement timeout on private.system_operations' },
        })),
      );
      expect(errorCtx.maintenance).toEqual(UNAVAILABLE_SYSTEM_OPERATION_STATUS);
      expect(errorCtx.shell.maintenance).toEqual(UNAVAILABLE_SYSTEM_OPERATION_STATUS);
      expect(errorCtx.settings.businessName).toBe('Toko Uji');

      // Thrown transport rejection must also safely degrade to unavailable
      const rejectedCtx = await loadAppContextForOwner(
        createOwnerContext(async () => {
          throw new Error('ECONNRESET');
        }),
      );
      expect(rejectedCtx.maintenance).toEqual(UNAVAILABLE_SYSTEM_OPERATION_STATUS);

      // Explicit valid idle from RPC restores idle
      const idleCtx = await loadAppContextForOwner(
        createOwnerContext(async () => ({
          data: {
            state: 'idle',
            operation_type: null,
            started_at: null,
            lease_expires_at: null,
            heartbeat_at: null,
          },
          error: null,
        })),
      );
      expect(idleCtx.maintenance).toEqual(IDLE_SYSTEM_OPERATION_STATUS);
    });

    it('renders nothing when maintenance state is idle', () => {
      renderWithIntl(<MaintenanceBanner maintenance={IDLE_SYSTEM_OPERATION_STATUS} />);
      expect(screen.queryByTestId('maintenance-banner')).not.toBeInTheDocument();
    });

    it('renders active maintenance warning banner with status role', () => {
      renderWithIntl(
        <MaintenanceBanner
          maintenance={{
            state: 'active',
            operationType: 'backup',
            startedAt: '2026-12-14T01:00:00Z',
            leaseExpiresAt: null,
            heartbeatAt: null,
          }}
          timezone="Asia/Jakarta"
        />,
      );

      expect(screen.getByTestId('maintenance-banner')).toHaveAttribute(
        'data-maintenance-state',
        'active',
      );
      expect(screen.getByRole('status')).toHaveTextContent(
        'Mode Pemeliharaan Aktif (Cadangan Data)',
      );
    });

    it('renders destructive alert banner when recovery_required is active', () => {
      renderWithIntl(
        <MaintenanceBanner
          maintenance={{
            state: 'recovery_required',
            operationType: 'restore',
            startedAt: '2026-12-14T01:00:00Z',
            leaseExpiresAt: null,
            heartbeatAt: null,
          }}
          timezone="Asia/Jakarta"
        />,
      );

      expect(screen.getByTestId('maintenance-banner')).toHaveAttribute(
        'data-maintenance-state',
        'recovery_required',
      );
      expect(screen.getByRole('alert')).toHaveTextContent('Pemulihan Mode Pemeliharaan Diperlukan');
    });

    it('renders accessible unavailable warning banner without falsely claiming active or idle maintenance', () => {
      renderWithIntl(<MaintenanceBanner maintenance={UNAVAILABLE_SYSTEM_OPERATION_STATUS} />);

      const banner = screen.getByTestId('maintenance-banner');
      expect(banner).toHaveAttribute('data-maintenance-state', 'unavailable');
      const statusRegion = screen.getByRole('status');
      expect(statusRegion).toHaveAttribute('aria-live', 'polite');
      expect(statusRegion).toHaveTextContent('Status Pemeliharaan Belum Dapat Diverifikasi');
      expect(statusRegion).not.toHaveTextContent('Mode Pemeliharaan Aktif');
    });
  });

  describe('Feature-gated navigation (Desktop & Mobile) and server-side guard', () => {
    const gatedNavItems: NavItemConfig[] = [
      ...MAIN_NAV_ITEMS,
      {
        id: 'gated-expiry-sample',
        href: APP_ROUTES.reports,
        labelKey: 'reports.tabs.expiry',
        icon: 'bar-chart-3',
        group: 'operations',
        requiredFeature: 'expiry_tracking',
      },
    ];

    it('filters nav items deterministically by enabledFeatures', () => {
      const disabledResult = filterNavItemsByFeatures(gatedNavItems, { expiry_tracking: false });
      expect(disabledResult.some((i) => i.id === 'gated-expiry-sample')).toBe(false);

      const enabledResult = filterNavItemsByFeatures(gatedNavItems, { expiry_tracking: true });
      expect(enabledResult.some((i) => i.id === 'gated-expiry-sample')).toBe(true);
    });

    it('hides and shows feature-gated items in desktop AppSidebar', () => {
      const { rerender } = renderWithIntl(
        <AppSidebar
          collapsed={false}
          onToggleCollapse={() => {}}
          navItems={gatedNavItems}
          enabledFeatures={{ expiry_tracking: false }}
        />,
      );
      expect(screen.queryByText('Kedaluwarsa')).not.toBeInTheDocument();

      rerender(
        <NextIntlClientProvider locale="id" messages={idMessages}>
          <AppSidebar
            collapsed={false}
            onToggleCollapse={() => {}}
            navItems={gatedNavItems}
            enabledFeatures={{ expiry_tracking: true }}
          />
        </NextIntlClientProvider>,
      );
      expect(screen.getByText('Kedaluwarsa')).toBeInTheDocument();
    });

    it('hides and shows feature-gated items in MobileNavigation drawer', () => {
      const { rerender } = renderWithIntl(
        <MobileNavigation
          drawerOpen
          onDrawerOpenChange={() => {}}
          navItems={gatedNavItems}
          enabledFeatures={{ expiry_tracking: false }}
        />,
      );
      expect(screen.queryByText('Kedaluwarsa')).not.toBeInTheDocument();

      rerender(
        <NextIntlClientProvider locale="id" messages={idMessages}>
          <MobileNavigation
            drawerOpen
            onDrawerOpenChange={() => {}}
            navItems={gatedNavItems}
            enabledFeatures={{ expiry_tracking: true }}
          />
        </NextIntlClientProvider>,
      );
      expect(screen.getByText('Kedaluwarsa')).toBeInTheDocument();
    });

    it('enforces feature authorization server-side via assertFeatureEnabled', () => {
      expect(isFeatureEnabled({ expiry_tracking: false }, 'expiry_tracking')).toBe(false);
      expect(() => assertFeatureEnabled({ expiry_tracking: false }, 'expiry_tracking')).toThrow(
        FeatureDisabledError,
      );
      expect(() =>
        assertFeatureEnabled({ expiry_tracking: true }, 'expiry_tracking'),
      ).not.toThrow();
    });
  });

  describe('M3 Polish #2 & #3 — Expiry report guard & error-mapper differentiation', () => {
    it('blocks direct expiry report view when expiry_tracking is disabled', () => {
      renderWithIntl(
        <ReportsWorkspace
          activeReport="expiry"
          from=""
          to=""
          includeArchived={false}
          expiryTrackingEnabled={false}
          expiryReportBlocked
          currencyCode="IDR"
          timezone="Asia/Jakarta"
          products={[]}
          expiryBatches={[]}
          movements={[]}
          opnames={[]}
        />,
      );

      expect(screen.getByTestId('expiry-report-feature-disabled')).toBeInTheDocument();
      expect(screen.getByText('Laporan Kedaluwarsa Tidak Aktif')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Buka Manajemen Fitur' })).toHaveAttribute(
        'href',
        '/settings?tab=modules',
      );
    });

    it('differentiates expiry_tracking disabled vs disable-dependency and maps M4 errors cleanly', () => {
      expect(
        mapServerError({
          code: '23514',
          message:
            'Feature expiry_tracking must be enabled before transacting expiry-tracked product abc.',
        }),
      ).toMatchObject({
        ok: false,
        code: 'FEATURE_DISABLED',
        messageKey: 'errors.expiryTrackingDisabled',
      });

      expect(
        mapServerError({
          code: '23514',
          message:
            'Cannot disable expiry_tracking while expiry-tracked products have positive stock or open stock counts.',
        }),
      ).toMatchObject({
        ok: false,
        code: 'FEATURE_DEPENDENCY_BLOCKED',
        messageKey: 'errors.expiryTrackingDependency',
      });

      expect(
        mapServerError({
          code: '23514',
          message: 'Cannot disable import_export while active import jobs are in progress.',
        }),
      ).toMatchObject({
        ok: false,
        code: 'FEATURE_DEPENDENCY_BLOCKED',
        messageKey: 'errors.importExportDependency',
      });

      expect(
        mapServerError({
          code: '23514',
          message: 'Cannot disable backup_restore while active restore sessions exist.',
        }),
      ).toMatchObject({
        ok: false,
        code: 'FEATURE_DEPENDENCY_BLOCKED',
        messageKey: 'errors.backupRestoreDependency',
      });

      expect(
        mapServerError({
          code: '55P03',
          message:
            'Business writes are blocked while system maintenance state is recovery_required.',
        }),
      ).toMatchObject({
        ok: false,
        code: 'MAINTENANCE_ACTIVE',
        messageKey: 'errors.maintenanceRecoveryRequired',
      });

      expect(mapServerError(new FeatureDisabledError('import_export'))).toMatchObject({
        ok: false,
        code: 'FEATURE_DISABLED',
        messageKey: 'errors.importExportDisabled',
      });
    });
  });
});
