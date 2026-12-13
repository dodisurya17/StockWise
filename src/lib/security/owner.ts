import 'server-only';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import type { AppLocale } from '@/lib/constants/app';
import { isSupabasePublicEnvConfigured } from '@/lib/supabase/env';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import type { Database } from '@/types/database';

export class AuthenticationRequiredError extends Error {
  readonly statusCode = 401;
  readonly code = 'UNAUTHENTICATED';

  constructor(message = 'Authentication is required to access this resource.') {
    super(message);
    this.name = 'AuthenticationRequiredError';
  }
}

export class OwnerAuthorizationError extends Error {
  readonly statusCode = 403;
  readonly code = 'FORBIDDEN_NOT_OWNER';

  constructor(message = 'Owner authorization is required to perform this action.') {
    super(message);
    this.name = 'OwnerAuthorizationError';
  }
}

export interface OwnerProfile {
  userId: string;
  fullName: string;
  role: 'owner';
  preferredLanguage: AppLocale;
}

export interface AuthenticatedOwnerContext {
  user: User;
  profile: OwnerProfile;
  supabase: SupabaseClient<Database>;
}

/**
 * Verifies the current Supabase Auth session and confirms the user matches
 * the single Owner profile in `public.profiles`.
 *
 * SECURITY CONTRACT (Master Spec E1 & K4):
 * - Uses the user-scoped server client (NEVER SUPABASE_SECRET_KEY).
 * - Never trusts client-supplied role, actor_id, or middleware headers alone.
 */
export async function getAuthenticatedOwner(
  existingClient?: SupabaseClient<Database>,
): Promise<AuthenticatedOwnerContext | null> {
  if (!existingClient && !isSupabasePublicEnvConfigured()) {
    return null;
  }

  const supabase = existingClient ?? (await createSupabaseServerClient());

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return null;
  }

  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('user_id, full_name, role, preferred_language')
    .eq('user_id', user.id)
    .eq('role', 'owner')
    .maybeSingle();

  if (profileError || !profile || profile.role !== 'owner') {
    return null;
  }

  return {
    user,
    profile: {
      userId: profile.user_id,
      fullName: profile.full_name,
      role: 'owner',
      preferredLanguage: profile.preferred_language === 'en' ? 'en' : 'id',
    },
    supabase,
  };
}

/**
 * Enforces both authentication and single-Owner authorization for protected
 * Server Components, Server Actions, and Route Handlers.
 */
export async function requireAuthenticatedOwner(
  existingClient?: SupabaseClient<Database>,
): Promise<AuthenticatedOwnerContext> {
  const supabase = existingClient ?? (await createSupabaseServerClient());

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    throw new AuthenticationRequiredError();
  }

  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('user_id, full_name, role, preferred_language')
    .eq('user_id', user.id)
    .eq('role', 'owner')
    .maybeSingle();

  if (profileError || !profile || profile.role !== 'owner') {
    throw new OwnerAuthorizationError();
  }

  return {
    user,
    profile: {
      userId: profile.user_id,
      fullName: profile.full_name,
      role: 'owner',
      preferredLanguage: profile.preferred_language === 'en' ? 'en' : 'id',
    },
    supabase,
  };
}
