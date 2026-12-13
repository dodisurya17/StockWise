import { z } from 'zod';

export const bootstrapInputSchema = z.object({
  fullName: z
    .string()
    .trim()
    .min(1, 'Full name is required.')
    .max(150, 'Full name must be at most 150 characters.'),
  email: z.string().trim().toLowerCase().email('A valid email address is required.'),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters long.')
    .max(128, 'Password must be at most 128 characters long.')
    .regex(/[a-z]/, 'Password must include at least one lowercase letter.')
    .regex(/[A-Z]/, 'Password must include at least one uppercase letter.')
    .regex(/[0-9]/, 'Password must include at least one digit.'),
  preferredLanguage: z.enum(['id', 'en']).default('id'),
});

export const bootstrapEnvSchema = z.object({
  url: z.string().trim().url('NEXT_PUBLIC_SUPABASE_URL must be a valid URL.'),
  secretKey: z.string().trim().min(1, 'SUPABASE_SECRET_KEY is required for local admin bootstrap.'),
});

/**
 * Parses dotenv key/value pairs without logging secrets and without overwriting
 * variables already exported in the caller's environment.
 */
export function parseEnvFileContent(content) {
  const result = {};
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }

    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    result[key] = value;
  }

  return result;
}

/**
 * Atomically provisions the single StockWise V1 Owner account using an
 * administrative Supabase client.
 *
 * Security invariants enforced:
 * - Refuses to run if any Owner profile already exists in `public.profiles`.
 * - Refuses to run if any Supabase Auth user already exists.
 * - Rolls back the newly created Auth user if inserting `public.profiles` fails.
 * - Never returns or logs the plaintext password or secret key.
 */
export async function bootstrapOwnerAccount(adminClient, rawInput) {
  const input = bootstrapInputSchema.parse(rawInput);

  // 1. Pre-flight check: verify no Owner profile exists yet
  const { count: existingProfileCount, error: profileCheckError } = await adminClient
    .from('profiles')
    .select('user_id', { count: 'exact', head: true });

  if (profileCheckError) {
    throw new Error(`Failed to verify existing Owner profiles: ${profileCheckError.message}`);
  }

  if ((existingProfileCount ?? 0) > 0) {
    throw new Error(
      'An Owner profile already exists. StockWise V1 permits exactly one Owner per installation.',
    );
  }

  // 2. Pre-flight check: verify no Auth users exist yet
  const { data: userList, error: listUsersError } = await adminClient.auth.admin.listUsers({
    page: 1,
    perPage: 2,
  });

  if (listUsersError) {
    throw new Error(`Failed to verify existing Auth users: ${listUsersError.message}`);
  }

  if ((userList?.users?.length ?? 0) > 0) {
    throw new Error(
      'An Auth user already exists in this Supabase project. Resolve existing Auth accounts before bootstrapping a new Owner.',
    );
  }

  // 3. Create Supabase Auth user (email confirmed immediately for single-owner CLI bootstrap)
  const { data: createdUserData, error: createUserError } = await adminClient.auth.admin.createUser(
    {
      email: input.email,
      password: input.password,
      email_confirm: true,
      user_metadata: {
        full_name: input.fullName,
      },
    },
  );

  if (createUserError || !createdUserData?.user?.id) {
    throw new Error(
      `Failed to create Auth user: ${createUserError?.message ?? 'Unknown auth error'}`,
    );
  }

  const userId = createdUserData.user.id;

  // 4. Insert single Owner profile; roll back Auth user on any failure
  const { error: insertProfileError } = await adminClient.from('profiles').insert({
    user_id: userId,
    full_name: input.fullName,
    role: 'owner',
    preferred_language: input.preferredLanguage,
  });

  if (insertProfileError) {
    const { error: rollbackError } = await adminClient.auth.admin.deleteUser(userId);
    const rollbackNote = rollbackError
      ? ` WARNING: compensating Auth user rollback failed (${rollbackError.message}).`
      : ' Compensating rollback removed the created Auth user.';

    throw new Error(
      `Failed to create Owner profile: ${insertProfileError.message}.${rollbackNote}`,
    );
  }

  // 5. Record non-sensitive bootstrap audit log entry (best effort; never stores secrets)
  const { error: auditError } = await adminClient.from('audit_logs').insert({
    actor_id: userId,
    action: 'owner_bootstrapped',
    entity_type: 'profile',
    entity_id: userId,
    details: {
      preferred_language: input.preferredLanguage,
      source: 'admin_bootstrap_cli',
    },
  });

  return {
    userId,
    fullName: input.fullName,
    preferredLanguage: input.preferredLanguage,
    auditRecorded: !auditError,
  };
}
