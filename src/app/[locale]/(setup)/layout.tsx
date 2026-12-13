import type * as React from 'react';
import { Boxes } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { LanguageSwitcher } from '@/components/navigation/LanguageSwitcher';
import { APP_ROUTES } from '@/lib/constants/navigation';
import { redirect } from '@/lib/i18n/navigation';
import { getAuthenticatedAppContext } from '@/lib/queries/app-context';

export const dynamic = 'force-dynamic';

export default async function SetupLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const context = await getAuthenticatedAppContext();

  if (!context) {
    redirect({ href: APP_ROUTES.login, locale });
    return null;
  }

  if (context.settings.onboardingCompleted) {
    redirect({ href: APP_ROUTES.dashboard, locale });
    return null;
  }

  const t = await getTranslations({ locale, namespace: 'app' });

  return (
    <div className="bg-background flex min-h-dvh flex-col">
      <header className="border-border bg-card flex h-16 items-center justify-between border-b px-4 sm:px-6">
        <div className="flex items-center gap-2.5 font-semibold">
          <span className="bg-primary text-primary-foreground flex h-8 w-8 items-center justify-center rounded-md">
            <Boxes className="h-4 w-4" aria-hidden="true" />
          </span>
          <span className="text-foreground text-base tracking-tight">{t('name')}</span>
        </div>
        <LanguageSwitcher persistToProfile />
      </header>
      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center px-4 py-8 sm:py-10">
        {children}
      </main>
    </div>
  );
}
