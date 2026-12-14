import { z } from 'zod';

const supabasePublicEnvSchema = z.object({
  url: z.string().url('NEXT_PUBLIC_SUPABASE_URL must be a valid URL'),
  publishableKey: z.string().min(1, 'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY is required'),
});

export interface SupabasePublicEnv {
  url: string;
  publishableKey: string;
}

export function isSupabasePublicEnvConfigured(env?: Record<string, string | undefined>): boolean {
  // Access NEXT_PUBLIC_* via direct static property reads when no custom env object is passed
  // so Next.js/Turbopack can statically inline public env values into browser bundles.
  const url = (env ? env.NEXT_PUBLIC_SUPABASE_URL : process.env.NEXT_PUBLIC_SUPABASE_URL)?.trim();
  const publishableKey = (
    env
      ? env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
      : process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
  )?.trim();

  if (!url || !publishableKey) {
    return false;
  }

  return supabasePublicEnvSchema.safeParse({ url, publishableKey }).success;
}

export function getSupabasePublicEnv(env?: Record<string, string | undefined>): SupabasePublicEnv {
  const parsed = supabasePublicEnvSchema.safeParse({
    url: (env ? env.NEXT_PUBLIC_SUPABASE_URL : process.env.NEXT_PUBLIC_SUPABASE_URL)?.trim(),
    publishableKey: (env
      ? env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
      : process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
    )?.trim(),
  });

  if (!parsed.success) {
    throw new Error(
      'Supabase public environment variables are missing or invalid. Configure NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY in .env.local.',
    );
  }

  return parsed.data;
}
