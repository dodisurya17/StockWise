'use client';

import { useTransition } from 'react';
import { Check, Languages } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { updatePreferredLanguageAction } from '@/lib/actions/auth';
import { type AppLocale, SUPPORTED_LOCALES } from '@/lib/constants/app';
import { usePathname, useRouter } from '@/lib/i18n/navigation';

export interface LanguageSwitcherProps {
  persistToProfile?: boolean;
}

export function LanguageSwitcher({ persistToProfile = false }: LanguageSwitcherProps) {
  const t = useTranslations('locale');
  const currentLocale = useLocale() as AppLocale;
  const router = useRouter();
  const pathname = usePathname();
  const [isPending, startTransition] = useTransition();

  function handleSelectLocale(nextLocale: AppLocale) {
    if (nextLocale === currentLocale) {
      return;
    }

    startTransition(async () => {
      if (persistToProfile) {
        await updatePreferredLanguageAction(nextLocale);
      }
      router.replace(pathname, { locale: nextLocale });
    });
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          disabled={isPending}
          aria-label={t('switchAriaLabel')}
          className="h-9 gap-1.5 px-2.5"
        >
          <Languages className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="font-medium">
            {currentLocale === 'id' ? t('shortId') : t('shortEn')}
          </span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {SUPPORTED_LOCALES.map((locale) => {
          const isActive = locale === currentLocale;
          return (
            <DropdownMenuItem
              key={locale}
              onSelect={() => handleSelectLocale(locale)}
              className="justify-between"
            >
              <span>{t(locale)}</span>
              {isActive ? <Check className="text-primary h-4 w-4" aria-hidden="true" /> : null}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
