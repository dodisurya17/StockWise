import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database';

interface JwtAmrEntry {
  method?: unknown;
  timestamp?: unknown;
}

/**
 * Decodes the payload segment of a JWT access token without modifying signature validation.
 * Callers MUST independently verify session authenticity via `supabase.auth.getUser()`
 * before relying on any decoded claims.
 */
export function decodeJwtPayload(
  accessToken: string | null | undefined,
): Record<string, unknown> | null {
  if (!accessToken || typeof accessToken !== 'string') {
    return null;
  }

  const parts = accessToken.split('.');
  if (parts.length !== 3 || !parts[1]) {
    return null;
  }

  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    const json = Buffer.from(padded, 'base64').toString('utf8');
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Checks whether a GoTrue/Supabase Auth JWT access token carries a cryptographic `recovery`
 * Authentication Methods Reference (`amr`) claim (distinguishing PKCE password recovery links
 * from regular password-authenticated sessions).
 */
export function isRecoveryAccessToken(accessToken: string | null | undefined): boolean {
  const payload = decodeJwtPayload(accessToken);
  if (!payload || !Array.isArray(payload.amr)) {
    return false;
  }

  return payload.amr.some((entry) => {
    if (typeof entry === 'string') {
      return entry === 'recovery';
    }
    if (typeof entry === 'object' && entry !== null) {
      return (entry as JwtAmrEntry).method === 'recovery';
    }
    return false;
  });
}

/**
 * Verifies that an already Owner-authenticated Supabase client currently holds an active
 * password-recovery session (`amr` includes `recovery`).
 */
export async function hasVerifiedRecoverySession(
  supabase: SupabaseClient<Database>,
): Promise<boolean> {
  const {
    data: { session },
    error,
  } = await supabase.auth.getSession();

  if (error || !session?.access_token) {
    return false;
  }

  return isRecoveryAccessToken(session.access_token);
}
