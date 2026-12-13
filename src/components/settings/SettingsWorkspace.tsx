'use client';

import * as React from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { FileUpload } from '@/components/shared/FileUpload';
import { FormField } from '@/components/shared/FormField';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import {
  changeOwnerPasswordAction,
  updateBusinessProfileAction,
  updateInventorySettingsAction,
  updateOwnerProfileAction,
  updatePreferencesAction,
} from '@/lib/actions/settings';
import type { AppLocale } from '@/lib/constants/app';
import { V1_FEATURE_KEYS, type V1FeatureKey } from '@/lib/constants/features';
import {
  BUSINESS_TYPES,
  COMMON_TIMEZONES,
  CURRENCY_CODES,
  type BusinessType,
  type CurrencyCode,
} from '@/lib/constants/presets';
import { useRouter } from '@/lib/i18n/navigation';
import { type UnitRecord, UnitsManager } from './UnitsManager';

export interface SettingsWorkspaceProps {
  business: {
    businessName: string;
    businessType: BusinessType;
    phone: string;
    email: string;
    address: string;
    logoUrl: string | null;
    currencyCode: CurrencyCode;
    timezone: string;
    expiryWarningDays: number[];
    defaultUnitId: string | null;
  };
  location: {
    name: string;
    address: string;
  };
  owner: {
    fullName: string;
    email: string;
    preferredLanguage: AppLocale;
  };
  units: UnitRecord[];
  enabledFeatures: Record<V1FeatureKey, boolean>;
}

