'use client';

import * as React from 'react';
import { CheckCircle2, Loader2, Lock, ShieldCheck } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { setFeatureEnabledAction } from '@/lib/actions/settings';
import {
  type SystemOperationStatus,
  V1_FEATURE_KEYS,
  type V1FeatureKey,
  V2_COMING_SOON_FEATURE_KEYS,
} from '@/lib/constants/features';
import { useRouter } from '@/lib/i18n/navigation';

export interface FeatureManagementTabProps {
  initialEnabledFeatures: Record<V1FeatureKey, boolean>;
  maintenance: SystemOperationStatus;
}

export function FeatureManagementTab({
  initialEnabledFeatures,
  maintenance,
}: FeatureManagementTabProps) {
  const t = useTranslations();
  const router = useRouter();

  const [prevInitial, setPrevInitial] =
    React.useState<Record<V1FeatureKey, boolean>>(initialEnabledFeatures);
  const [features, setFeatures] =
    React.useState<Record<V1FeatureKey, boolean>>(initialEnabledFeatures);
  if (prevInitial !== initialEnabledFeatures) {
    setPrevInitial(initialEnabledFeatures);
    setFeatures(initialEnabledFeatures);
  }
  const [pendingKey, setPendingKey] = React.useState<V1FeatureKey | null>(null);
  const [inlineError, setInlineError] = React.useState<{
    featureKey: V1FeatureKey;
    message: string;
    isDependency: boolean;
  } | null>(null);

  const maintenanceUnavailable = maintenance.state === 'unavailable';
  const maintenanceLocked = maintenance.state !== 'idle';

  async function handleToggle(featureKey: V1FeatureKey, nextEnabled: boolean) {
    if (pendingKey !== null || maintenanceLocked) {
      return;
    }

    setPendingKey(featureKey);
    setInlineError(null);

    try {
      const res = await setFeatureEnabledAction({ featureKey, enabled: nextEnabled });
      if (!res.ok) {
        const message = t(res.messageKey);
        setInlineError({
          featureKey,
          message,
          isDependency: res.code === 'FEATURE_DEPENDENCY_BLOCKED',
        });
        toast.error(message);
        router.refresh();
        return;
      }

      setFeatures((prev) => ({
        ...prev,
        [res.data.featureKey]: res.data.enabled,
      }));
      toast.success(
        t(res.messageKey ?? 'settings.savedToast', {
          feature: t(`onboarding.features.${featureKey}.title`),
        }),
      );
      router.refresh();
    } catch {
      const fallbackMessage = t('errors.internal');
      setInlineError({
        featureKey,
        message: fallbackMessage,
        isDependency: false,
      });
      toast.error(fallbackMessage);
      router.refresh();
    } finally {
      setPendingKey(null);
    }
  }

  return (
    <div className="space-y-6">
      {/* Platform Capabilities: Core Inventory & PWA (Always On) */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('settings.featureManagement.coreTitle')}</CardTitle>
          <CardDescription>{t('settings.featureManagement.coreDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="border-border flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3">
              <CheckCircle2
                className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <p className="text-foreground text-sm font-medium">
                  {t('settings.featureManagement.coreInventoryTitle')}
                </p>
                <p className="text-muted-foreground text-xs">
                  {t('settings.featureManagement.coreInventoryDescription')}
                </p>
              </div>
            </div>
            <div className="shrink-0">
              <StatusBadge tone="success" label={t('settings.featureManagement.alwaysOnBadge')} />
            </div>
          </div>

          <div className="border-border flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3">
              <CheckCircle2
                className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <p className="text-foreground text-sm font-medium">
                  {t('settings.featureManagement.pwaTitle')}
                </p>
                <p className="text-muted-foreground text-xs">
                  {t('settings.featureManagement.pwaDescription')}
                </p>
              </div>
            </div>
            <div className="shrink-0">
              <StatusBadge tone="success" label={t('settings.featureManagement.alwaysOnBadge')} />
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Owner-Controlled Optional V1 Feature Flags */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            {t('settings.featureManagement.optionalTitle')}
          </CardTitle>
          <CardDescription>{t('settings.featureManagement.optionalDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {maintenanceLocked ? (
            <Alert
              variant="warning"
              role="status"
              data-testid={
                maintenanceUnavailable
                  ? 'feature-maintenance-unavailable'
                  : 'feature-maintenance-locked'
              }
            >
              <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div>
                <AlertTitle>
                  {maintenanceUnavailable
                    ? t('settings.featureManagement.maintenanceUnavailableTitle')
                    : t('settings.featureManagement.maintenanceLockedTitle')}
                </AlertTitle>
                <AlertDescription>
                  {maintenanceUnavailable
                    ? t('settings.featureManagement.maintenanceUnavailableDescription')
                    : t('settings.featureManagement.maintenanceLockedDescription')}
                </AlertDescription>
              </div>
            </Alert>
          ) : null}

          {inlineError ? (
            <Alert variant="destructive" role="alert" data-testid="feature-toggle-error">
              <div>
                <AlertTitle>
                  {inlineError.isDependency
                    ? t('settings.featureManagement.dependencyBlockedTitle')
                    : t('states.errorTitle')}
                </AlertTitle>
                <AlertDescription>{inlineError.message}</AlertDescription>
              </div>
            </Alert>
          ) : null}

          <div className="space-y-3">
            {V1_FEATURE_KEYS.map((key) => {
              const isEnabled = features[key];
              const isPending = pendingKey === key;
              const isDisabled = pendingKey !== null || maintenanceLocked;
              const title = t(`onboarding.features.${key}.title`);

              return (
                <div
                  key={key}
                  data-testid={`feature-flag-row-${key}`}
                  className="border-border flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-foreground text-sm font-medium">{title}</p>
                      <StatusBadge
                        tone={isEnabled ? 'success' : 'neutral'}
                        label={isEnabled ? t('common.active') : t('common.inactive')}
                      />
                    </div>
                    <p className="text-muted-foreground text-xs">
                      {t(`onboarding.features.${key}.description`)}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-2.5 self-end sm:self-center">
                    {isPending ? (
                      <Loader2
                        className="text-muted-foreground h-4 w-4 animate-spin"
                        aria-hidden="true"
                      />
                    ) : null}
                    <Switch
                      id={`feature-switch-${key}`}
                      checked={isEnabled}
                      disabled={isDisabled}
                      onCheckedChange={(checked) => handleToggle(key, checked)}
                      aria-label={t('settings.featureManagement.toggleAriaLabel', {
                        feature: title,
                      })}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </CardContent>
      </Card>

      {/* Non-Interactive Coming Soon (V2+) Modules */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            {t('settings.featureManagement.comingSoonTitle')}
          </CardTitle>
          <CardDescription>{t('settings.featureManagement.comingSoonDescription')}</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {V2_COMING_SOON_FEATURE_KEYS.map((key) => (
              <div
                key={key}
                className="border-border bg-secondary/20 flex items-start justify-between gap-3 rounded-lg border p-3.5 opacity-80"
              >
                <div className="flex min-w-0 items-start gap-2.5">
                  <ShieldCheck
                    className="text-muted-foreground mt-0.5 h-4 w-4 shrink-0"
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <p className="text-foreground text-sm font-medium">
                      {t(`settings.featureManagement.v2Modules.${key}.title`)}
                    </p>
                    <p className="text-muted-foreground text-xs">
                      {t(`settings.featureManagement.v2Modules.${key}.description`)}
                    </p>
                  </div>
                </div>
                <div className="shrink-0">
                  <StatusBadge tone="neutral" label={t('settings.featureManagement.v2Badge')} />
                </div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
