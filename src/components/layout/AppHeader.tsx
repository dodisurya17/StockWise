'use client';

import { Boxes, Menu } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { LanguageSwitcher } from '@/components/navigation/LanguageSwitcher';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Button } from '@/components/ui/button';
import { Link } from '@/lib/i18n/navigation';

export interface AppHeaderProps {
  onOpenMobileMenu: () => void;
}

export function AppHeader({ onOpenMobileMenu }: AppHeaderProps) {
  const t = useTranslations();

  return (
    <header className="bg-card border-border sticky top-0 z-30 flex h-16 shrink-0 items-center justify-between gap-3 border-b px-4 sm:px-6">
      <div className="flex min-w-0 items-center gap-2.5">
        <Button
          variant="ghost"
          size="icon"
          onClick={onOpenMobileMenu}
          aria-label={t('nav.mobile.openMenu')}
          className="h-10 w-10 shrink-0 lg:hidden"
        >
          <Menu className="h-5 w-5" aria-hidden="true" />
        </Button>

        <Link
          href="/dashboard"
          className="text-foreground flex min-w-0 items-center gap-2 font-semibold lg:hidden"
        >
          <span className="bg-primary text-primary-foreground flex h-8 w-8 shrink-0 items-center justify-center rounded-md">
            <Boxes className="h-4 w-4" aria-hidden="true" />
          </span>
          <span className="truncate text-base tracking-tight">{t('app.name')}</span>
        </Link>

        <div className="hidden min-w-0 items-center gap-2.5 lg:flex">
          <span className="text-muted-foreground truncate text-sm font-medium">
            {t('foundation.defaultLocation')}
          </span>
          <StatusBadge tone="info" label={t('foundation.badge')} />
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <LanguageSwitcher />
      </div>
    </header>
  );
}
