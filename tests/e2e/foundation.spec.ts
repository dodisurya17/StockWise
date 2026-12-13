import { expect, test } from '@playwright/test';

test.describe('Milestone 0 foundation smoke checks', () => {
  test('redirects root to default Indonesian locale dashboard', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveURL(/\/id\/dashboard$/);
    await expect(page.locator('html')).toHaveAttribute('lang', 'id');
    await expect(page.getByRole('heading', { level: 1, name: 'Dasbor' })).toBeVisible();
  });

  test('serves English locale route cleanly', async ({ page }) => {
    await page.goto('/en/dashboard');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible();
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

  test('renders without horizontal overflow on 360px mobile viewport', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto('/id/dashboard');

    const hasHorizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(hasHorizontalOverflow).toBe(false);
  });
});
