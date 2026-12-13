import { Layers } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { PageHeader } from '@/components/layout/PageHeader';
import { EmptyState } from '@/components/shared/EmptyState';
import { StatusBadge } from '@/components/shared/StatusBadge';

export type FoundationPageKey =
  | 'products'
  | 'categories'
  | 'suppliers'
  | 'stockIn'
  | 'stockOut'
  | 'adjustments'
  | 'stockOpname'
  | 'stockHistory'
  | 'reports'
  | 'settings';

export interface FoundationModuleViewProps {
  pageKey: FoundationPageKey;
}

/**
 * Honest Milestone 0 route shell for V1 modules scheduled in Milestones 1–4.
 * Contains no fake data, no placeholder buttons, and no mock mutations.
 */
export function FoundationModuleView({ pageKey }: FoundationModuleViewProps) {
  const t = useTranslations();

  return (
    <div className="space-y-6">
      <PageHeader
        title={t(`pages.${pageKey}.title`)}
        description={t(`pages.${pageKey}.description`)}
        badge={<StatusBadge tone="neutral" label={t('status.pending')} />}
      />

      <EmptyState
        icon={<Layers className="h-6 w-6" aria-hidden="true" />}
        title={t('foundation.pendingModuleTitle')}
        description={t('foundation.pendingModuleDescription')}
      />
    </div>
  );
}
