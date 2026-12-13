const LOCAL_ALLOWED_HOST_RE = /^(localhost|127\.0\.0\.1)(:[0-9]{1,5})?$/i;
const DEFAULT_LOCAL_ORIGIN = 'http://127.0.0.1:3000';

function parseCanonicalOrigin(raw: string | undefined): string | null {
  if (!raw) {
    return null;
  }

  const trimmed = raw.trim();
  if (!trimmed || /[\s\u0000-\u001F\u007F]/.test(trimmed)) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function parseHostnameToHttpsOrigin(rawHost: string | undefined): string | null {
  if (!rawHost) {
    return null;
  }

  const trimmed = rawHost.trim();
  if (
    !trimmed ||
    trimmed.includes('://') ||
    trimmed.includes('/') ||
    trimmed.includes('@') ||
    /[\s\u0000-\u001F\u007F]/.test(trimmed)
  ) {
    return null;
  }

  return parseCanonicalOrigin(`https://${trimmed}`);
}

/**
 * Resolves a trusted canonical application origin for security-sensitive auth redirect URLs
 * (such as password recovery links).
 *
 * SECURITY CONTRACT:
 * - Prefers explicitly configured server/app environment URLs (`NEXT_PUBLIC_APP_URL`,
 *   `APP_URL`, `SITE_URL`, or platform-injected deployment URLs).
 * - NEVER trusts arbitrary `x-forwarded-host` or `x-forwarded-proto` request headers,
 *   preventing Host Header Injection / password reset link poisoning.
 * - Allows request `Host` fallback ONLY for strict loopback addresses (`localhost` / `127.0.0.1`).
 */
export function resolveSafeAppOrigin(options?: {
  env?: Record<string, string | undefined>;
  requestHost?: string | null;
}): string {
  const env = options?.env ?? process.env;

  const configured =
    parseCanonicalOrigin(env.NEXT_PUBLIC_APP_URL) ??
    parseCanonicalOrigin(env.APP_URL) ??
    parseCanonicalOrigin(env.SITE_URL) ??
    parseCanonicalOrigin(env.URL) ??
    parseHostnameToHttpsOrigin(env.VERCEL_PROJECT_PRODUCTION_URL) ??
    parseHostnameToHttpsOrigin(env.VERCEL_URL);

  if (configured) {
    return configured;
  }

  const host = options?.requestHost?.trim() ?? '';
  if (host && LOCAL_ALLOWED_HOST_RE.test(host)) {
    return `http://${host.toLowerCase()}`;
  }

  return DEFAULT_LOCAL_ORIGIN;
}
