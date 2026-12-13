'use client';

import { useTranslations } from 'next-intl';
import { ErrorState } from '@/components/shared/ErrorState';

export default function AppError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const t = useTranslations('states');

  return (
    <ErrorState
      title={t('errorTitle')}
      description={t('errorDescription')}
      retryLabel={t('retry')}
      onRetry={reset}
    />
  );
}
