'use server';

import { revalidatePath } from 'next/cache';
import { mapServerError } from '@/lib/actions/error-mapper';
import { type ActionResult, actionErr, actionOk, validationErr } from '@/lib/actions/result';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import { removePrivateImage, uploadPrivateImage } from '@/lib/storage/images-server';
import { type ChangePasswordInput, changePasswordSchema } from '@/lib/validations/auth';
import {
  type BusinessProfileInput,
  type InventorySetupInput,
  type OwnerProfileInput,
  type PreferencesInput,
  type SetFeatureEnabledInput,
  type UnitFormInput,
  businessProfileSchema,
  inventorySetupSchema,
  ownerProfileSchema,
  preferencesSchema,
  setFeatureEnabledSchema,
  unitFormSchema,
} from '@/lib/validations/onboarding';
import type { V1FeatureKey } from '@/lib/constants/features';

export async function updateBusinessProfileAction(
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
      .select('logo_path')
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

    const { error } = await owner.supabase
      .from('business_settings')
      .update({
        business_name: parsed.data.businessName,
        business_type: parsed.data.businessType,
        phone: parsed.data.phone || null,
        email: parsed.data.email || null,
        address: parsed.data.address || null,
        logo_path: nextLogoPath,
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
    return actionOk({ logoPath: nextLogoPath }, 'settings.savedToast');
  } catch (error) {
    if (ownerSupabase && newlyUploadedPath && !dbUpdated) {
      await removePrivateImage(ownerSupabase, 'business-assets', newlyUploadedPath).catch(() => {});
    }
    return mapServerError(error);
  }
}

export async function updatePreferencesAction(input: PreferencesInput): Promise<ActionResult> {
  const parsed = preferencesSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();

    const updatePayload: {
      currency_code: string;
      timezone: string;
      expiry_warning_days?: number[];
    } = {
      currency_code: parsed.data.currencyCode,
      timezone: parsed.data.timezone,
    };

    if (parsed.data.expiryWarningDays) {
      updatePayload.expiry_warning_days = parsed.data.expiryWarningDays;
    }

    const [profileRes, settingsRes] = await Promise.all([
      owner.supabase
        .from('profiles')
        .update({ preferred_language: parsed.data.preferredLanguage })
        .eq('user_id', owner.user.id),
      owner.supabase.from('business_settings').update(updatePayload).eq('id', 1),
    ]);

    if (profileRes.error) {
      return mapServerError(profileRes.error);
    }
    if (settingsRes.error) {
      return mapServerError(settingsRes.error);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'settings.savedToast');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function updateInventorySettingsAction(
  input: InventorySetupInput,
): Promise<ActionResult> {
  const parsed = inventorySetupSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();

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
        .update({ default_unit_id: parsed.data.defaultUnitId })
        .eq('id', 1),
    ]);

    if (locRes.error) {
      return mapServerError(locRes.error);
    }
    if (settingsRes.error) {
      return mapServerError(settingsRes.error);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'settings.savedToast');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function createUnitAction(
  input: UnitFormInput,
): Promise<ActionResult<{ id: string }>> {
  const parsed = unitFormSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();

    const { data, error } = await owner.supabase
      .from('units')
      .insert({
        name: parsed.data.name,
        code: parsed.data.code.toLowerCase(),
        symbol: parsed.data.symbol,
        dimension: parsed.data.dimension,
        allows_decimal: parsed.data.allowsDecimal,
        is_active: true,
      })
      .select('id')
      .single();

    if (error || !data) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk({ id: data.id }, 'units.createdToast');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function updateUnitAction(
  unitId: string,
  input: UnitFormInput,
): Promise<ActionResult> {
  const parsed = unitFormSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();

    const { error } = await owner.supabase
      .from('units')
      .update({
        name: parsed.data.name,
        code: parsed.data.code.toLowerCase(),
        symbol: parsed.data.symbol,
        dimension: parsed.data.dimension,
        allows_decimal: parsed.data.allowsDecimal,
        ...(parsed.data.isActive !== undefined ? { is_active: parsed.data.isActive } : {}),
      })
      .eq('id', unitId);

    if (error) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'units.updatedToast');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function updateOwnerProfileAction(input: OwnerProfileInput): Promise<ActionResult> {
  const parsed = ownerProfileSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();

    const { error } = await owner.supabase
      .from('profiles')
      .update({ full_name: parsed.data.fullName })
      .eq('user_id', owner.user.id);

    if (error) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'settings.savedToast');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function changeOwnerPasswordAction(input: ChangePasswordInput): Promise<ActionResult> {
  const parsed = changePasswordSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();
    const email = owner.user.email;
    if (!email) {
      return actionErr('FORBIDDEN', 'errors.forbidden');
    }

    // Re-authenticate with current password before changing password.
    const { error: verifyError } = await owner.supabase.auth.signInWithPassword({
      email,
      password: parsed.data.currentPassword,
    });

    if (verifyError) {
      return actionErr('INVALID_CREDENTIALS', 'errors.wrongCurrentPassword', {
        fieldErrors: { currentPassword: ['errors.wrongCurrentPassword'] },
      });
    }

    const { error: updateError } = await owner.supabase.auth.updateUser({
      password: parsed.data.newPassword,
    });

    if (updateError) {
      return actionErr('INVARIANT_VIOLATION', 'errors.passwordUpdateFailed');
    }

    return actionOk(undefined, 'auth.passwordUpdated');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function setFeatureEnabledAction(
  input: SetFeatureEnabledInput,
): Promise<ActionResult<{ featureKey: V1FeatureKey; enabled: boolean }>> {
  const parsed = setFeatureEnabledSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();

    const { data, error } = await owner.supabase.rpc('rpc_set_feature_enabled', {
      p_feature_key: parsed.data.featureKey,
      p_enabled: parsed.data.enabled,
    });

    if (error) {
      return mapServerError(error);
    }

    const resultRecord =
      typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : null;
    const confirmedEnabled =
      typeof resultRecord?.enabled === 'boolean' ? resultRecord.enabled : parsed.data.enabled;

    revalidatePath('/', 'layout');
    return actionOk(
      { featureKey: parsed.data.featureKey, enabled: confirmedEnabled },
      confirmedEnabled ? 'settings.featureEnabledToast' : 'settings.featureDisabledToast',
    );
  } catch (error) {
    return mapServerError(error);
  }
}
