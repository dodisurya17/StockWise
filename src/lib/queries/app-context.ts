import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AppLocale } from '@/lib/constants/app';
import { APP_ROUTES } from '@/lib/constants/navigation';
import {
  type SystemOperationStatus,
  UNAVAILABLE_SYSTEM_OPERATION_STATUS,
  type V1FeatureKey,
  parseSystemOperationStatus,
} from '@/lib/constants/features';
import { redirect } from '@/lib/i18n/navigation';
import {
  type AuthenticatedOwnerContext,
  getAuthenticatedOwner,
  requireAuthenticatedOwner,
} from '@/lib/security/owner';
import type { Database } from '@/types/database';

export interface BusinessSettingsView {
  businessName: string;
  businessType: string | null;
  address: string | null;
  phone: string | null;
  email: string | null;
  logoPath: string | null;
  currencyCode: 'IDR' | 'USD' | 'SGD' | 'MYR';
  timezone: string;
  expiryWarningDays: number[];
  defaultUnitId: string | null;
  onboardingStep: number;
  onboardingCompleted: boolean;
  onboardingCompletedAt: string | null;
}

export interface DefaultLocationView {
  id: string;
  name: string;
  code: string;
  address: string | null;
}

export interface ShellContextData {
  ownerName: string;
  ownerEmail: string;
  preferredLanguage: AppLocale;
  businessName: string;
  currencyCode: 'IDR' | 'USD' | 'SGD' | 'MYR';
  timezone: string;
  locationName: string;
  enabledFeatures: Record<V1FeatureKey, boolean>;
  maintenance: SystemOperationStatus;
}

export interface AuthenticatedAppContext {
  owner: AuthenticatedOwnerContext;
  settings: BusinessSettingsView;
  location: DefaultLocationView;
  enabledFeatures: Record<V1FeatureKey, boolean>;
  maintenance: SystemOperationStatus;
  shell: ShellContextData;
}

function normalizeCurrency(code: string): 'IDR' | 'USD' | 'SGD' | 'MYR' {
  if (code === 'USD' || code === 'SGD' || code === 'MYR') {
    return code;
  }
  return 'IDR';
}

export async function loadAppContextForOwner(
  owner: AuthenticatedOwnerContext,
): Promise<AuthenticatedAppContext> {
  const supabase: SupabaseClient<Database> = owner.supabase;

  const [settingsRes, locationRes, flagsRes, maintenanceRes] = await Promise.all([
    supabase
      .from('business_settings')
      .select(
        'business_name, business_type, address, phone, email, logo_path, currency_code, timezone, expiry_warning_days, default_unit_id, onboarding_step, onboarding_completed, onboarding_completed_at',
      )
      .eq('id', 1)
      .single(),
    supabase
      .from('locations')
      .select('id, name, code, address')
      .eq('is_default', true)
      .eq('is_active', true)
      .single(),
    supabase.from('feature_flags').select('feature_key, enabled'),
    Promise.resolve(supabase.rpc('rpc_get_system_operation_status')).catch(() => ({
      data: null,
      error: { message: 'maintenance_status_unavailable' },
    })),
  ]);

  const rawSettings = settingsRes.data;
  const settings: BusinessSettingsView = {
    businessName: rawSettings?.business_name ?? '',
    businessType: rawSettings?.business_type ?? null,
    address: rawSettings?.address ?? null,
    phone: rawSettings?.phone ?? null,
    email: rawSettings?.email ?? null,
    logoPath: rawSettings?.logo_path ?? null,
    currencyCode: normalizeCurrency((rawSettings?.currency_code ?? 'IDR').trim()),
    timezone: rawSettings?.timezone ?? 'Asia/Jakarta',
    expiryWarningDays: rawSettings?.expiry_warning_days ?? [30, 14, 7, 1],
    defaultUnitId: rawSettings?.default_unit_id ?? null,
    onboardingStep: rawSettings?.onboarding_step ?? 1,
    onboardingCompleted: rawSettings?.onboarding_completed ?? false,
    onboardingCompletedAt: rawSettings?.onboarding_completed_at ?? null,
  };

  const location: DefaultLocationView = {
    id: locationRes.data?.id ?? '00000000-0000-4000-8000-000000000201',
    name: locationRes.data?.name ?? 'Gudang Utama',
    code: locationRes.data?.code ?? 'MAIN',
    address: locationRes.data?.address ?? null,
  };

  const enabledFeatures: Record<V1FeatureKey, boolean> = {
    barcode_scanner: false,
    expiry_tracking: false,
    import_export: false,
    backup_restore: false,
  };

  for (const row of flagsRes.data ?? []) {
    if (row.feature_key in enabledFeatures) {
      enabledFeatures[row.feature_key as V1FeatureKey] = row.enabled;
    }
  }

  const maintenance: SystemOperationStatus = maintenanceRes.error
    ? UNAVAILABLE_SYSTEM_OPERATION_STATUS
    : parseSystemOperationStatus(maintenanceRes.data);

  return {
    owner,
    settings,
    location,
    enabledFeatures,
    maintenance,
    shell: {
      ownerName: owner.profile.fullName,
      ownerEmail: owner.user.email ?? '',
      preferredLanguage: owner.profile.preferredLanguage,
      businessName: settings.businessName,
      currencyCode: settings.currencyCode,
      timezone: settings.timezone,
      locationName: location.name,
      enabledFeatures,
      maintenance,
    },
  };
}

export async function getAuthenticatedAppContext(): Promise<AuthenticatedAppContext | null> {
  const owner = await getAuthenticatedOwner();
  if (!owner) {
    return null;
  }
  return loadAppContextForOwner(owner);
}

export async function requireAuthenticatedAppContext(): Promise<AuthenticatedAppContext> {
  const owner = await requireAuthenticatedOwner();
  return loadAppContextForOwner(owner);
}

/**
 * Page-level guard for protected App Router Server Components.
 * Redirects unauthenticated/non-Owner requests cleanly instead of throwing noisy 401 stacks
 * during parallel layout + page rendering, while preserving strict server-side verification.
 */
export async function requirePageAppContext(locale: string): Promise<AuthenticatedAppContext> {
  const context = await getAuthenticatedAppContext();
  if (!context) {
    redirect({ href: APP_ROUTES.login, locale });
    throw new Error('Redirecting to login');
  }
  if (!context.settings.onboardingCompleted) {
    redirect({ href: APP_ROUTES.setup, locale });
    throw new Error('Redirecting to setup');
  }
  return context;
}
