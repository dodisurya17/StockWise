import { OnboardingWizard } from '@/components/setup/OnboardingWizard';
import type { BusinessType } from '@/lib/constants/presets';
import { requireAuthenticatedAppContext } from '@/lib/queries/app-context';
import { createSignedImageUrl } from '@/lib/storage/images-server';

export const dynamic = 'force-dynamic';

export default async function SetupPage() {
  const context = await requireAuthenticatedAppContext();

  const [unitsRes, logoUrl] = await Promise.all([
    context.owner.supabase
      .from('units')
      .select('id, name, code, symbol, dimension, allows_decimal')
      .eq('is_active', true)
      .order('name', { ascending: true }),
    createSignedImageUrl(context.owner.supabase, 'business-assets', context.settings.logoPath),
  ]);

  const activeUnits = (unitsRes.data ?? []).map((u) => ({
    id: u.id,
    name: u.name,
    code: u.code,
    symbol: u.symbol,
    dimension: u.dimension,
    allowsDecimal: u.allows_decimal,
  }));

  return (
    <OnboardingWizard
      initialStep={context.settings.onboardingStep}
      initialProfile={{
        businessName: context.settings.businessName,
        businessType: (context.settings.businessType as BusinessType | null) ?? 'grocery',
        phone: context.settings.phone ?? '',
        email: context.settings.email ?? '',
        address: context.settings.address ?? '',
        logoUrl,
      }}
      initialPreferences={{
        preferredLanguage: context.owner.profile.preferredLanguage,
        currencyCode: context.settings.currencyCode,
        timezone: context.settings.timezone,
      }}
      initialInventory={{
        locationName: context.location.name,
        locationAddress: context.location.address ?? '',
        defaultUnitId:
          context.settings.defaultUnitId ??
          activeUnits.find((u) => u.code === 'pcs')?.id ??
          activeUnits[0]?.id ??
          '',
      }}
      initialFeatures={context.enabledFeatures}
      activeUnits={activeUnits}
    />
  );
}
