import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database';

vi.mock('server-only', () => ({}));

import {
  AuthenticationRequiredError,
  OwnerAuthorizationError,
  getAuthenticatedOwner,
  requireAuthenticatedOwner,
} from '@/lib/security/owner';

function createMockServerClient(options: {
  user: { id: string; email?: string } | null;
  profile: {
    user_id: string;
    full_name: string;
    role: string;
    preferred_language: string;
  } | null;
}) {
  const maybeSingle = vi.fn().mockResolvedValue({
    data: options.profile,
    error: null,
  });
  const eqRole = vi.fn().mockReturnValue({ maybeSingle });
  const eqUserId = vi.fn().mockReturnValue({ eq: eqRole });
  const select = vi.fn().mockReturnValue({ eq: eqUserId });

  return {
    auth: {
      getUser: vi.fn().mockResolvedValue({
        data: { user: options.user },
        error: null,
      }),
    },
    from: vi.fn().mockReturnValue({ select }),
  } as unknown as SupabaseClient<Database>;
}

describe('Owner server-side authorization helpers', () => {
  it('returns null and throws 401 when unauthenticated', async () => {
    const client = createMockServerClient({ user: null, profile: null });

    await expect(getAuthenticatedOwner(client)).resolves.toBeNull();
    await expect(requireAuthenticatedOwner(client)).rejects.toBeInstanceOf(
      AuthenticationRequiredError,
    );
  });

  it('returns null and throws 403 when authenticated user is not the Owner', async () => {
    const client = createMockServerClient({
      user: { id: 'user-non-owner', email: 'other@example.com' },
      profile: null,
    });

    await expect(getAuthenticatedOwner(client)).resolves.toBeNull();
    await expect(requireAuthenticatedOwner(client)).rejects.toBeInstanceOf(OwnerAuthorizationError);
  });

  it('returns authenticated Owner context when auth.uid matches Owner profile', async () => {
    const client = createMockServerClient({
      user: { id: 'owner-uuid-1', email: 'owner@toko.id' },
      profile: {
        user_id: 'owner-uuid-1',
        full_name: 'Pemilik Toko',
        role: 'owner',
        preferred_language: 'id',
      },
    });

    const context = await requireAuthenticatedOwner(client);
    expect(context.user.id).toBe('owner-uuid-1');
    expect(context.profile).toEqual({
      userId: 'owner-uuid-1',
      fullName: 'Pemilik Toko',
      role: 'owner',
      preferredLanguage: 'id',
    });
  });
});
