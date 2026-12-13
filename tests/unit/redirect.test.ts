import { describe, expect, it } from 'vitest';
import { sanitizeInternalRedirectPath } from '@/lib/security/redirect';

describe('sanitizeInternalRedirectPath', () => {
  it('accepts valid localized internal routes', () => {
    expect(sanitizeInternalRedirectPath('/id/reset-password')).toBe('/id/reset-password');
    expect(sanitizeInternalRedirectPath('/en/dashboard?tab=overview')).toBe(
      '/en/dashboard?tab=overview',
    );
    expect(sanitizeInternalRedirectPath('/reset-password', 'en')).toBe('/en/reset-password');
  });

  it('rejects open redirects and malformed targets', () => {
    expect(sanitizeInternalRedirectPath('https://evil.example/phish')).toBe('/id/reset-password');
    expect(sanitizeInternalRedirectPath('//evil.example/phish')).toBe('/id/reset-password');
    expect(sanitizeInternalRedirectPath('/\\evil.example')).toBe('/id/reset-password');
    expect(sanitizeInternalRedirectPath('/id/unknown-route')).toBe('/id/reset-password');
    expect(sanitizeInternalRedirectPath('javascript:alert(1)')).toBe('/id/reset-password');
    expect(sanitizeInternalRedirectPath(null, 'en')).toBe('/en/reset-password');
  });
});
