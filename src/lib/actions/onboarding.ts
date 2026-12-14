'use server';

import { revalidatePath } from 'next/cache';
import { mapServerError } from '@/lib/actions/error-mapper';
import { type ActionResult, actionErr, actionOk, validationErr } from '@/lib/actions/result';
import { V1_FEATURE_KEYS } from '@/lib/constants/features';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import { removePrivateImage, uploadPrivateImage } from '@/lib/storage/images-server';
import {
  type BusinessProfileInput,
  type FeatureToggleMapInput,
  type InventorySetupInput,
  type PreferencesInput,
  businessProfileSchema,
  featureToggleMapSchema,
  inventorySetupSchema,
  preferencesSchema,
} from '@/lib/validations/onboarding';

export async function saveOnboardingStep1Action(
  formData: FormData,
): Promise<ActionResult<{ logoPath: string | null }>> {
  const raw: BusinessProfileInput = {
    businessName: String(formData.get('businessName') ?? ''),
    businessType: String(
      formData.get('businessType') ?? 'other',
    ) as BusinessProfileInput['businessType'],
    phone: String(formData.get('phone') ?? ''),
    email: String(formData.get('email') ?? ''),
    address: String(formData.get('address') ?? ''),
  };

  const parsed = businessProfileSchema.safeParse(raw);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  let ownerSupabase: Awaited<ReturnType<typeof requireAuthenticatedOwner>>['supabase'] | null =
    null;
  let newlyUploadedPath: string | null = null;
  let dbUpdated = false;

  try {
    const owner = await requireAuthenticatedOwner();
    ownerSupabase = owner.supabase;

    const { data: current } = await owner.supabase
      .from('business_settings')
      .select('logo_path, onboarding_step')
      .eq('id', 1)
      .single();

    const previousLogoPath = current?.logo_path ?? null;
    let nextLogoPath = previousLogoPath;
    const removeLogo = formData.get('removeLogo') === 'true';
    const logoFile = formData.get('logo');

    if (logoFile instanceof File && logoFile.size > 0) {
      const uploaded = await uploadPrivateImage(
        owner.supabase,
        'business-assets',
        'logo',
        logoFile,
      );
      if ('errorKey' in uploaded) {
        return actionErr('UPLOAD_ERROR', uploaded.errorKey);
      }
      newlyUploadedPath = uploaded.path;
      nextLogoPath = uploaded.path;
    } else if (removeLogo && previousLogoPath) {
      nextLogoPath = null;
    }

    const nextStep = Math.max(current?.onboarding_step ?? 1, 2);

    const { error } = await owner.supabase
      .from('business_settings')
      .update({
        business_name: parsed.data.businessName,
        business_type: parsed.data.businessType,
        phone: parsed.data.phone || null,
        email: parsed.data.email || null,
        address: parsed.data.address || null,
        logo_path: nextLogoPath,
        onboarding_step: nextStep,
      })
      .eq('id', 1);

    if (error) {
      if (newlyUploadedPath) {
        await removePrivateImage(owner.supabase, 'business-assets', newlyUploadedPath).catch(
          () => {},
        );
      }
      return mapServerError(error);
    }

    dbUpdated = true;

    if (previousLogoPath && previousLogoPath !== nextLogoPath) {
      await removePrivateImage(owner.supabase, 'business-assets', previousLogoPath).catch(() => {});
    }

    revalidatePath('/', 'layout');
    return actionOk({ logoPath: nextLogoPath }, 'onboarding.stepSaved');
  } catch (error) {
    if (ownerSupabase && newlyUploadedPath && !dbUpdated) {
      await removePrivateImage(ownerSupabase, 'business-assets', newlyUploadedPath).catch(() => {});
    }
    return mapServerError(error);
  }
}

