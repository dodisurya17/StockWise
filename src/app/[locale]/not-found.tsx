import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { APP_ROUTES } from '@/lib/constants/navigation';
import { Link } from '@/lib/i18n/navigation';

export default function LocaleNotFoundPage() {
  const t = useTranslations('states');

  return (
    <main className="bg-background flex min-h-dvh flex-col items-center justify-center px-6 text-center">
      <p className="text-primary text-sm font-semibold">404</p>
      <h1 className="text-foreground mt-2 text-2xl font-semibold tracking-tight">
        {t('notFoundTitle')}
      </h1>
      <p className="text-muted-foreground mt-2 max-w-md text-sm leading-relaxed">
        {t('notFoundDescription')}
      </p>
      <Button asChild className="mt-6">
        <Link href={APP_ROUTES.dashboard}>{t('backToDashboard')}</Link>
      </Button>
    </main>
  );
}
