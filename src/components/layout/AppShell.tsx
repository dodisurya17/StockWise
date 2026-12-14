'use client';

import type * as React from 'react';
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import type { ShellContextData } from '@/lib/queries/app-context';
import { AppHeader } from './AppHeader';
import { AppSidebar } from './AppSidebar';
import { MaintenanceBanner } from './MaintenanceBanner';
import { MobileNavigation } from './MobileNavigation';

export interface AppShellProps {
  children: React.ReactNode;
  shell?: ShellContextData;
}

export function AppShell({ children, shell }: AppShellProps) {
  const t = useTranslations('app');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  return (
    <div className="bg-background text-foreground flex min-h-dvh w-full">
      <a
        href="#main-content"
        className="bg-primary text-primary-foreground sr-only fixed top-3 left-3 z-50 rounded-md px-3 py-2 text-sm font-medium focus:not-sr-only"
      >
        {t('skipToContent')}
      </a>

      <AppSidebar
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((prev) => !prev)}
        businessName={shell?.businessName}
        locationName={shell?.locationName}
        ownerName={shell?.ownerName}
        enabledFeatures={shell?.enabledFeatures}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <AppHeader
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
          businessName={shell?.businessName}
          locationName={shell?.locationName}
          ownerName={shell?.ownerName}
          ownerEmail={shell?.ownerEmail}
        />

        <MaintenanceBanner maintenance={shell?.maintenance} timezone={shell?.timezone} />

        <main
          id="main-content"
          tabIndex={-1}
          className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 pb-24 sm:px-6 lg:pb-8"
        >
          {children}
        </main>
      </div>

      <MobileNavigation
        drawerOpen={mobileMenuOpen}
        onDrawerOpenChange={setMobileMenuOpen}
        enabledFeatures={shell?.enabledFeatures}
      />
    </div>
  );
}
