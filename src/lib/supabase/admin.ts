import 'server-only';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database';
import { getSupabasePublicEnv } from './env';

/**
 * Administrative Supabase client backed by SUPABASE_SECRET_KEY.
 *
 * SECURITY CONTRACT (Master Spec C4 & E1):
 * - MUST ONLY be used by local bootstrap CLI scripts (e.g. `npm run admin:bootstrap`)
 *   or explicitly audited administrative tooling.
 * - NEVER import or invoke in normal application routes, Server Components,
 *   Server Actions, or browser bundles.
 * - NEVER set SUPABASE_SECRET_KEY in Vercel/Netlify runtime environments or NEXT_PUBLIC_*.
 */
export function createSupabaseAdminClient(
  env: Record<string, string | undefined> = process.env,
): SupabaseClient<Database> {
  if (typeof window !== 'undefined') {
    throw new Error('Supabase admin client cannot be instantiated in a browser context.');
  }

  const { url } = getSupabasePublicEnv(env);
  const secretKey = env.SUPABASE_SECRET_KEY?.trim();

  if (!secretKey) {
    throw new Error(
      'SUPABASE_SECRET_KEY is required for local administrative bootstrap operations only.',
    );
  }

  return createClient<Database>(url, secretKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}
