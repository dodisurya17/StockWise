import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { expect, test } from '@playwright/test';
import { parseEnvFileContent } from '../../scripts/lib/bootstrap-admin.mjs';

const TEST_OWNER_EMAIL = process.env.E2E_OWNER_EMAIL ?? 'e2e-owner@stockwise.local';
const TEST_OWNER_PASSWORD = process.env.E2E_OWNER_PASSWORD ?? 'StockWiseE2E123';
const TEST_OWNER_NAME = 'E2E Owner';

function getLocalSupabaseAdminConfig() {
  const envPath = resolve(process.cwd(), '.env.local');
  const fileEnv = existsSync(envPath) ? parseEnvFileContent(readFileSync(envPath, 'utf8')) : {};
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? fileEnv.NEXT_PUBLIC_SUPABASE_URL ?? '';
  const publishableKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
    fileEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
    '';
  const secretKey = process.env.SUPABASE_SECRET_KEY ?? fileEnv.SUPABASE_SECRET_KEY ?? '';
  return { url, publishableKey, secretKey };
}

test.describe
  .serial('Milestone 4 Phase 4B - Import Infrastructure & Historical Read-Only Access', () => {
  test.setTimeout(120_000);

  test.beforeAll(async () => {
    const { url, secretKey } = getLocalSupabaseAdminConfig();
    if (!url || !secretKey) return;

    const admin = createClient(url, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const { data: existingProfiles } = await admin.from('profiles').select('user_id').limit(1);
    if (!existingProfiles || existingProfiles.length === 0) {
      const { data: created, error: authErr } = await admin.auth.admin.createUser({
        email: TEST_OWNER_EMAIL,
        password: TEST_OWNER_PASSWORD,
        email_confirm: true,
        user_metadata: { full_name: TEST_OWNER_NAME },
      });
      if (authErr || !created.user) {
        throw new Error(`Failed to bootstrap E2E Owner: ${authErr?.message ?? 'unknown'}`);
      }
      await admin.from('profiles').insert({
        user_id: created.user.id,
        full_name: TEST_OWNER_NAME,
        role: 'owner',
        preferred_language: 'id',
      });
    }

    const { data: settings } = await admin
      .from('business_settings')
      .select('onboarding_completed')
      .eq('id', 1)
      .single();
    if (settings && !settings.onboarding_completed) {
      await admin
        .from('business_settings')
        .update({
          business_name: 'Toko Phase 4B Import E2E',
          default_unit_id: '00000000-0000-4000-8000-000000000101',
          onboarding_step: 5,
          onboarding_completed: true,
          onboarding_completed_at: new Date().toISOString(),
        })
        .eq('id', 1);
    }
  });

  test('rejects unauthenticated requests to Phase 4B import API routes with 401 and no-store', async ({
    request,
  }) => {
    const fakeId = randomUUID();

    const createRes = await request.post('/api/imports/jobs', {
      data: {
        importType: 'products',
        filename: 'anon.csv',
        fileSizeBytes: 128,
        duplicatePolicy: 'reject',
        idempotencyKey: randomUUID(),
      },
    });
    expect(createRes.status()).toBe(401);
    expect(createRes.headers()['cache-control']).toContain('no-store');

    const verifyRes = await request.post(`/api/imports/${fakeId}/verify`);
    expect(verifyRes.status()).toBe(401);
    expect(verifyRes.headers()['cache-control']).toContain('no-store');

    const errorsRes = await request.get(`/api/imports/${fakeId}/errors`);
    expect(errorsRes.status()).toBe(401);
    expect(errorsRes.headers()['cache-control']).toContain('no-store');

    const cleanupRes = await request.post('/api/imports/cleanup');
    expect(cleanupRes.status()).toBe(401);
    expect(cleanupRes.headers()['cache-control']).toContain('no-store');
  });

  test('runs authenticated job reservation + server verification and keeps read-only history visible when import_export is disabled', async ({
    page,
  }, testInfo) => {
    const { url, publishableKey, secretKey } = getLocalSupabaseAdminConfig();
    test.skip(!url || !publishableKey || !secretKey, 'Local Supabase environment is required.');

    if (testInfo.project.name === 'mobile-chromium') {
      await page.setViewportSize({ width: 360, height: 800 });
    }

    const admin = createClient(url, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const ownerClient = createClient(url, publishableKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const { error: signInErr } = await ownerClient.auth.signInWithPassword({
      email: TEST_OWNER_EMAIL,
      password: TEST_OWNER_PASSWORD,
    });
    expect(signInErr).toBeNull();

    // Sign in browser session
    await page.goto('/id/login');
    await page.locator('#login-email').fill(TEST_OWNER_EMAIL);
    await page.locator('#login-password').fill(TEST_OWNER_PASSWORD);
    await page.getByRole('button', { name: 'Masuk' }).click();
    await expect(page).toHaveURL(/\/(id|en)\/dashboard$/);

    const { data: initialFlag } = await admin
      .from('feature_flags')
      .select('enabled')
      .eq('feature_key', 'import_export')
      .single();
    const initiallyEnabled = Boolean(initialFlag?.enabled);

    let createdJobId: string | null = null;
    let uploadedStoragePath: string | null = null;

    try {
      // Enable import_export
      const { error: enableErr } = await ownerClient.rpc('rpc_set_feature_enabled', {
        p_feature_key: 'import_export',
        p_enabled: true,
      });
      expect(enableErr).toBeNull();

      // 1. Reserve job via Next.js authenticated Owner Route Handler
      const csvText =
        'product_name,sku,base_unit,minimum_stock,tracks_expiry\nKopi,SKU-E2E-4B,pcs,5,false\n';
      const csvBytes = Buffer.from(csvText, 'utf8');

      const createRes = await page.request.post('/api/imports/jobs', {
        data: {
          importType: 'products',
          filename: 'phase4b-e2e.csv',
          fileSizeBytes: csvBytes.length,
          duplicatePolicy: 'reject',
          idempotencyKey: randomUUID(),
        },
      });
      expect(createRes.status()).toBe(201);
      expect(createRes.headers()['cache-control']).toContain('no-store');
      const createJson = (await createRes.json()) as {
        ok: boolean;
        data: { jobId: string; storagePath: string; uploadStrategy: string };
      };
      expect(createJson.ok).toBe(true);
      expect(createJson.data.uploadStrategy).toBe('standard');
      createdJobId = createJson.data.jobId;
      uploadedStoragePath = createJson.data.storagePath;

      // 2. Upload directly via authenticated Owner Storage client (no signed URL)
      const uploadRes = await ownerClient.storage
        .from('stockwise-temp')
        .upload(uploadedStoragePath, new Blob([csvBytes], { type: 'text/csv' }), {
          contentType: 'text/csv',
          upsert: false,
        });
      expect(uploadRes.error).toBeNull();

      // 3. Authoritative server-side verification route
      const verifyRes = await page.request.post(`/api/imports/${createdJobId}/verify`);
      expect(verifyRes.status()).toBe(200);
      const verifyJson = (await verifyRes.json()) as {
        ok: boolean;
        data: { status: string; fileSha256: string; fileSizeBytes: number };
      };
      expect(verifyJson.ok).toBe(true);
      expect(verifyJson.data.status).toBe('uploaded');
      expect(verifyJson.data.fileSizeBytes).toBe(csvBytes.length);
      expect(verifyJson.data.fileSha256).toMatch(/^[0-9a-f]{64}$/);

      // 4. Cancel job so import_export can be disabled cleanly while preserving historical record
      const { error: cancelErr } = await ownerClient.rpc('rpc_cancel_or_finalize_import_job', {
        p_import_job_id: createdJobId,
        p_reason: 'e2e historical record test',
      });
      expect(cancelErr).toBeNull();

      // 5. Disable import_export -> verify Owner Decision A.4 read-only history panel beneath banner
      const { error: disableErr } = await ownerClient.rpc('rpc_set_feature_enabled', {
        p_feature_key: 'import_export',
        p_enabled: false,
      });
      expect(disableErr).toBeNull();

      await page.goto('/id/import-export');
      await expect(page.getByTestId('import-export-feature-disabled')).toBeVisible();
      await expect(page.getByTestId('import-export-workspace')).toHaveCount(0);
      await expect(page.getByTestId('import-file-input')).toHaveCount(0);
      await expect(page.getByTestId('import-history-panel')).toBeVisible();
      await expect(page.getByTestId(`import-history-job-${createdJobId}`)).toBeVisible();

      // Expand error history -> hits GET /api/imports/[jobId]/errors while feature is disabled
      await page.getByTestId(`import-history-toggle-${createdJobId}`).click();
      await expect(page.getByTestId(`import-history-details-${createdJobId}`)).toBeVisible();
      await expect(page.getByTestId(`import-history-details-${createdJobId}`)).toContainText(
        'Tidak ada baris error atau dilewati pada pekerjaan impor ini.',
      );

      // Verify POST /api/imports/cleanup works while import_export = false and cleans the cancelled job's temp object
      const cleanupRes = await page.request.post('/api/imports/cleanup', {
        data: { limit: 50 },
      });
      expect(cleanupRes.status()).toBe(200);
      expect(cleanupRes.headers()['cache-control']).toContain('no-store');
      const cleanupJson = (await cleanupRes.json()) as {
        ok: boolean;
        data: { cleanedJobIds: string[]; failedCleanupCount: number };
      };
      expect(cleanupJson.ok).toBe(true);
      expect(cleanupJson.data.cleanedJobIds).toContain(createdJobId);
      expect(cleanupJson.data.failedCleanupCount).toBe(0);

      // Verify zero horizontal overflow (including at 360px mobile viewport)
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(overflow).toBe(false);
    } finally {
      if (uploadedStoragePath) {
        await admin.storage.from('stockwise-temp').remove([uploadedStoragePath]);
      }
      if (createdJobId) {
        await ownerClient.rpc('rpc_cancel_or_finalize_import_job', {
          p_import_job_id: createdJobId,
          p_reason: 'e2e cleanup',
        });
      }
      await ownerClient.rpc('rpc_set_feature_enabled', {
        p_feature_key: 'import_export',
        p_enabled: initiallyEnabled,
      });
    }
  });
});
