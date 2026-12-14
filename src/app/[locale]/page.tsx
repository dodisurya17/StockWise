import { hasLocale } from 'next-intl';
import { notFound } from 'next/navigation';
import { APP_ROUTES } from '@/lib/constants/navigation';
import { redirect } from '@/lib/i18n/navigation';
import { routing } from '@/lib/i18n/routing';
import { getAuthenticatedAppContext } from '@/lib/queries/app-context';

export const dynamic = 'force-dynamic';

export default async function LocaleIndexPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;

  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }

  const context = await getAuthenticatedAppContext();
  if (!context) {
    redirect({ href: APP_ROUTES.login, locale });
    return;
  }

  const targetLocale = hasLocale(routing.locales, context.owner.profile.preferredLanguage)
    ? context.owner.profile.preferredLanguage
    : locale;

  if (!context.settings.onboardingCompleted) {
    redirect({ href: APP_ROUTES.setup, locale: targetLocale });
    return;
  }

  redirect({ href: APP_ROUTES.dashboard, locale: targetLocale });
}
