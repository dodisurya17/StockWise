import { Lock } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { ExpiryAlertsWorkspace } from '@/components/expiry/ExpiryAlertsWorkspace';
import { PageHeader } from '@/components/layout/PageHeader';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Link } from '@/lib/i18n/navigation';
import type { ExpiryCategoryFilter } from '@/lib/inventory/calculations';
import { requirePageAppContext } from '@/lib/queries/app-context';
import { loadCanonicalInventoryMetrics } from '@/lib/queries/inventory-metrics';
import { isFeatureEnabled } from '@/lib/security/features';

export const dynamic = 'force-dynamic';

const VALID_CATEGORIES: readonly ExpiryCategoryFilter[] = [
  'all',
  'expired',
  'due_1d',
  'due_7d',
  'due_14d',
  'due_30d',
  'safe',
];

export default async function ExpiryAlertsPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ category?: string }>;
}) {
  const { locale } = await params;
  const sp = await searchParams;
  const [context, t] = await Promise.all([
    requirePageAppContext(locale),
    getTranslations({ locale }),
  ]);

  const expiryTrackingEnabled = isFeatureEnabled(context.enabledFeatures, 'expiry_tracking');

  if (!expiryTrackingEnabled) {
    return (
      <div className="space-y-6">
        <PageHeader title={t('pages.expiry.title')} description={t('pages.expiry.description')} />
        <Card data-testid="expiry-page-feature-disabled">
          <CardContent className="space-y-4 p-6">
            <Alert variant="warning" role="status">
              <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div>
                <AlertTitle>{t('expiry.featureDisabledTitle')}</AlertTitle>
                <AlertDescription>{t('expiry.featureDisabledDescription')}</AlertDescription>
              </div>
            </Alert>
            <div className="flex flex-wrap gap-2">
              <Button asChild size="sm">
                <Link href="/settings?tab=modules">{t('reports.manageFeaturesCta')}</Link>
              </Button>
              <Button variant="outline" size="sm" asChild>
                <Link href="/dashboard">{t('nav.dashboard')}</Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  const initialCategory: ExpiryCategoryFilter =
    sp.category && VALID_CATEGORIES.includes(sp.category as ExpiryCategoryFilter)
      ? (sp.category as ExpiryCategoryFilter)
      : 'all';

  const metrics = await loadCanonicalInventoryMetrics(context);

  return (
    <div className="space-y-6">
      <PageHeader title={t('pages.expiry.title')} description={t('pages.expiry.description')} />
      <ExpiryAlertsWorkspace
        batches={metrics.expiryBatches}
        businessDate={metrics.businessDate}
        timezone={context.settings.timezone}
        currencyCode={context.settings.currencyCode}
        maintenance={context.maintenance}
        initialCategory={initialCategory}
      />
    </div>
  );
}
