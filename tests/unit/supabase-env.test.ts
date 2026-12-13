import { describe, expect, it, vi } from 'vitest';
import { getSupabasePublicEnv, isSupabasePublicEnvConfigured } from '@/lib/supabase/env';

vi.mock('server-only', () => ({}));

describe('Supabase environment validation and security guards', () => {
  it('reports unconfigured when public environment variables are missing or invalid', () => {
    expect(isSupabasePublicEnvConfigured({})).toBe(false);
    expect(
      isSupabasePublicEnvConfigured({
        NEXT_PUBLIC_SUPABASE_URL: 'not-a-url',
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
      }),
    ).toBe(false);
    expect(
      isSupabasePublicEnvConfigured({
        NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: '   ',
      }),
    ).toBe(false);
  });

  it('parses valid public Supabase environment variables cleanly', () => {
    const env = {
      NEXT_PUBLIC_SUPABASE_URL: '  https://example.supabase.co  ',
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: '  sb_publishable_test_key  ',
    };

    expect(isSupabasePublicEnvConfigured(env)).toBe(true);
    expect(getSupabasePublicEnv(env)).toEqual({
      url: 'https://example.supabase.co',
      publishableKey: 'sb_publishable_test_key',
    });
  });

  it('throws a sanitized error when public config is missing', () => {
    expect(() => getSupabasePublicEnv({})).toThrowError(
      /NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY/,
    );
  });

  it('refuses to instantiate the admin client inside a browser context', async () => {
    const { createSupabaseAdminClient } = await import('@/lib/supabase/admin');

    expect(() =>
      createSupabaseAdminClient({
        NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
        SUPABASE_SECRET_KEY: 'sb_secret_local_only',
      }),
    ).toThrowError(/cannot be instantiated in a browser context/i);
  });
});
