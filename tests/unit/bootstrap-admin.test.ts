import { describe, expect, it, vi } from 'vitest';
import {
  bootstrapInputSchema,
  bootstrapOwnerAccount,
  parseEnvFileContent,
} from '../../scripts/lib/bootstrap-admin.mjs';

function createMockAdminClient(options?: {
  existingProfileCount?: number;
  existingAuthUsers?: Array<{ id: string }>;
  createUserError?: { message: string } | null;
  insertProfileError?: { message: string } | null;
  deleteUserError?: { message: string } | null;
  auditError?: { message: string } | null;
}) {
  const createdUserId = '99999999-9999-4999-8999-999999999999';
  const deleteUser = vi.fn().mockResolvedValue({
    data: {},
    error: options?.deleteUserError ?? null,
  });
  const createUser = vi.fn().mockResolvedValue({
    data: options?.createUserError ? { user: null } : { user: { id: createdUserId } },
    error: options?.createUserError ?? null,
  });
  const listUsers = vi.fn().mockResolvedValue({
    data: { users: options?.existingAuthUsers ?? [] },
    error: null,
  });
  const insertProfile = vi.fn().mockResolvedValue({
    error: options?.insertProfileError ?? null,
  });
  const insertAudit = vi.fn().mockResolvedValue({
    error: options?.auditError ?? null,
  });

  const from = vi.fn((table: string) => {
    if (table === 'profiles') {
      return {
        select: vi.fn().mockResolvedValue({
          count: options?.existingProfileCount ?? 0,
          error: null,
        }),
        insert: insertProfile,
      };
    }

    if (table === 'audit_logs') {
      return {
        insert: insertAudit,
      };
    }

    throw new Error(`Unexpected table: ${table}`);
  });

  return {
    client: {
      from,
      auth: {
        admin: {
          listUsers,
          createUser,
          deleteUser,
        },
      },
    },
    spies: {
      listUsers,
      createUser,
      deleteUser,
      insertProfile,
      insertAudit,
    },
    createdUserId,
  };
}

describe('admin bootstrap CLI logic', () => {
  it('validates strong password and normalizes email', () => {
    const valid = bootstrapInputSchema.parse({
      fullName: '  Budi Santoso  ',
      email: 'Owner@Example.COM',
      password: 'Password123',
      preferredLanguage: 'id',
    });

    expect(valid.fullName).toBe('Budi Santoso');
    expect(valid.email).toBe('owner@example.com');

    expect(() =>
      bootstrapInputSchema.parse({
        fullName: 'Weak Pass',
        email: 'owner@example.com',
        password: 'weak',
        preferredLanguage: 'id',
      }),
    ).toThrow();
  });

  it('parses .env.local lines safely without stripping valid values', () => {
    const parsed = parseEnvFileContent(
      [
        '# comment',
        'NEXT_PUBLIC_SUPABASE_URL="http://127.0.0.1:54321"',
        "SUPABASE_SECRET_KEY='sb_secret_test_value'",
        'EMPTY_VAR=',
      ].join('\n'),
    );

    expect(parsed).toEqual({
      NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321',
      SUPABASE_SECRET_KEY: 'sb_secret_test_value',
      EMPTY_VAR: '',
    });
  });

  it('creates the single Owner account and records audit log on fresh installation', async () => {
    const { client, spies, createdUserId } = createMockAdminClient();

    const result = await bootstrapOwnerAccount(client, {
      fullName: 'Siti Owner',
      email: 'owner@toko.id',
      password: 'SecurePassword1',
      preferredLanguage: 'id',
    });

    expect(result).toEqual({
      userId: createdUserId,
      fullName: 'Siti Owner',
      preferredLanguage: 'id',
      auditRecorded: true,
    });
    expect(spies.createUser).toHaveBeenCalledOnce();
    expect(spies.insertProfile).toHaveBeenCalledWith({
      user_id: createdUserId,
      full_name: 'Siti Owner',
      role: 'owner',
      preferred_language: 'id',
    });
    expect(spies.insertAudit).toHaveBeenCalledOnce();
    expect(spies.deleteUser).not.toHaveBeenCalled();
  });

  it('refuses bootstrap when an Owner profile already exists', async () => {
    const { client, spies } = createMockAdminClient({ existingProfileCount: 1 });

    await expect(
      bootstrapOwnerAccount(client, {
        fullName: 'Second Owner',
        email: 'second@toko.id',
        password: 'SecurePassword1',
        preferredLanguage: 'id',
      }),
    ).rejects.toThrow(/exactly one Owner/i);

    expect(spies.createUser).not.toHaveBeenCalled();
  });

  it('refuses bootstrap when an Auth user already exists', async () => {
    const { client, spies } = createMockAdminClient({
      existingAuthUsers: [{ id: 'existing-user-id' }],
    });

    await expect(
      bootstrapOwnerAccount(client, {
        fullName: 'Second Auth',
        email: 'second@toko.id',
        password: 'SecurePassword1',
        preferredLanguage: 'id',
      }),
    ).rejects.toThrow(/Auth user already exists/i);

    expect(spies.createUser).not.toHaveBeenCalled();
  });

  it('rolls back newly created Auth user if inserting public.profiles fails', async () => {
    const { client, spies, createdUserId } = createMockAdminClient({
      insertProfileError: { message: 'duplicate key value violates unique constraint' },
    });

    await expect(
      bootstrapOwnerAccount(client, {
        fullName: 'Race Owner',
        email: 'race@toko.id',
        password: 'SecurePassword1',
        preferredLanguage: 'en',
      }),
    ).rejects.toThrow(/Compensating rollback removed the created Auth user/i);

    expect(spies.deleteUser).toHaveBeenCalledWith(createdUserId);
  });
});
