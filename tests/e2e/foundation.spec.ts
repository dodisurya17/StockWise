import { expect, test } from '@playwright/test';

test.describe('Foundation & Owner route protection smoke checks', () => {
  test('redirects unauthenticated root access to default Indonesian login', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveURL(/\/id\/login$/);
    await expect(page.locator('html')).toHaveAttribute('lang', 'id');
    await expect(page.getByRole('button', { name: 'Masuk' })).toBeVisible();
  });

  test('redirects unauthenticated English protected route to English login', async ({ page }) => {
    await page.goto('/en/dashboard');
    await expect(page).toHaveURL(/\/en\/login$/);
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByRole('button', { name: 'Sign In' })).toBeVisible();
  });

  test('health endpoint returns ok without exposing secrets', async ({ request }) => {
    const response = await request.get('/api/health');
    expect(response.status()).toBe(200);

    const payload = (await response.json()) as Record<string, unknown>;
    expect(payload.status).toBe('ok');
    expect(payload.service).toBe('StockWise');
    expect(payload).not.toHaveProperty('SUPABASE_SECRET_KEY');
    expect(payload).not.toHaveProperty('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY');
  });

  test('PKCE /auth/callback endpoint is reachable in production mode and rejects open redirects', async ({
    request,
  }) => {
    const missingCodeResp = await request.get('/auth/callback?next=/id/reset-password', {
      maxRedirects: 0,
    });
    expect(missingCodeResp.status()).toBe(307);
    const missingLocation = missingCodeResp.headers()['location'] ?? '';
    expect(missingLocation).toContain('/id/login?error=auth_callback_missing');
    expect(missingLocation).not.toContain('/id/auth/callback');

    const openRedirectResp = await request.get('/auth/callback?next=//evil.example.com', {
      maxRedirects: 0,
    });
    expect(openRedirectResp.status()).toBe(307);
    const safeLocation = openRedirectResp.headers()['location'] ?? '';
    expect(safeLocation).toContain('/id/login?error=auth_callback_missing');
    expect(safeLocation).not.toContain('evil.example.com');
  });

  test('renders login page without horizontal overflow on 360px mobile viewport', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto('/id/login');

    const hasHorizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(hasHorizontalOverflow).toBe(false);
  });
});
