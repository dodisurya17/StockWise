import { getTranslations } from 'next-intl/server';
import { ResetPasswordForm } from '@/components/auth/ResetPasswordForm';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { APP_ROUTES } from '@/lib/constants/navigation';
import { redirect } from '@/lib/i18n/navigation';
import { getAuthenticatedOwner } from '@/lib/security/owner';
import { hasVerifiedRecoverySession } from '@/lib/security/recovery';

export const dynamic = 'force-dynamic';

export default async function ResetPasswordPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const owner = await getAuthenticatedOwner();

  if (!owner) {
    redirect({ href: APP_ROUTES.login, locale });
    return null;
  }

  // Regular authenticated Owner sessions cannot use the recovery reset form to bypass
  // current-password verification; direct them to Settings -> Account instead.
  const isRecoverySession = await hasVerifiedRecoverySession(owner.supabase);
  if (!isRecoverySession) {
    redirect({ href: APP_ROUTES.settings, locale });
    return null;
  }

  const t = await getTranslations({ locale });

  return (
    <Card className="w-full max-w-md">
      <CardHeader className="space-y-1.5">
        <CardTitle className="text-xl">{t('auth.resetPasswordTitle')}</CardTitle>
        <CardDescription>{t('auth.resetPasswordDescription')}</CardDescription>
      </CardHeader>
      <CardContent>
        <ResetPasswordForm />
      </CardContent>
    </Card>
  );
}
