'use client';

import * as React from 'react';
import { Boxes, LogOut, MapPin, Menu, Settings, User } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { LanguageSwitcher } from '@/components/navigation/LanguageSwitcher';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { signOutAction } from '@/lib/actions/auth';
import { Link, useRouter } from '@/lib/i18n/navigation';
import { clearPwaCachesOnLogout } from '@/lib/pwa/client';

export interface AppHeaderProps {
  onOpenMobileMenu: () => void;
  businessName?: string;
  locationName?: string;
  ownerName?: string;
  ownerEmail?: string;
}

export function AppHeader({
  onOpenMobileMenu,
  businessName,
  locationName,
  ownerName,
  ownerEmail,
}: AppHeaderProps) {
  const t = useTranslations();
  const router = useRouter();
  const [signingOut, setSigningOut] = React.useState(false);

  async function handleSignOut() {
    if (signingOut) {
      return;
    }

    setSigningOut(true);
    try {
      const result = await signOutAction();
      if (!result.ok) {
        toast.error(t(result.messageKey));
        return;
      }

      const cleanup = await clearPwaCachesOnLogout();
      if (cleanup.ok) {
        toast.success(t('auth.signedOut'));
      } else {
        toast.warning(t('auth.signedOutCleanupWarning'));
      }

      router.replace('/login');
      router.refresh();
    } catch {
      toast.error(t('errors.internal'));
    } finally {
      setSigningOut(false);
    }
  }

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
          <span className="truncate text-base tracking-tight">{businessName || t('app.name')}</span>
        </Link>

        <div className="hidden min-w-0 items-center gap-3 lg:flex">
          {businessName ? (
            <span className="text-foreground truncate text-sm font-semibold">{businessName}</span>
          ) : null}
          <span className="text-muted-foreground inline-flex items-center gap-1.5 truncate text-xs font-medium">
            <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{locationName || t('foundation.defaultLocation')}</span>
          </span>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <LanguageSwitcher persistToProfile />

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              className="h-9 max-w-[160px] gap-1.5 px-2.5"
              aria-label={t('nav.accountMenu')}
            >
              <User className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="hidden truncate text-xs font-medium sm:inline">
                {ownerName || t('foundation.ownerMode')}
              </span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuLabel className="font-normal">
              <div className="flex flex-col space-y-0.5">
                <p className="text-foreground truncate text-sm font-medium">
                  {ownerName || t('foundation.ownerMode')}
                </p>
                {ownerEmail ? (
                  <p className="text-muted-foreground truncate text-xs">{ownerEmail}</p>
                ) : null}
              </div>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem asChild>
              <Link href="/settings" className="flex items-center gap-2">
                <Settings className="h-4 w-4" aria-hidden="true" />
                <span>{t('nav.settings')}</span>
              </Link>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={signingOut}
              onSelect={(event) => {
                event.preventDefault();
                void handleSignOut();
              }}
              className="text-destructive focus:text-destructive flex items-center gap-2"
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              <span>{t('auth.signOut')}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}
