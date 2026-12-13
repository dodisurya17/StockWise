import { getTranslations } from 'next-intl/server';
import { LoginForm } from '@/components/auth/LoginForm';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { APP_ROUTES } from '@/lib/constants/navigation';
import { redirect } from '@/lib/i18n/navigation';
import { getAuthenticatedAppContext } from '@/lib/queries/app-context';

export const dynamic = 'force-dynamic';

export default async function LoginPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const { locale } = await params;
  const query = await searchParams;

  const context = await getAuthenticatedAppContext();
  if (context) {
    redirect({
      href: context.settings.onboardingCompleted ? APP_ROUTES.dashboard : APP_ROUTES.setup,
      locale,
    });
  }

  const t = await getTranslations({ locale });

  return (
    <Card className="w-full max-w-md">
      <CardHeader className="space-y-1.5">
        <CardTitle className="text-xl">{t('pages.login.title')}</CardTitle>
        <CardDescription>{t('pages.login.description')}</CardDescription>
      </CardHeader>
      <CardContent>
        <LoginForm callbackError={query.error} />
      </CardContent>
    </Card>
  );
}
