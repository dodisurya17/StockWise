'use client';

import { AlertTriangle, ShieldAlert } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import type { AppLocale } from '@/lib/constants/app';
import type { SystemOperationStatus } from '@/lib/constants/features';
import { formatDateTime } from '@/lib/i18n/format';

export interface MaintenanceBannerProps {
  maintenance?: SystemOperationStatus;
  timezone?: string;
}

export function MaintenanceBanner({ maintenance, timezone }: MaintenanceBannerProps) {
  const t = useTranslations('maintenance');
  const locale = useLocale() as AppLocale;

  if (!maintenance || maintenance.state === 'idle') {
    return null;
  }

  const isRecovery = maintenance.state === 'recovery_required';
  const isUnavailable = maintenance.state === 'unavailable';
  const operationLabel = maintenance.operationType
    ? t(`operationTypes.${maintenance.operationType}`)
    : t('operationTypes.maintenance');
  const startedLabel =
    !isUnavailable && maintenance.startedAt
      ? formatDateTime(maintenance.startedAt, { locale, timeZone: timezone })
      : null;

  return (
    <div
      className="mx-auto w-full max-w-7xl px-4 pt-4 sm:px-6"
      data-testid="maintenance-banner"
      data-maintenance-state={maintenance.state}
    >
      <Alert
        variant={isRecovery ? 'destructive' : 'warning'}
        role={isRecovery ? 'alert' : 'status'}
        aria-live={isRecovery ? 'assertive' : 'polite'}
        className="w-full"
      >
        {isRecovery ? (
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        ) : (
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <AlertTitle className="break-words">
            {isRecovery
              ? t('recoveryTitle')
              : isUnavailable
                ? t('unavailableTitle')
                : t('activeTitle', { operation: operationLabel })}
          </AlertTitle>
          <AlertDescription className="break-words">
            {isRecovery
              ? t('recoveryDescription', { operation: operationLabel })
              : isUnavailable
                ? t('unavailableDescription')
                : t('activeDescription', { operation: operationLabel })}
            {startedLabel ? (
              <span className="mt-1 block text-xs opacity-90">
                {t('startedAt', { timestamp: startedLabel })}
              </span>
            ) : null}
          </AlertDescription>
        </div>
      </Alert>
    </div>
  );
}
