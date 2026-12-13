import { useTranslations } from 'next-intl';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

export default function SetupPage() {
  const t = useTranslations();

  return (
    <Card className="w-full">
      <CardHeader className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="text-lg">{t('pages.setup.title')}</CardTitle>
          <StatusBadge tone="neutral" label={t('status.pending')} />
        </div>
        <CardDescription>{t('pages.setup.description')}</CardDescription>
      </CardHeader>
    </Card>
  );
}
