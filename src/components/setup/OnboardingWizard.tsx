'use client';

import * as React from 'react';
import { Check, CheckCircle2, Loader2, Sparkles } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { FileUpload } from '@/components/shared/FileUpload';
import { FormField } from '@/components/shared/FormField';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import {
  completeOnboardingAction,
  saveOnboardingStep1Action,
  saveOnboardingStep2Action,
  saveOnboardingStep3Action,
  saveOnboardingStep4Action,
} from '@/lib/actions/onboarding';
import type { AppLocale } from '@/lib/constants/app';
import { V1_FEATURE_KEYS, type V1FeatureKey } from '@/lib/constants/features';
import {
  BUSINESS_TYPES,
  BUSINESS_TYPE_PRESET_FEATURES,
  COMMON_TIMEZONES,
  CURRENCY_CODES,
  type BusinessType,
  type CurrencyCode,
} from '@/lib/constants/presets';
import { useRouter } from '@/lib/i18n/navigation';
import { cn } from '@/lib/utils/cn';

export interface OnboardingUnitItem {
  id: string;
  name: string;
  code: string;
  symbol: string;
  dimension: string;
  allowsDecimal: boolean;
}

export interface OnboardingWizardProps {
  initialStep: number;
  initialProfile: {
    businessName: string;
    businessType: BusinessType;
    phone: string;
    email: string;
    address: string;
    logoUrl: string | null;
  };
  initialPreferences: {
    preferredLanguage: AppLocale;
    currencyCode: CurrencyCode;
    timezone: string;
  };
  initialInventory: {
    locationName: string;
    locationAddress: string;
    defaultUnitId: string;
  };
  initialFeatures: Record<V1FeatureKey, boolean>;
  activeUnits: OnboardingUnitItem[];
}

const STEP_KEYS = ['profile', 'preferences', 'inventory', 'features', 'review'] as const;

