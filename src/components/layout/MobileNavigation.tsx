'use client';

import { useState } from 'react';
import { ArrowLeftRight, LayoutDashboard, Menu, Package } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { NavIcon } from '@/components/navigation/NavIcon';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import {
  APP_ROUTES,
  MAIN_NAV_ITEMS,
  type NavItemConfig,
  TRANSACTION_QUICK_ROUTES,
  filterNavItemsByFeatures,
} from '@/lib/constants/navigation';
import type { V1FeatureKey } from '@/lib/constants/features';
import { Link, usePathname } from '@/lib/i18n/navigation';
import { cn } from '@/lib/utils/cn';

export interface MobileNavigationProps {
  drawerOpen: boolean;
  onDrawerOpenChange: (open: boolean) => void;
  enabledFeatures?: Partial<Record<V1FeatureKey, boolean>>;
  navItems?: readonly NavItemConfig[];
}

export function MobileNavigation({
  drawerOpen,
  onDrawerOpenChange,
  enabledFeatures,
  navItems = MAIN_NAV_ITEMS,
}: MobileNavigationProps) {
  const t = useTranslations();
  const pathname = usePathname();
  const [transactionsOpen, setTransactionsOpen] = useState(false);

  const visibleNavItems = filterNavItemsByFeatures(navItems, enabledFeatures);
  const visibleQuickRoutes = filterNavItemsByFeatures(TRANSACTION_QUICK_ROUTES, enabledFeatures);

  const isDashboard = pathname === APP_ROUTES.dashboard;
  const isProducts =
    pathname === APP_ROUTES.products || pathname.startsWith(`${APP_ROUTES.products}/`);
  const isTransactions = visibleQuickRoutes.some(
    (item) => pathname === item.href || pathname.startsWith(`${item.href}/`),
  );

  return (
    <>
      {/* Primary mobile bottom bar (Master Spec G2: Dashboard, Products, Transactions, More) */}
      <nav
        aria-label={t('nav.sidebar.navigationAriaLabel')}
        className="bg-card border-border fixed inset-x-0 bottom-0 z-30 grid h-16 grid-cols-4 border-t lg:hidden"
      >
        <Link
          href={APP_ROUTES.dashboard}
          aria-current={isDashboard ? 'page' : undefined}
          className={cn(
            'flex flex-col items-center justify-center gap-1 px-1 text-[11px] font-medium transition-colors',
            isDashboard ? 'text-primary' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          <LayoutDashboard className="h-5 w-5" aria-hidden="true" />
          <span className="truncate">{t('nav.mobile.dashboard')}</span>
        </Link>

        <Link
          href={APP_ROUTES.products}
          aria-current={isProducts ? 'page' : undefined}
          className={cn(
            'flex flex-col items-center justify-center gap-1 px-1 text-[11px] font-medium transition-colors',
            isProducts ? 'text-primary' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          <Package className="h-5 w-5" aria-hidden="true" />
          <span className="truncate">{t('nav.mobile.products')}</span>
        </Link>

        <button
          type="button"
          onClick={() => setTransactionsOpen(true)}
          className={cn(
            'flex flex-col items-center justify-center gap-1 px-1 text-[11px] font-medium transition-colors',
            isTransactions ? 'text-primary' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          <ArrowLeftRight className="h-5 w-5" aria-hidden="true" />
          <span className="truncate">{t('nav.mobile.transactions')}</span>
        </button>

        <button
          type="button"
          onClick={() => onDrawerOpenChange(true)}
          className="text-muted-foreground hover:text-foreground flex flex-col items-center justify-center gap-1 px-1 text-[11px] font-medium transition-colors"
        >
          <Menu className="h-5 w-5" aria-hidden="true" />
          <span className="truncate">{t('nav.mobile.more')}</span>
        </button>
      </nav>

      {/* One-handed Stock In / Out / Adjustment / Opname quick sheet */}
      <Sheet open={transactionsOpen} onOpenChange={setTransactionsOpen}>
        <SheetContent side="bottom" closeLabel={t('nav.mobile.closeMenu')}>
          <SheetHeader>
            <SheetTitle>{t('nav.mobile.transactionsTitle')}</SheetTitle>
            <SheetDescription>{t('nav.mobile.transactionsDescription')}</SheetDescription>
          </SheetHeader>
          <ul className="grid grid-cols-1 gap-2 pb-2 sm:grid-cols-2">
            {visibleQuickRoutes.map((item) => {
              const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
              return (
                <li key={item.id}>
                  <Link
                    href={item.href}
                    onClick={() => setTransactionsOpen(false)}
                    aria-current={active ? 'page' : undefined}
                    className={cn(
                      'border-border flex min-h-12 items-center gap-3 rounded-lg border px-4 py-3 text-sm font-medium transition-colors',
                      active
                        ? 'bg-accent text-accent-foreground border-primary/30'
                        : 'bg-card text-foreground hover:bg-secondary',
                    )}
                  >
                    <NavIcon name={item.icon} />
                    <span>{t(item.labelKey)}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </SheetContent>
      </Sheet>

      {/* Full navigation drawer for mobile/tablet */}
      <Sheet open={drawerOpen} onOpenChange={onDrawerOpenChange}>
        <SheetContent side="left" closeLabel={t('nav.mobile.closeMenu')}>
          <SheetHeader>
            <SheetTitle>{t('app.name')}</SheetTitle>
            <SheetDescription>{t('nav.mobile.moreDescription')}</SheetDescription>
          </SheetHeader>
          <nav aria-label={t('nav.mobile.moreTitle')} className="flex-1 overflow-y-auto pr-1">
            <ul className="space-y-1">
              {visibleNavItems.map((item) => {
                const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
                return (
                  <li key={item.id}>
                    <Link
                      href={item.href}
                      onClick={() => onDrawerOpenChange(false)}
                      aria-current={active ? 'page' : undefined}
                      className={cn(
                        'flex min-h-11 items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors',
                        active
                          ? 'bg-accent text-accent-foreground'
                          : 'text-muted-foreground hover:bg-secondary hover:text-foreground',
                      )}
                    >
                      <NavIcon name={item.icon} />
                      <span>{t(item.labelKey)}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
        </SheetContent>
      </Sheet>
    </>
  );
}
