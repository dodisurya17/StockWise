import { hasLocale } from 'next-intl';
import { notFound } from 'next/navigation';
import { APP_ROUTES } from '@/lib/constants/navigation';
import { redirect } from '@/lib/i18n/navigation';
import { routing } from '@/lib/i18n/routing';

export default async function LocaleIndexPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;

  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }

  redirect({ href: APP_ROUTES.dashboard, locale });
}
