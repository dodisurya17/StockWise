import { CheckCircle2, Globe, ShieldCheck, Warehouse } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { PageHeader } from '@/components/layout/PageHeader';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

export default function DashboardPage() {
  const t = useTranslations();

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('pages.dashboard.title')}
        description={t('pages.dashboard.description')}
        badge={<StatusBadge tone="success" label={t('status.ready')} />}
      />

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>{t('foundation.architectureNoticeTitle')}</CardTitle>
            <StatusBadge tone="info" label={t('foundation.badge')} />
          </div>
          <CardDescription>{t('foundation.architectureNoticeDescription')}</CardDescription>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="border-border bg-background/60 rounded-lg border p-4">
              <dt className="text-muted-foreground flex items-center gap-2 text-xs font-medium">
                <Warehouse className="text-primary h-4 w-4" aria-hidden="true" />
                <span>{t('nav.groups.overview')}</span>
              </dt>
              <dd className="text-foreground mt-2 text-sm font-semibold">
                {t('foundation.defaultLocation')}
              </dd>
            </div>

            <div className="border-border bg-background/60 rounded-lg border p-4">
              <dt className="text-muted-foreground flex items-center gap-2 text-xs font-medium">
                <ShieldCheck className="text-success h-4 w-4" aria-hidden="true" />
                <span>{t('nav.groups.system')}</span>
              </dt>
              <dd className="text-foreground mt-2 text-sm font-semibold">
                {t('foundation.ownerMode')}
              </dd>
            </div>

            <div className="border-border bg-background/60 rounded-lg border p-4">
              <dt className="text-muted-foreground flex items-center gap-2 text-xs font-medium">
                <Globe className="text-info h-4 w-4" aria-hidden="true" />
                <span>{t('locale.label')}</span>
              </dt>
              <dd className="text-foreground mt-2 flex items-center gap-1.5 text-sm font-semibold">
                <CheckCircle2 className="text-success h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{t('foundation.defaultTimezone')}</span>
              </dd>
            </div>
          </dl>
        </CardContent>
      </Card>
    </div>
  );
}
