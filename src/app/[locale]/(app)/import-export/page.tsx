import { Lock } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { ImportExportWorkspace } from '@/components/import-export/ImportExportWorkspace';
import { PageHeader } from '@/components/layout/PageHeader';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Link } from '@/lib/i18n/navigation';
import { requirePageAppContext } from '@/lib/queries/app-context';
import { isFeatureEnabled } from '@/lib/security/features';

export const dynamic = 'force-dynamic';

/**
 * Import & Export (M4 Phase 4). Hiding the navigation entry is never sufficient, so this page
 * independently verifies the signed-in Owner (`requirePageAppContext` redirects anyone else) and the
 * `import_export` feature flag on the server, and renders the workspace only when both hold.
 */
export default async function ImportExportPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const [context, t] = await Promise.all([
    requirePageAppContext(locale),
    getTranslations({ locale }),
  ]);

  if (!isFeatureEnabled(context.enabledFeatures, 'import_export')) {
    return (
      <div className="space-y-6">
        <PageHeader
          title={t('pages.importExport.title')}
          description={t('pages.importExport.description')}
        />
        <Card data-testid="import-export-feature-disabled">
          <CardContent className="space-y-4 p-6">
            <Alert variant="warning" role="status">
              <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div>
                <AlertTitle>{t('importExport.featureDisabledTitle')}</AlertTitle>
                <AlertDescription>{t('importExport.featureDisabledDescription')}</AlertDescription>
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

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('pages.importExport.title')}
        description={t('pages.importExport.description')}
      />
      <ImportExportWorkspace />
    </div>
  );
}
