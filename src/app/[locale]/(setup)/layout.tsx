import type * as React from 'react';
import { Boxes } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { LanguageSwitcher } from '@/components/navigation/LanguageSwitcher';

export default function SetupLayout({ children }: { children: React.ReactNode }) {
  const t = useTranslations('app');

  return (
    <div className="bg-background flex min-h-dvh flex-col">
      <header className="border-border bg-card flex h-16 items-center justify-between border-b px-4 sm:px-6">
        <div className="flex items-center gap-2.5 font-semibold">
          <span className="bg-primary text-primary-foreground flex h-8 w-8 items-center justify-center rounded-md">
            <Boxes className="h-4 w-4" aria-hidden="true" />
          </span>
          <span className="text-foreground text-base tracking-tight">{t('name')}</span>
        </div>
        <LanguageSwitcher />
      </header>
      <main className="mx-auto flex w-full max-w-3xl flex-1 items-center justify-center px-4 py-10">
        {children}
      </main>
    </div>
  );
}
