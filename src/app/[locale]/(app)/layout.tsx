import type * as React from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { APP_ROUTES } from '@/lib/constants/navigation';
import { redirect } from '@/lib/i18n/navigation';
import { getAuthenticatedAppContext } from '@/lib/queries/app-context';

export const dynamic = 'force-dynamic';

export default async function AppRouteLayout({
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

  if (!context.settings.onboardingCompleted) {
    redirect({ href: APP_ROUTES.setup, locale });
    return null;
  }

  return <AppShell shell={context.shell}>{children}</AppShell>;
}
