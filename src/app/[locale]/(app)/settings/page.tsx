import { getTranslations } from 'next-intl/server';
import { PageHeader } from '@/components/layout/PageHeader';
import { type SettingsTabKey, SettingsWorkspace } from '@/components/settings/SettingsWorkspace';
import type { BusinessType, UnitDimension } from '@/lib/constants/presets';
import { requirePageAppContext } from '@/lib/queries/app-context';
import { createSignedImageUrl } from '@/lib/storage/images-server';

export const dynamic = 'force-dynamic';

const VALID_SETTINGS_TABS: readonly SettingsTabKey[] = [
  'business',
  'preferences',
  'inventory',
  'account',
  'modules',
];

export default async function SettingsPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const { locale } = await params;
  const sp = await searchParams;
  const [context, t] = await Promise.all([
    requirePageAppContext(locale),
    getTranslations({ locale }),
  ]);

  const initialTab: SettingsTabKey =
    sp.tab && VALID_SETTINGS_TABS.includes(sp.tab as SettingsTabKey)
      ? (sp.tab as SettingsTabKey)
      : 'business';

  const [unitsRes, logoUrl] = await Promise.all([
    context.owner.supabase
      .from('units')
      .select('id, name, code, symbol, dimension, allows_decimal, is_active')
      .order('is_active', { ascending: false })
      .order('name', { ascending: true }),
    createSignedImageUrl(context.owner.supabase, 'business-assets', context.settings.logoPath),
  ]);

  const units = (unitsRes.data ?? []).map((u) => ({
    id: u.id,
    name: u.name,
    code: u.code,
    symbol: u.symbol,
    dimension: u.dimension as UnitDimension,
    allowsDecimal: u.allows_decimal,
    isActive: u.is_active,
  }));

  return (
    <div className="space-y-6">
      <PageHeader title={t('pages.settings.title')} description={t('pages.settings.description')} />
      <SettingsWorkspace
        business={{
          businessName: context.settings.businessName,
          businessType: (context.settings.businessType as BusinessType | null) ?? 'other',
          phone: context.settings.phone ?? '',
          email: context.settings.email ?? '',
          address: context.settings.address ?? '',
          logoUrl,
          currencyCode: context.settings.currencyCode,
          timezone: context.settings.timezone,
          expiryWarningDays: context.settings.expiryWarningDays,
          defaultUnitId: context.settings.defaultUnitId,
        }}
        location={{
          name: context.location.name,
          address: context.location.address ?? '',
        }}
        owner={{
          fullName: context.owner.profile.fullName,
          email: context.owner.user.email ?? '',
          preferredLanguage: context.owner.profile.preferredLanguage,
        }}
        units={units}
        enabledFeatures={context.enabledFeatures}
        maintenance={context.maintenance}
        initialTab={initialTab}
      />
    </div>
  );
}