export function SettingsWorkspace({
  business,
  location,
  owner,
  units,
  enabledFeatures,
}: SettingsWorkspaceProps) {
  const t = useTranslations();
  const router = useRouter();

  // Business form state
  const [businessName, setBusinessName] = React.useState(business.businessName);
  const [businessType, setBusinessType] = React.useState<BusinessType>(business.businessType);
  const [phone, setPhone] = React.useState(business.phone);
  const [email, setEmail] = React.useState(business.email);
  const [address, setAddress] = React.useState(business.address);
  const [logoFile, setLogoFile] = React.useState<File | null>(null);
  const [removeLogo, setRemoveLogo] = React.useState(false);
  const [savingBusiness, setSavingBusiness] = React.useState(false);

  // Preferences state
  const [preferredLanguage, setPreferredLanguage] = React.useState<AppLocale>(
    owner.preferredLanguage,
  );
  const [currencyCode, setCurrencyCode] = React.useState<CurrencyCode>(business.currencyCode);
  const [timezone, setTimezone] = React.useState(business.timezone);
  const [expiryDaysText, setExpiryDaysText] = React.useState(business.expiryWarningDays.join(', '));
  const [savingPrefs, setSavingPrefs] = React.useState(false);

  // Inventory settings state
  const [locationName, setLocationName] = React.useState(location.name);
  const [locationAddress, setLocationAddress] = React.useState(location.address);
  const [defaultUnitId, setDefaultUnitId] = React.useState(business.defaultUnitId ?? '');
  const [savingInventory, setSavingInventory] = React.useState(false);

  // Account state
  const [fullName, setFullName] = React.useState(owner.fullName);
  const [savingAccount, setSavingAccount] = React.useState(false);
  const [currentPassword, setCurrentPassword] = React.useState('');
  const [newPassword, setNewPassword] = React.useState('');
  const [confirmPassword, setConfirmPassword] = React.useState('');
  const [savingPassword, setSavingPassword] = React.useState(false);

  const activeUnits = React.useMemo(() => units.filter((u) => u.isActive), [units]);

  async function handleSaveBusiness(event: React.FormEvent) {
    event.preventDefault();
    setSavingBusiness(true);
    const fd = new FormData();
    fd.set('businessName', businessName);
    fd.set('businessType', businessType);
    fd.set('phone', phone);
    fd.set('email', email);
    fd.set('address', address);
    fd.set('removeLogo', String(removeLogo));
    if (logoFile) fd.set('logo', logoFile);

    const res = await updateBusinessProfileAction(fd);
    setSavingBusiness(false);
    if (!res.ok) {
      toast.error(t(res.messageKey));
      return;
    }
    toast.success(t('settings.savedToast'));
    router.refresh();
  }

  async function handleSavePreferences(event: React.FormEvent) {
    event.preventDefault();
    setSavingPrefs(true);
    const parsedDays = expiryDaysText
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= 365);

    const res = await updatePreferencesAction({
      preferredLanguage,
      currencyCode,
      timezone,
      expiryWarningDays: parsedDays.length > 0 ? parsedDays : undefined,
    });
    setSavingPrefs(false);
    if (!res.ok) {
      toast.error(t(res.messageKey));
      return;
    }
    toast.success(t('settings.savedToast'));
    router.replace('/settings', { locale: preferredLanguage });
    router.refresh();
  }

  async function handleSaveInventory(event: React.FormEvent) {
    event.preventDefault();
    setSavingInventory(true);
    const res = await updateInventorySettingsAction({
      locationName,
      locationAddress,
      defaultUnitId,
    });
    setSavingInventory(false);
    if (!res.ok) {
      toast.error(t(res.messageKey));
      return;
    }
    toast.success(t('settings.savedToast'));
    router.refresh();
  }

  async function handleSaveProfile(event: React.FormEvent) {
    event.preventDefault();
    setSavingAccount(true);
    const res = await updateOwnerProfileAction({ fullName });
    setSavingAccount(false);
    if (!res.ok) {
      toast.error(t(res.messageKey));
      return;
    }
    toast.success(t('settings.savedToast'));
    router.refresh();
  }

  async function handleChangePassword(event: React.FormEvent) {
    event.preventDefault();
    setSavingPassword(true);
    const res = await changeOwnerPasswordAction({
      currentPassword,
      newPassword,
      confirmPassword,
    });
    setSavingPassword(false);
    if (!res.ok) {
      toast.error(t(res.messageKey));
      return;
    }
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    toast.success(t('auth.passwordUpdated'));
  }

  return (
    <Tabs defaultValue="business">
      <TabsList>
        <TabsTrigger value="business">{t('settings.tabs.business')}</TabsTrigger>
        <TabsTrigger value="preferences">{t('settings.tabs.preferences')}</TabsTrigger>
        <TabsTrigger value="inventory">{t('settings.tabs.inventory')}</TabsTrigger>
        <TabsTrigger value="account">{t('settings.tabs.account')}</TabsTrigger>
        <TabsTrigger value="modules">{t('settings.tabs.modules')}</TabsTrigger>
      </TabsList>

      <TabsContent value="business">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('settings.tabs.business')}</CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSaveBusiness} className="max-w-2xl space-y-4">
              <FormField id="settings-biz-name" label={t('onboarding.businessName')} required>
                <Input
                  id="settings-biz-name"
                  value={businessName}
                  onChange={(e) => setBusinessName(e.target.value)}
                  required
                  disabled={savingBusiness}
                />
              </FormField>

              <FormField id="settings-biz-type" label={t('onboarding.businessType')} required>
                <Select
                  id="settings-biz-type"
                  value={businessType}
                  onChange={(e) => setBusinessType(e.target.value as BusinessType)}
                  disabled={savingBusiness}
                >
                  {BUSINESS_TYPES.map((bt) => (
                    <option key={bt} value={bt}>
                      {t(`onboarding.businessTypes.${bt}`)}
                    </option>
                  ))}
                </Select>
              </FormField>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <FormField id="settings-biz-phone" label={t('onboarding.phone')}>
                  <Input
                    id="settings-biz-phone"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    disabled={savingBusiness}
                  />
                </FormField>
                <FormField id="settings-biz-email" label={t('onboarding.email')}>
                  <Input
                    id="settings-biz-email"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    disabled={savingBusiness}
                  />
                </FormField>
              </div>

              <FormField id="settings-biz-address" label={t('onboarding.address')}>
                <Textarea
                  id="settings-biz-address"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  disabled={savingBusiness}
                />
              </FormField>

              <FormField id="settings-biz-logo" label={t('onboarding.logo')}>
                <FileUpload
                  id="settings-biz-logo"
                  previewUrl={removeLogo ? null : business.logoUrl}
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
                  disabled={savingBusiness}
                />
              </FormField>

              <Button type="submit" disabled={savingBusiness}>
                {savingBusiness ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : null}
                <span>{t('common.save')}</span>
              </Button>
            </form>
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="preferences">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('settings.tabs.preferences')}</CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSavePreferences} className="max-w-xl space-y-4">
              <FormField id="settings-lang" label={t('onboarding.language')} required>
                <Select
                  id="settings-lang"
                  value={preferredLanguage}
                  onChange={(e) => setPreferredLanguage(e.target.value as AppLocale)}
                  disabled={savingPrefs}
                >
                  <option value="id">{t('locale.id')}</option>
                  <option value="en">{t('locale.en')}</option>
                </Select>
              </FormField>

              <FormField id="settings-currency" label={t('onboarding.currency')} required>
                <Select
                  id="settings-currency"
                  value={currencyCode}
                  onChange={(e) => setCurrencyCode(e.target.value as CurrencyCode)}
                  disabled={savingPrefs}
                >
                  {CURRENCY_CODES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </Select>
              </FormField>

              <FormField id="settings-tz" label={t('onboarding.timezone')} required>
                <Select
                  id="settings-tz"
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  disabled={savingPrefs}
                >
                  {COMMON_TIMEZONES.map((tz) => (
                    <option key={tz.value} value={tz.value}>
                      {tz.label}
                    </option>
                  ))}
                </Select>
              </FormField>

              <FormField
                id="settings-expiry-days"
                label={t('settings.expiryWarningDays')}
                description={t('settings.expiryWarningHelper')}
              >
                <Input
                  id="settings-expiry-days"
                  value={expiryDaysText}
                  onChange={(e) => setExpiryDaysText(e.target.value)}
                  disabled={savingPrefs}
                />
              </FormField>

              <Button type="submit" disabled={savingPrefs}>
                {savingPrefs ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : null}
                <span>{t('common.save')}</span>
              </Button>
            </form>
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="inventory" className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('onboarding.locationName')}</CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSaveInventory} className="max-w-xl space-y-4">
              <FormField id="settings-loc-name" label={t('onboarding.locationName')} required>
                <Input
                  id="settings-loc-name"
                  value={locationName}
                  onChange={(e) => setLocationName(e.target.value)}
                  required
                  disabled={savingInventory}
                />
              </FormField>

              <FormField id="settings-loc-address" label={t('onboarding.locationAddress')}>
                <Textarea
                  id="settings-loc-address"
                  value={locationAddress}
                  onChange={(e) => setLocationAddress(e.target.value)}
                  disabled={savingInventory}
                />
              </FormField>

              <FormField
                id="settings-default-unit"
                label={t('onboarding.defaultUnit')}
                description={t('onboarding.defaultUnitHelper')}
                required
              >
                <Select
                  id="settings-default-unit"
                  value={defaultUnitId}
                  onChange={(e) => setDefaultUnitId(e.target.value)}
                  required
                  disabled={savingInventory}
                >
                  {activeUnits.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name} ({u.symbol})
                    </option>
                  ))}
                </Select>
              </FormField>

              <Button type="submit" disabled={savingInventory}>
                {savingInventory ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : null}
                <span>{t('common.save')}</span>
              </Button>
            </form>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="pt-6">
            <UnitsManager units={units} defaultUnitId={business.defaultUnitId} />
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="account" className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('settings.tabs.account')}</CardTitle>
            <CardDescription>{owner.email}</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSaveProfile} className="max-w-md space-y-4">
              <FormField id="settings-owner-name" label={t('settings.ownerFullName')} required>
                <Input
                  id="settings-owner-name"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  required
                  disabled={savingAccount}
                />
              </FormField>
              <Button type="submit" disabled={savingAccount}>
                {savingAccount ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : null}
                <span>{t('common.save')}</span>
              </Button>
            </form>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('settings.changePasswordTitle')}</CardTitle>
            <CardDescription>{t('auth.passwordRequirements')}</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleChangePassword} className="max-w-md space-y-4">
              <FormField id="settings-curr-pw" label={t('auth.currentPasswordLabel')} required>
                <Input
                  id="settings-curr-pw"
                  type="password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  required
                  disabled={savingPassword}
                />
              </FormField>
              <FormField id="settings-new-pw" label={t('auth.newPasswordLabel')} required>
                <Input
                  id="settings-new-pw"
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  required
                  disabled={savingPassword}
                />
              </FormField>
              <FormField id="settings-confirm-pw" label={t('auth.confirmPasswordLabel')} required>
                <Input
                  id="settings-confirm-pw"
                  type="password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  required
                  disabled={savingPassword}
                />
              </FormField>
              <Button type="submit" disabled={savingPassword}>
                {savingPassword ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : null}
                <span>{t('settings.changePasswordButton')}</span>
              </Button>
            </form>
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="modules">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('settings.m4ModulesTitle')}</CardTitle>
            <CardDescription>{t('settings.m4ModulesDescription')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Alert variant="info">
              <div>
                <AlertTitle>{t('foundation.pendingModuleTitle')}</AlertTitle>
                <AlertDescription>{t('foundation.pendingModuleDescription')}</AlertDescription>
              </div>
            </Alert>
            <div className="space-y-2">
              {V1_FEATURE_KEYS.map((key) => (
                <div
                  key={key}
                  className="border-border flex items-center justify-between gap-3 rounded-lg border px-4 py-3"
                >
                  <div>
                    <p className="text-foreground text-sm font-medium">
                      {t(`onboarding.features.${key}.title`)}
                    </p>
                    <p className="text-muted-foreground text-xs">
                      {t(`onboarding.features.${key}.description`)}
                    </p>
                  </div>
                  <StatusBadge
                    tone={enabledFeatures[key] ? 'success' : 'neutral'}
                    label={enabledFeatures[key] ? t('common.active') : t('common.inactive')}
                  />
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      </TabsContent>
    </Tabs>
  );
}
