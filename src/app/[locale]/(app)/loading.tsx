import { useTranslations } from 'next-intl';
import { LoadingState } from '@/components/shared/LoadingState';

export default function AppLoading() {
  const t = useTranslations('states');
  return <LoadingState label={t('loading')} rows={4} />;
}
