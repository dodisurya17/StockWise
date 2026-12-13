import { z } from 'zod';

const supabasePublicEnvSchema = z.object({
  url: z.string().url('NEXT_PUBLIC_SUPABASE_URL must be a valid URL'),
  publishableKey: z.string().min(1, 'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY is required'),
});

export interface SupabasePublicEnv {
  url: string;
  publishableKey: string;
}

export function isSupabasePublicEnvConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const url = env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const publishableKey = env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim();

  if (!url || !publishableKey) {
    return false;
  }

  return supabasePublicEnvSchema.safeParse({ url, publishableKey }).success;
}

export function getSupabasePublicEnv(
  env: Record<string, string | undefined> = process.env,
): SupabasePublicEnv {
  const parsed = supabasePublicEnvSchema.safeParse({
    url: env.NEXT_PUBLIC_SUPABASE_URL?.trim(),
    publishableKey: env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim(),
  });

  if (!parsed.success) {
    throw new Error(
      'Supabase public environment variables are missing or invalid. Configure NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY in .env.local.',
    );
  }

  return parsed.data;
}
