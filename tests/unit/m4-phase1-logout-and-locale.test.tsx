import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import idMessages from '../../messages/id.json';

vi.mock('server-only', () => ({}));

const mockReplace = vi.fn();
const mockRefresh = vi.fn();
const mockRedirect = vi.fn();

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
    replace: mockReplace,
    refresh: mockRefresh,
  }),
  usePathname: () => '/dashboard',
  redirect: (...args: unknown[]) => mockRedirect(...args),
}));

const mockToastSuccess = vi.fn();
const mockToastError = vi.fn();
const mockToastWarning = vi.fn();
vi.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
    warning: (...args: unknown[]) => mockToastWarning(...args),
  },
}));

const mockSignOutAction = vi.fn();
vi.mock('@/lib/actions/auth', () => ({
  signOutAction: (...args: unknown[]) => mockSignOutAction(...args),
  updatePreferredLanguageAction: vi.fn().mockResolvedValue({ ok: true, data: { locale: 'id' } }),
}));

const mockClearPwaCachesOnLogout = vi.fn();
vi.mock('@/lib/pwa/client', () => ({
  clearPwaCachesOnLogout: (...args: unknown[]) => mockClearPwaCachesOnLogout(...args),
}));

const mockGetAuthenticatedAppContext = vi.fn();
vi.mock('@/lib/queries/app-context', () => ({
  getAuthenticatedAppContext: (...args: unknown[]) => mockGetAuthenticatedAppContext(...args),
}));

vi.mock('@/components/navigation/LanguageSwitcher', () => ({
  LanguageSwitcher: () => <div data-testid="language-switcher" />,
}));

vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuLabel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuItem: ({
    children,
    disabled,
    onSelect,
  }: {
    children: React.ReactNode;
    disabled?: boolean;
    onSelect?: (event: { preventDefault: () => void }) => void;
  }) => (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onSelect?.({ preventDefault: () => {} })}
    >
      {children}
    </button>
  ),
}));

import LocaleIndexPage from '@/app/[locale]/page';
import { AppHeader } from '@/components/layout/AppHeader';

function renderHeader() {
  return render(
    <NextIntlClientProvider locale="id" messages={idMessages}>
      <AppHeader
        onOpenMobileMenu={() => {}}
        businessName="Toko Uji"
        locationName="Gudang Utama"
        ownerName="Owner Uji"
        ownerEmail="owner@stockwise.local"
      />
    </NextIntlClientProvider>,
  );
}

describe('M4 Phase 1 — AppHeader Logout Reliability & Locale PWA Entry Routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('AppHeader logout & cache cleanup handling', () => {
    it('shows success toast and redirects when sign-out and cache cleanup both succeed', async () => {
      mockSignOutAction.mockResolvedValueOnce({ ok: true, data: undefined });
      mockClearPwaCachesOnLogout.mockResolvedValueOnce({
        ok: true,
        swCleared: true,
        browserCachesCleared: true,
        swUnavailable: false,
        timedOut: false,
      });

      renderHeader();
      fireEvent.click(screen.getByRole('button', { name: /Keluar/i }));

      await waitFor(() => {
        expect(mockReplace).toHaveBeenCalledWith('/login');
      });

      expect(mockToastSuccess).toHaveBeenCalledWith(idMessages.auth.signedOut);
      expect(mockToastWarning).not.toHaveBeenCalled();
      expect(mockRefresh).toHaveBeenCalledTimes(1);
    });

    it('completes logout with warning toast (never falsely claims full cleanup) when cache cleanup partially fails or times out', async () => {
      mockSignOutAction.mockResolvedValueOnce({ ok: true, data: undefined });
      mockClearPwaCachesOnLogout.mockResolvedValueOnce({
        ok: false,
        swCleared: false,
        browserCachesCleared: true,
        swUnavailable: false,
        timedOut: true,
      });

      renderHeader();
      fireEvent.click(screen.getByRole('button', { name: /Keluar/i }));

      await waitFor(() => {
        expect(mockReplace).toHaveBeenCalledWith('/login');
      });

      expect(mockToastWarning).toHaveBeenCalledWith(idMessages.auth.signedOutCleanupWarning);
      expect(mockToastSuccess).not.toHaveBeenCalled();
      expect(mockRefresh).toHaveBeenCalledTimes(1);
    });

    it('recovers signingOut state in finally on logout exception and allows clean retry', async () => {
      mockSignOutAction
        .mockRejectedValueOnce(new Error('Network interrupted'))
        .mockResolvedValueOnce({ ok: true, data: undefined });
      mockClearPwaCachesOnLogout.mockResolvedValueOnce({
        ok: true,
        swCleared: true,
        browserCachesCleared: true,
        swUnavailable: false,
        timedOut: false,
      });

      renderHeader();
      const signOutBtn = screen.getByRole('button', { name: /Keluar/i });

      // First attempt throws network error
      fireEvent.click(signOutBtn);
      await waitFor(() => {
        expect(mockToastError).toHaveBeenCalledWith(idMessages.errors.internal);
      });
      expect(signOutBtn).not.toBeDisabled();
      expect(mockReplace).not.toHaveBeenCalled();
      expect(mockClearPwaCachesOnLogout).not.toHaveBeenCalled();

      // Retry succeeds cleanly
      fireEvent.click(signOutBtn);
      await waitFor(() => {
        expect(mockReplace).toHaveBeenCalledWith('/login');
      });
      expect(mockToastSuccess).toHaveBeenCalledWith(idMessages.auth.signedOut);
    });
  });

  describe('LocaleIndexPage PWA start_url routing', () => {
    it('redirects unauthenticated launch to locale login without bypassing auth', async () => {
      mockGetAuthenticatedAppContext.mockResolvedValueOnce(null);

      await LocaleIndexPage({ params: Promise.resolve({ locale: 'id' }) });

      expect(mockRedirect).toHaveBeenCalledWith({ href: '/login', locale: 'id' });
    });

    it('preserves Indonesian Owner preferred locale on installed PWA launch', async () => {
      mockGetAuthenticatedAppContext.mockResolvedValueOnce({
        owner: { profile: { preferredLanguage: 'id' } },
        settings: { onboardingCompleted: true },
      });

      await LocaleIndexPage({ params: Promise.resolve({ locale: 'id' }) });

      expect(mockRedirect).toHaveBeenCalledWith({ href: '/dashboard', locale: 'id' });
    });

    it('preserves English Owner preferred locale on installed PWA launch (including onboarding redirect)', async () => {
      mockGetAuthenticatedAppContext.mockResolvedValueOnce({
        owner: { profile: { preferredLanguage: 'en' } },
        settings: { onboardingCompleted: true },
      });

      await LocaleIndexPage({ params: Promise.resolve({ locale: 'id' }) });
      expect(mockRedirect).toHaveBeenCalledWith({ href: '/dashboard', locale: 'en' });

      mockRedirect.mockClear();
      mockGetAuthenticatedAppContext.mockResolvedValueOnce({
        owner: { profile: { preferredLanguage: 'en' } },
        settings: { onboardingCompleted: false },
      });

      await LocaleIndexPage({ params: Promise.resolve({ locale: 'id' }) });
      expect(mockRedirect).toHaveBeenCalledWith({ href: '/setup', locale: 'en' });
    });
  });
});
