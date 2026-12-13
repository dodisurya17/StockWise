import { describe, expect, it } from 'vitest';
import { resolveSafeAppOrigin } from '@/lib/security/origin';
import { decodeJwtPayload, isRecoveryAccessToken } from '@/lib/security/recovery';
import { appLocaleSchema } from '@/lib/validations/auth';

function makeMockJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.signature`;
}

describe('Security hardening: origin resolution, recovery session AMR, and locale validation', () => {
  describe('resolveSafeAppOrigin', () => {
    it('prefers explicitly configured NEXT_PUBLIC_APP_URL and strips any path/query', () => {
      expect(
        resolveSafeAppOrigin({
          env: { NEXT_PUBLIC_APP_URL: 'https://stockwise.tokoku.id/id/login?foo=1' },
          requestHost: 'evil.attacker.com',
        }),
      ).toBe('https://stockwise.tokoku.id');
    });

    it('ignores untrusted external request Host headers and falls back safely to loopback default', () => {
      expect(
        resolveSafeAppOrigin({
          env: {},
          requestHost: 'evil.attacker.com',
        }),
      ).toBe('http://127.0.0.1:3000');

      expect(
        resolveSafeAppOrigin({
          env: {},
          requestHost: 'localhost:3000@evil.com',
        }),
      ).toBe('http://127.0.0.1:3000');
    });

    it('permits strict local loopback Host header when no canonical env URL is configured', () => {
      expect(
        resolveSafeAppOrigin({
          env: {},
          requestHost: 'localhost:3000',
        }),
      ).toBe('http://localhost:3000');

      expect(
        resolveSafeAppOrigin({
          env: {},
          requestHost: '127.0.0.1:3000',
        }),
      ).toBe('http://127.0.0.1:3000');
    });

    it('rejects malformed or non-http(s) canonical env URLs and credentials in URL', () => {
      expect(
        resolveSafeAppOrigin({
          env: {
            NEXT_PUBLIC_APP_URL: 'javascript:alert(1)',
            APP_URL: 'https://user:pass@evil.com',
          },
          requestHost: 'evil.com',
        }),
      ).toBe('http://127.0.0.1:3000');
    });
  });

  describe('isRecoveryAccessToken', () => {
    it('returns true only when JWT amr contains a recovery method entry', () => {
      const recoveryJwt = makeMockJwt({
        sub: 'user-1',
        amr: [{ method: 'recovery', timestamp: 1734000000 }],
      });
      expect(decodeJwtPayload(recoveryJwt)?.sub).toBe('user-1');
      expect(isRecoveryAccessToken(recoveryJwt)).toBe(true);
    });

    it('returns false for regular password-authenticated sessions (prevents current-password bypass)', () => {
      const passwordJwt = makeMockJwt({
        sub: 'user-1',
        amr: [{ method: 'password', timestamp: 1734000000 }],
      });
      expect(isRecoveryAccessToken(passwordJwt)).toBe(false);
    });

    it('returns false for missing, malformed, or amr-less tokens', () => {
      expect(isRecoveryAccessToken(null)).toBe(false);
      expect(isRecoveryAccessToken('not-a-jwt')).toBe(false);
      expect(isRecoveryAccessToken(makeMockJwt({ sub: 'user-1' }))).toBe(false);
    });
  });

  describe('appLocaleSchema', () => {
    it('accepts only supported locales id and en', () => {
      expect(appLocaleSchema.safeParse('id').success).toBe(true);
      expect(appLocaleSchema.safeParse('en').success).toBe(true);
      expect(appLocaleSchema.safeParse('fr').success).toBe(false);
      expect(appLocaleSchema.safeParse('../evil').success).toBe(false);
      expect(appLocaleSchema.safeParse('').success).toBe(false);
    });
  });
});