export async function saveOnboardingStep2Action(input: PreferencesInput): Promise<ActionResult> {
  const parsed = preferencesSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();

    const { data: current } = await owner.supabase
      .from('business_settings')
      .select('onboarding_step')
      .eq('id', 1)
      .single();

    const nextStep = Math.max(current?.onboarding_step ?? 2, 3);

    const [profileRes, settingsRes] = await Promise.all([
      owner.supabase
        .from('profiles')
        .update({ preferred_language: parsed.data.preferredLanguage })
        .eq('user_id', owner.user.id),
      owner.supabase
        .from('business_settings')
        .update({
          currency_code: parsed.data.currencyCode,
          timezone: parsed.data.timezone,
          onboarding_step: nextStep,
        })
        .eq('id', 1),
    ]);

    if (profileRes.error) {
      return mapServerError(profileRes.error);
    }
    if (settingsRes.error) {
      return mapServerError(settingsRes.error);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'onboarding.stepSaved');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function saveOnboardingStep3Action(input: InventorySetupInput): Promise<ActionResult> {
  const parsed = inventorySetupSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();

    const { data: unit } = await owner.supabase
      .from('units')
      .select('id, is_active')
      .eq('id', parsed.data.defaultUnitId)
      .maybeSingle();

    if (!unit || !unit.is_active) {
      return validationErr({ defaultUnitId: ['errors.invariantViolation'] });
    }

    const { data: current } = await owner.supabase
      .from('business_settings')
      .select('onboarding_step')
      .eq('id', 1)
      .single();

    const nextStep = Math.max(current?.onboarding_step ?? 3, 4);

    const [locRes, settingsRes] = await Promise.all([
      owner.supabase
        .from('locations')
        .update({
          name: parsed.data.locationName,
          address: parsed.data.locationAddress || null,
        })
        .eq('is_default', true)
        .eq('is_active', true),
      owner.supabase
        .from('business_settings')
        .update({
          default_unit_id: parsed.data.defaultUnitId,
          onboarding_step: nextStep,
        })
        .eq('id', 1),
    ]);

    if (locRes.error) {
      return mapServerError(locRes.error);
    }
    if (settingsRes.error) {
      return mapServerError(settingsRes.error);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'onboarding.stepSaved');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function saveOnboardingStep4Action(
  input: FeatureToggleMapInput,
): Promise<ActionResult> {
  const parsed = featureToggleMapSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();

    // Feature flags are mutated exclusively through authoritative M2 RPC `rpc_set_feature_enabled`.
    for (const key of V1_FEATURE_KEYS) {
      const { error } = await owner.supabase.rpc('rpc_set_feature_enabled', {
        p_feature_key: key,
        p_enabled: parsed.data[key],
      });
      if (error) {
        return mapServerError(error);
      }
    }

    const { error: stepError } = await owner.supabase
      .from('business_settings')
      .update({ onboarding_step: 5 })
      .eq('id', 1);

    if (stepError) {
      return mapServerError(stepError);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'onboarding.stepSaved');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function completeOnboardingAction(): Promise<ActionResult> {
  try {
    const owner = await requireAuthenticatedOwner();

    const { data: settings, error: fetchError } = await owner.supabase
      .from('business_settings')
      .select('business_name, default_unit_id')
      .eq('id', 1)
      .single();

    if (fetchError || !settings) {
      return mapServerError(fetchError);
    }

    if (!settings.business_name.trim()) {
      return actionErr('VALIDATION_ERROR', 'errors.validationFailed', {
        fieldErrors: { businessName: ['validation.required'] },
      });
    }

    if (!settings.default_unit_id) {
      return actionErr('VALIDATION_ERROR', 'errors.validationFailed', {
        fieldErrors: { defaultUnitId: ['validation.required'] },
      });
    }

    const { error } = await owner.supabase
      .from('business_settings')
      .update({
        onboarding_step: 5,
        onboarding_completed: true,
        onboarding_completed_at: new Date().toISOString(),
      })
      .eq('id', 1);

    if (error) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'onboarding.completedToast');
  } catch (error) {
    return mapServerError(error);
  }
}
