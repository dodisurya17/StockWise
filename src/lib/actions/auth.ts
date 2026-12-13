'use server';

import { revalidatePath } from 'next/cache';
import { headers } from 'next/headers';
import type { AppLocale } from '@/lib/constants/app';
import { mapServerError } from '@/lib/actions/error-mapper';
import { type ActionResult, actionErr, actionOk, validationErr } from '@/lib/actions/result';
import { resolveSafeAppOrigin } from '@/lib/security/origin';
import { getAuthenticatedOwner, requireAuthenticatedOwner } from '@/lib/security/owner';
import { hasVerifiedRecoverySession } from '@/lib/security/recovery';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import {
  appLocaleSchema,
  forgotPasswordSchema,
  loginSchema,
  resetPasswordSchema,
} from '@/lib/validations/auth';

export async function signInAction(input: {
  email: string;
  password: string;
  locale: AppLocale;
}): Promise<ActionResult<{ redirectTo: string; preferredLanguage: AppLocale }>> {
  const parsed = loginSchema.safeParse({
    email: input.email,
    password: input.password,
  });

  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  const parsedLocale = appLocaleSchema.safeParse(input.locale);
  if (!parsedLocale.success) {
    return actionErr('VALIDATION_ERROR', 'errors.validationFailed');
  }

  const supabase = await createSupabaseServerClient();

  const { error: signInError } = await supabase.auth.signInWithPassword({
    email: parsed.data.email.toLowerCase(),
    password: parsed.data.password,
  });

  if (signInError) {
    return actionErr('INVALID_CREDENTIALS', 'errors.invalidCredentials');
  }

  // Verify the signed-in user is the single authorized Owner profile.
  const owner = await getAuthenticatedOwner(supabase);
  if (!owner) {
    await supabase.auth.signOut();
    return actionErr('FORBIDDEN', 'errors.forbidden');
  }

  const { data: settings } = await supabase
    .from('business_settings')
    .select('onboarding_completed')
    .eq('id', 1)
    .maybeSingle();

  const targetLocale = owner.profile.preferredLanguage || parsedLocale.data;
  const targetRoute = settings?.onboarding_completed ? '/dashboard' : '/setup';

  revalidatePath('/', 'layout');

  return actionOk({
    redirectTo: `/${targetLocale}${targetRoute}`,
    preferredLanguage: targetLocale,
  });
}

export async function signOutAction(): Promise<ActionResult> {
  try {
    const supabase = await createSupabaseServerClient();
    await supabase.auth.signOut();
    revalidatePath('/', 'layout');
    return actionOk(undefined, 'auth.signedOut');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function requestPasswordResetAction(input: {
  email: string;
  locale: AppLocale;
}): Promise<ActionResult> {
  const parsed = forgotPasswordSchema.safeParse({ email: input.email });
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  const parsedLocale = appLocaleSchema.safeParse(input.locale);
  if (!parsedLocale.success) {
    return actionErr('VALIDATION_ERROR', 'errors.validationFailed');
  }

  try {
    const headerList = await headers();
    const origin = resolveSafeAppOrigin({
      requestHost: headerList.get('host'),
    });
    const nextPath = `/${parsedLocale.data}/reset-password`;
    const redirectTo = `${origin}/auth/callback?next=${encodeURIComponent(nextPath)}`;

    const supabase = await createSupabaseServerClient();
    await supabase.auth.resetPasswordForEmail(parsed.data.email.toLowerCase(), {
      redirectTo,
    });

    // Always return generic success to prevent account enumeration.
    return actionOk(undefined, 'auth.resetEmailSent');
  } catch {
    return actionOk(undefined, 'auth.resetEmailSent');
  }
}

export async function resetPasswordAction(input: {
  password: string;
  confirmPassword: string;
}): Promise<ActionResult> {
  const parsed = resetPasswordSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();

    // Distinct authorization rule: resetPasswordAction is strictly limited to
    // cryptographic PKCE password-recovery sessions (`amr` includes `recovery`).
    // Regular authenticated sessions must use `changeOwnerPasswordAction` with currentPassword.
    const isRecovery = await hasVerifiedRecoverySession(owner.supabase);
    if (!isRecovery) {
      return actionErr('FORBIDDEN', 'errors.recoverySessionRequired');
    }

    const { error } = await owner.supabase.auth.updateUser({
      password: parsed.data.password,
    });

    if (error) {
      return actionErr('INVARIANT_VIOLATION', 'errors.passwordUpdateFailed');
    }

    // Terminate the recovery session so it cannot be reused; Owner signs in cleanly with new password.
    await owner.supabase.auth.signOut();

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'auth.passwordUpdated');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function updatePreferredLanguageAction(
  locale: AppLocale,
): Promise<ActionResult<{ locale: AppLocale }>> {
  const parsedLocale = appLocaleSchema.safeParse(locale);
  if (!parsedLocale.success) {
    return actionErr('VALIDATION_ERROR', 'errors.validationFailed');
  }

  try {
    const owner = await getAuthenticatedOwner();
    if (!owner) {
      return actionOk({ locale: parsedLocale.data });
    }

    const { error } = await owner.supabase
      .from('profiles')
      .update({ preferred_language: parsedLocale.data })
      .eq('user_id', owner.user.id);

    if (error) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk({ locale: parsedLocale.data }, 'settings.languageSaved');
  } catch (error) {
    return mapServerError(error);
  }
}