export function OnboardingWizard({
  initialStep,
  initialProfile,
  initialPreferences,
  initialInventory,
  initialFeatures,
  activeUnits,
}: OnboardingWizardProps) {
  const t = useTranslations();
  const router = useRouter();

  const [step, setStep] = React.useState(Math.min(Math.max(initialStep, 1), 5));
  const [pending, setPending] = React.useState(false);
  const [serverError, setServerError] = React.useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({});

  // Step 1 state
  const [businessName, setBusinessName] = React.useState(initialProfile.businessName);
  const [businessType, setBusinessType] = React.useState<BusinessType>(initialProfile.businessType);
  const [phone, setPhone] = React.useState(initialProfile.phone);
  const [email, setEmail] = React.useState(initialProfile.email);
  const [address, setAddress] = React.useState(initialProfile.address);
  const [logoFile, setLogoFile] = React.useState<File | null>(null);
  const [removeLogo, setRemoveLogo] = React.useState(false);

  // Step 2 state
  const [preferredLanguage, setPreferredLanguage] = React.useState<AppLocale>(
    initialPreferences.preferredLanguage,
  );
  const [currencyCode, setCurrencyCode] = React.useState<CurrencyCode>(
    initialPreferences.currencyCode,
  );
  const [timezone, setTimezone] = React.useState(initialPreferences.timezone);

  // Step 3 state
  const [locationName, setLocationName] = React.useState(initialInventory.locationName);
  const [locationAddress, setLocationAddress] = React.useState(initialInventory.locationAddress);
  const [defaultUnitId, setDefaultUnitId] = React.useState(
    initialInventory.defaultUnitId || activeUnits[0]?.id || '',
  );

  // Step 4 state
  const [features, setFeatures] = React.useState<Record<V1FeatureKey, boolean>>(initialFeatures);

  function extractFirstErrors(raw?: Record<string, string[]>): Record<string, string> {
    if (!raw) return {};
    const mapped: Record<string, string> = {};
    for (const [key, list] of Object.entries(raw)) {
      if (list[0]) mapped[key] = t(list[0]);
    }
    return mapped;
  }

  async function handleStep1Next(event: React.FormEvent) {
    event.preventDefault();
    setServerError(null);
    setFieldErrors({});
    if (!businessName.trim()) {
      setFieldErrors({ businessName: t('validation.required') });
      return;
    }

    setPending(true);
    const fd = new FormData();
    fd.set('businessName', businessName);
    fd.set('businessType', businessType);
    fd.set('phone', phone);
    fd.set('email', email);
    fd.set('address', address);
    fd.set('removeLogo', String(removeLogo));
    if (logoFile) {
      fd.set('logo', logoFile);
    }

    const res = await saveOnboardingStep1Action(fd);
    setPending(false);

    if (!res.ok) {
      setFieldErrors(extractFirstErrors(res.fieldErrors));
      setServerError(t(res.messageKey));
      return;
    }

    toast.success(t('onboarding.stepSaved'));
    setStep(2);
  }

  async function handleStep2Next(event: React.FormEvent) {
    event.preventDefault();
    setServerError(null);
    setFieldErrors({});
    setPending(true);

    const res = await saveOnboardingStep2Action({
      preferredLanguage,
      currencyCode,
      timezone,
    });
    setPending(false);

    if (!res.ok) {
      setFieldErrors(extractFirstErrors(res.fieldErrors));
      setServerError(t(res.messageKey));
      return;
    }

    toast.success(t('onboarding.stepSaved'));
    setStep(3);
  }

  async function handleStep3Next(event: React.FormEvent) {
    event.preventDefault();
    setServerError(null);
    setFieldErrors({});

    if (!locationName.trim()) {
      setFieldErrors({ locationName: t('validation.required') });
      return;
    }
    if (!defaultUnitId) {
      setFieldErrors({ defaultUnitId: t('validation.required') });
      return;
    }

    setPending(true);
    const res = await saveOnboardingStep3Action({
      locationName,
      locationAddress,
      defaultUnitId,
    });
    setPending(false);

    if (!res.ok) {
      setFieldErrors(extractFirstErrors(res.fieldErrors));
      setServerError(t(res.messageKey));
      return;
    }

    toast.success(t('onboarding.stepSaved'));
    setStep(4);
  }

  async function handleStep4Next(event: React.FormEvent) {
    event.preventDefault();
    setServerError(null);
    setPending(true);

    const res = await saveOnboardingStep4Action(features);
    setPending(false);

    if (!res.ok) {
      setServerError(t(res.messageKey));
      return;
    }

    toast.success(t('onboarding.stepSaved'));
    setStep(5);
  }

  async function handleComplete() {
    setServerError(null);
    setPending(true);
    const res = await completeOnboardingAction();
    setPending(false);

    if (!res.ok) {
      setServerError(t(res.messageKey));
      return;
    }

    toast.success(t('onboarding.completedToast'));
    router.replace('/dashboard', { locale: preferredLanguage });
    router.refresh();
  }

  const selectedUnit = activeUnits.find((u) => u.id === defaultUnitId);

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h1 className="text-foreground text-xl font-semibold tracking-tight sm:text-2xl">
            {t('pages.setup.title')}
          </h1>
          <span className="text-muted-foreground text-xs font-medium">
            {t('onboarding.stepIndicator', { current: step, total: 5 })}
          </span>
        </div>

        <ol className="grid grid-cols-5 gap-1.5 sm:gap-2" aria-label={t('pages.setup.title')}>
          {STEP_KEYS.map((key, index) => {
            const num = index + 1;
            const completed = num < step;
            const current = num === step;
            return (
              <li key={key} className="space-y-1">
                <div
                  className={cn(
                    'h-2 rounded-full transition-colors',
                    completed ? 'bg-success' : current ? 'bg-primary' : 'bg-secondary',
                  )}
                />
                <p
                  className={cn(
                    'hidden truncate text-[11px] font-medium sm:block',
                    current ? 'text-foreground' : 'text-muted-foreground',
                  )}
                >
                  {num}. {t(`onboarding.steps.${key}`)}
                </p>
              </li>
            );
          })}
        </ol>
      </div>

      {serverError ? (
        <Alert variant="destructive">
          <AlertDescription>{serverError}</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">
            {step}. {t(`onboarding.steps.${STEP_KEYS[step - 1]}`)}
          </CardTitle>
          <CardDescription>{t('pages.setup.description')}</CardDescription>
        </CardHeader>

        <CardContent>
          {step === 1 ? (
            <form onSubmit={handleStep1Next} className="space-y-4" noValidate>
              <FormField
                id="setup-business-name"
                label={t('onboarding.businessName')}
                required
                error={fieldErrors.businessName}
              >
                <Input
                  id="setup-business-name"
                  value={businessName}
                  onChange={(e) => setBusinessName(e.target.value)}
                  placeholder={t('onboarding.businessNamePlaceholder')}
                  aria-invalid={Boolean(fieldErrors.businessName)}
                  disabled={pending}
                />
              </FormField>

              <FormField id="setup-business-type" label={t('onboarding.businessType')} required>
                <Select
                  id="setup-business-type"
                  value={businessType}
                  onChange={(e) => setBusinessType(e.target.value as BusinessType)}
                  disabled={pending}
                >
                  {BUSINESS_TYPES.map((bt) => (
                    <option key={bt} value={bt}>
                      {t(`onboarding.businessTypes.${bt}`)}
                    </option>
                  ))}
                </Select>
              </FormField>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <FormField id="setup-phone" label={t('onboarding.phone')}>
                  <Input
                    id="setup-phone"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    disabled={pending}
                  />
                </FormField>
                <FormField id="setup-email" label={t('onboarding.email')} error={fieldErrors.email}>
                  <Input
                    id="setup-email"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    disabled={pending}
                  />
                </FormField>
              </div>

              <FormField id="setup-address" label={t('onboarding.address')}>
                <Textarea
                  id="setup-address"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  disabled={pending}
                />
              </FormField>

              <FormField id="setup-logo" label={t('onboarding.logo')}>
                <FileUpload
                  id="setup-logo"
                  previewUrl={removeLogo ? null : initialProfile.logoUrl}
                  onFileSelect={(file) => {
                    setLogoFile(file);
                    if (file) setRemoveLogo(false);
                  }}
                  onRemove={() => setRemoveLogo(true)}
                  uploadLabel={t('common.uploadImage')}
                  changeLabel={t('common.changeImage')}
                  removeLabel={t('common.removeImage')}
                  helperText={t('common.imageHelper')}
                  invalidTypeMessage={t('errors.imageUnsupportedType')}
                  fileTooLargeMessage={t('errors.imageTooLarge')}
                  disabled={pending}
                />
              </FormField>

              <div className="flex justify-end pt-2">
                <Button type="submit" disabled={pending}>
                  {pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
                  <span>{t('common.next')}</span>
                </Button>
              </div>
            </form>
          ) : null}

          {step === 2 ? (
            <form onSubmit={handleStep2Next} className="space-y-4" noValidate>
              <FormField id="setup-language" label={t('onboarding.language')} required>
                <Select
                  id="setup-language"
                  value={preferredLanguage}
                  onChange={(e) => setPreferredLanguage(e.target.value as AppLocale)}
                  disabled={pending}
                >
                  <option value="id">{t('locale.id')}</option>
                  <option value="en">{t('locale.en')}</option>
                </Select>
              </FormField>

              <FormField id="setup-currency" label={t('onboarding.currency')} required>
                <Select
                  id="setup-currency"
                  value={currencyCode}
                  onChange={(e) => setCurrencyCode(e.target.value as CurrencyCode)}
                  disabled={pending}
                >
                  {CURRENCY_CODES.map((code) => (
                    <option key={code} value={code}>
                      {code}
                    </option>
                  ))}
                </Select>
              </FormField>

              <FormField id="setup-timezone" label={t('onboarding.timezone')} required>
                <Select
                  id="setup-timezone"
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  disabled={pending}
                >
                  {COMMON_TIMEZONES.map((tz) => (
                    <option key={tz.value} value={tz.value}>
                      {tz.label}
                    </option>
                  ))}
                </Select>
              </FormField>

              <div className="flex justify-between gap-2 pt-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setStep(1)}
                  disabled={pending}
                >
                  {t('common.back')}
                </Button>
                <Button type="submit" disabled={pending}>
                  {pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
                  <span>{t('common.next')}</span>
                </Button>
              </div>
            </form>
          ) : null}

          {step === 3 ? (
            <form onSubmit={handleStep3Next} className="space-y-4" noValidate>
              <FormField
                id="setup-location-name"
                label={t('onboarding.locationName')}
                required
                error={fieldErrors.locationName}
              >
                <Input
                  id="setup-location-name"
                  value={locationName}
                  onChange={(e) => setLocationName(e.target.value)}
                  aria-invalid={Boolean(fieldErrors.locationName)}
                  disabled={pending}
                />
              </FormField>

              <FormField id="setup-location-address" label={t('onboarding.locationAddress')}>
                <Textarea
                  id="setup-location-address"
                  value={locationAddress}
                  onChange={(e) => setLocationAddress(e.target.value)}
                  disabled={pending}
                />
              </FormField>

              <FormField
                id="setup-default-unit"
                label={t('onboarding.defaultUnit')}
                required
                description={t('onboarding.defaultUnitHelper')}
                error={fieldErrors.defaultUnitId}
              >
                <Select
                  id="setup-default-unit"
                  value={defaultUnitId}
                  onChange={(e) => setDefaultUnitId(e.target.value)}
                  aria-invalid={Boolean(fieldErrors.defaultUnitId)}
                  disabled={pending}
                >
                  <option value="">—</option>
                  {activeUnits.map((unit) => (
                    <option key={unit.id} value={unit.id}>
                      {unit.name} ({unit.symbol})
                    </option>
                  ))}
                </Select>
              </FormField>

              <div className="flex justify-between gap-2 pt-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setStep(2)}
                  disabled={pending}
                >
                  {t('common.back')}
                </Button>
                <Button type="submit" disabled={pending}>
                  {pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
                  <span>{t('common.next')}</span>
                </Button>
              </div>
            </form>
          ) : null}

          {step === 4 ? (
            <form onSubmit={handleStep4Next} className="space-y-4" noValidate>
              <Alert variant="info">
                <Sparkles className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <div className="flex-1 space-y-2">
                  <AlertDescription>{t('onboarding.presetHelper')}</AlertDescription>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={pending}
                    onClick={() => setFeatures(BUSINESS_TYPE_PRESET_FEATURES[businessType])}
                  >
                    {t('onboarding.applyPreset')} ({t(`onboarding.businessTypes.${businessType}`)})
                  </Button>
                </div>
              </Alert>

              <div className="space-y-3">
                {V1_FEATURE_KEYS.map((key) => (
                  <div
                    key={key}
                    className="border-border flex items-start justify-between gap-4 rounded-lg border p-3.5"
                  >
                    <div className="space-y-0.5">
                      <p className="text-foreground text-sm font-medium">
                        {t(`onboarding.features.${key}.title`)}
                      </p>
                      <p className="text-muted-foreground text-xs leading-relaxed">
                        {t(`onboarding.features.${key}.description`)}
                      </p>
                    </div>
                    <Switch
                      checked={features[key]}
                      onCheckedChange={(checked) =>
                        setFeatures((prev) => ({ ...prev, [key]: checked }))
                      }
                      aria-label={t(`onboarding.features.${key}.title`)}
                      disabled={pending}
                    />
                  </div>
                ))}
              </div>

              <div className="flex justify-between gap-2 pt-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setStep(3)}
                  disabled={pending}
                >
                  {t('common.back')}
                </Button>
                <Button type="submit" disabled={pending}>
                  {pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
                  <span>{t('common.next')}</span>
                </Button>
              </div>
            </form>
          ) : null}

          {step === 5 ? (
            <div className="space-y-5">
              <div className="space-y-1">
                <h2 className="text-foreground text-base font-semibold">
                  {t('onboarding.reviewTitle')}
                </h2>
                <p className="text-muted-foreground text-sm">{t('onboarding.reviewDescription')}</p>
              </div>

              <dl className="divide-border border-border divide-y rounded-lg border text-sm">
                <div className="grid grid-cols-1 gap-1 px-4 py-3 sm:grid-cols-3">
                  <dt className="text-muted-foreground font-medium">
                    {t('onboarding.businessName')}
                  </dt>
                  <dd className="text-foreground font-semibold sm:col-span-2">{businessName}</dd>
                </div>
                <div className="grid grid-cols-1 gap-1 px-4 py-3 sm:grid-cols-3">
                  <dt className="text-muted-foreground font-medium">
                    {t('onboarding.businessType')}
                  </dt>
                  <dd className="text-foreground sm:col-span-2">
                    {t(`onboarding.businessTypes.${businessType}`)}
                  </dd>
                </div>
                <div className="grid grid-cols-1 gap-1 px-4 py-3 sm:grid-cols-3">
                  <dt className="text-muted-foreground font-medium">{t('onboarding.language')}</dt>
                  <dd className="text-foreground sm:col-span-2">
                    {t(`locale.${preferredLanguage}`)} · {currencyCode} · {timezone}
                  </dd>
                </div>
                <div className="grid grid-cols-1 gap-1 px-4 py-3 sm:grid-cols-3">
                  <dt className="text-muted-foreground font-medium">
                    {t('onboarding.locationName')}
                  </dt>
                  <dd className="text-foreground sm:col-span-2">{locationName}</dd>
                </div>
                <div className="grid grid-cols-1 gap-1 px-4 py-3 sm:grid-cols-3">
                  <dt className="text-muted-foreground font-medium">
                    {t('onboarding.defaultUnit')}
                  </dt>
                  <dd className="text-foreground sm:col-span-2">
                    {selectedUnit ? `${selectedUnit.name} (${selectedUnit.symbol})` : '—'}
                  </dd>
                </div>
                <div className="grid grid-cols-1 gap-1 px-4 py-3 sm:grid-cols-3">
                  <dt className="text-muted-foreground font-medium">
                    {t('onboarding.steps.features')}
                  </dt>
                  <dd className="space-y-1 sm:col-span-2">
                    {V1_FEATURE_KEYS.filter((key) => features[key]).length === 0 ? (
                      <span className="text-muted-foreground">{t('common.none')}</span>
                    ) : (
                      V1_FEATURE_KEYS.filter((key) => features[key]).map((key) => (
                        <div
                          key={key}
                          className="inline-flex items-center gap-1.5 pr-3 text-xs font-medium"
                        >
                          <Check className="text-success h-3.5 w-3.5" aria-hidden="true" />
                          <span>{t(`onboarding.features.${key}.title`)}</span>
                        </div>
                      ))
                    )}
                  </dd>
                </div>
              </dl>

              <div className="flex justify-between gap-2 pt-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setStep(4)}
                  disabled={pending}
                >
                  {t('common.back')}
                </Button>
                <Button type="button" onClick={() => void handleComplete()} disabled={pending}>
                  {pending ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>
                    {pending ? t('onboarding.completing') : t('onboarding.completeButton')}
                  </span>
                </Button>
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
