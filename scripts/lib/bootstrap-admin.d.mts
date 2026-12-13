import type { z } from 'zod';

export interface BootstrapInput {
  fullName: string;
  email: string;
  password: string;
  preferredLanguage?: 'id' | 'en';
}

export interface BootstrapResult {
  userId: string;
  fullName: string;
  preferredLanguage: 'id' | 'en';
  auditRecorded: boolean;
}

export interface BootstrapAdminClientLike {
  from: (table: string) => unknown;
  auth: {
    admin: {
      listUsers: (params?: { page?: number; perPage?: number }) => Promise<{
        data: { users?: Array<{ id: string }> } | null;
        error: { message: string } | null;
      }>;
      createUser: (attributes: {
        email: string;
        password: string;
        email_confirm?: boolean;
        user_metadata?: Record<string, unknown>;
      }) => Promise<{
        data: { user: { id: string } | null };
        error: { message: string } | null;
      }>;
      deleteUser: (id: string) => Promise<{
        data: unknown;
        error: { message: string } | null;
      }>;
    };
  };
}

export declare const bootstrapInputSchema: z.ZodType<{
  fullName: string;
  email: string;
  password: string;
  preferredLanguage: 'id' | 'en';
}>;

export declare const bootstrapEnvSchema: z.ZodType<{
  url: string;
  secretKey: string;
}>;

export declare function parseEnvFileContent(content: string): Record<string, string>;

export declare function bootstrapOwnerAccount(
  adminClient: BootstrapAdminClientLike,
  rawInput: BootstrapInput,
): Promise<BootstrapResult>;
