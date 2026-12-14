// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseEnvFileContent } from '../../scripts/lib/bootstrap-admin.mjs';

vi.mock('server-only', () => ({}));

import { runImportStorageCleanup } from '../../src/lib/import-export/cleanup';
import {
  STOCKWISE_IMPORT_UUIDV5_NAMESPACE,
  computeOpeningStockGroupIdempotencyKey,
  computeUuidV5,
} from '../../src/lib/import-export/idempotency';

/**
 * M4 Phase 4B — Live local Supabase Storage (standard authenticated upload + TUS resumable
 * upload + post-verify overwrite rejection + Backup/Restore path compatibility) and
 * Concurrency Race verification (feature-flag disable vs job creation; concurrent lease start).
 *
 * Strictly local-only (`127.0.0.1` / `localhost`); skipped if local env is not configured.
 */

function loadLocalConfig() {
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

const { url, publishableKey, secretKey } = loadLocalConfig();
const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(url);
const configured = Boolean(url && publishableKey && secretKey && isLocal);

const OWNER_EMAIL = process.env.E2E_OWNER_EMAIL ?? 'e2e-owner@stockwise.local';
const OWNER_PASSWORD = process.env.E2E_OWNER_PASSWORD ?? 'StockWiseE2E123';

function encodeTusMetadata(entries: Record<string, string>): string {
  return Object.entries(entries)
    .map(([key, value]) => `${key} ${Buffer.from(value, 'utf8').toString('base64')}`)
    .join(',');
}

describe.skipIf(!configured)(
  'M4 Phase 4B — Live Local Storage (Standard + TUS + Backup Compat) & Concurrency',
  () => {
    let admin: SupabaseClient;
    let ownerClient: SupabaseClient;
    let ownerAccessToken = '';
    const cleanupStoragePaths: string[] = [];
    const createdJobIds: string[] = [];

    beforeAll(async () => {
      admin = createClient(url, secretKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });

      const { data: existingProfiles } = await admin
        .from('profiles')
        .select('user_id')
        .eq('role', 'owner')
        .limit(1);

      if (!existingProfiles || existingProfiles.length === 0) {
        const { data: created, error: authErr } = await admin.auth.admin.createUser({
          email: OWNER_EMAIL,
          password: OWNER_PASSWORD,
          email_confirm: true,
          user_metadata: { full_name: 'Phase 4B Owner' },
        });
        if (authErr || !created.user) {
          throw new Error(`Failed to create local Owner: ${authErr?.message ?? 'unknown'}`);
        }
        const { error: profErr } = await admin.from('profiles').insert({
          user_id: created.user.id,
          full_name: 'Phase 4B Owner',
          role: 'owner',
          preferred_language: 'id',
        });
        if (profErr) {
          throw new Error(`Failed to insert Owner profile: ${profErr.message}`);
        }
      }

      ownerClient = createClient(url, publishableKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });

      const { data: signInData, error: signInErr } = await ownerClient.auth.signInWithPassword({
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
      });
      if (signInErr || !signInData.session) {
        throw new Error(`Owner sign-in failed: ${signInErr?.message ?? 'no session'}`);
      }
      ownerAccessToken = signInData.session.access_token;

      // Enable import_export via authoritative Owner RPC
      const { error: flagErr } = await ownerClient.rpc('rpc_set_feature_enabled', {
        p_feature_key: 'import_export',
        p_enabled: true,
      });
      if (flagErr) {
        throw new Error(`Failed to enable import_export: ${flagErr.message}`);
      }
    });

    afterAll(async () => {
      if (cleanupStoragePaths.length > 0) {
        await admin.storage.from('stockwise-temp').remove(cleanupStoragePaths);
      }
      for (const jobId of createdJobIds) {
        await ownerClient.rpc('rpc_cancel_or_finalize_import_job', {
          p_import_job_id: jobId,
          p_reason: 'integration test cleanup',
        });
      }
    });

    it('supports standard authenticated upload, blocks unreserved paths, and blocks overwrite after verification', async () => {
      const csvText =
        'product_name,sku,base_unit,minimum_stock,tracks_expiry\nKopi,SKU-S1,pcs,5,false\n';
      const csvBytes = new TextEncoder().encode(csvText);
      const sha256 = createHash('sha256').update(csvBytes).digest('hex');

      // 1. Unreserved path under imports/ must be rejected by RLS
      const unreservedPath = `imports/${randomUUID()}/${randomUUID()}.csv`;
      const unreservedRes = await ownerClient.storage
        .from('stockwise-temp')
        .upload(unreservedPath, new Blob([csvBytes], { type: 'text/csv' }), {
          contentType: 'text/csv',
          upsert: false,
        });
      expect(unreservedRes.error).not.toBeNull();

      // 2. Reserve job via authoritative RPC -> upload via authenticated Owner client
      const { data: jobData, error: jobErr } = await ownerClient.rpc('rpc_create_import_job', {
        p_import_type: 'products',
        p_file_format: 'csv',
        p_original_filename: 'standard-upload.csv',
        p_file_size_bytes: csvBytes.length,
        p_duplicate_policy: 'reject',
        p_idempotency_key: randomUUID(),
      });
      expect(jobErr).toBeNull();
      const jobId = String((jobData as Record<string, unknown>).job_id);
      const storagePath = String((jobData as Record<string, unknown>).storage_path);
      createdJobIds.push(jobId);
      cleanupStoragePaths.push(storagePath);

      const uploadRes = await ownerClient.storage
        .from('stockwise-temp')
        .upload(storagePath, new Blob([csvBytes], { type: 'text/csv' }), {
          contentType: 'text/csv',
          upsert: false,
        });
      expect(uploadRes.error).toBeNull();

      // 3. Verify source -> further overwrite attempts MUST be denied by RLS
      const { error: verifyErr } = await ownerClient.rpc('rpc_mark_import_source_verified', {
        p_import_job_id: jobId,
        p_file_size_bytes: csvBytes.length,
        p_file_sha256: sha256,
      });
      expect(verifyErr).toBeNull();

      const overwriteRes = await ownerClient.storage
        .from('stockwise-temp')
        .upload(storagePath, new Blob([csvBytes], { type: 'text/csv' }), {
          contentType: 'text/csv',
          upsert: true,
        });
      expect(overwriteRes.error).not.toBeNull();

      const updateRes = await ownerClient.storage
        .from('stockwise-temp')
        .update(storagePath, new Blob([csvBytes], { type: 'text/csv' }), {
          contentType: 'text/csv',
        });
      expect(updateRes.error).not.toBeNull();
    });

    it('supports authenticated TUS resumable POST + multi-chunk PATCH and denies overwrite after verification', async () => {
      const chunk1 = new TextEncoder().encode(
        'product_name,sku,base_unit,minimum_stock,tracks_expiry\n',
      );
      const chunk2 = new TextEncoder().encode(
        'Teh,SKU-TUS-1,pcs,10,false\nGula,SKU-TUS-2,kg,2,false\n',
      );
      const fullBytes = Buffer.concat([Buffer.from(chunk1), Buffer.from(chunk2)]);
      const sha256 = createHash('sha256').update(fullBytes).digest('hex');

      const { data: jobData, error: jobErr } = await ownerClient.rpc('rpc_create_import_job', {
        p_import_type: 'products',
        p_file_format: 'csv',
        p_original_filename: 'tus-upload.csv',
        p_file_size_bytes: fullBytes.length,
        p_duplicate_policy: 'reject',
        p_idempotency_key: randomUUID(),
      });
      expect(jobErr).toBeNull();
      const jobId = String((jobData as Record<string, unknown>).job_id);
      const storagePath = String((jobData as Record<string, unknown>).storage_path);
      createdJobIds.push(jobId);
      cleanupStoragePaths.push(storagePath);

      const tusEndpoint = `${url}/storage/v1/upload/resumable`;

      // TUS Creation (POST)
      const createRes = await fetch(tusEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerAccessToken}`,
          apikey: publishableKey,
          'Tus-Resumable': '1.0.0',
          'Upload-Length': String(fullBytes.length),
          'Upload-Metadata': encodeTusMetadata({
            bucketName: 'stockwise-temp',
            objectName: storagePath,
            contentType: 'text/csv',
          }),
        },
      });
      expect(createRes.status).toBe(201);
      const uploadLocation = createRes.headers.get('location');
      expect(uploadLocation).toBeTruthy();

      const resolvedLocation = uploadLocation!.startsWith('http')
        ? uploadLocation!
        : new URL(uploadLocation!, url).toString();

      // TUS Chunk 1 (PATCH offset 0)
      const patch1 = await fetch(resolvedLocation, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerAccessToken}`,
          apikey: publishableKey,
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': '0',
          'Content-Type': 'application/offset+octet-stream',
        },
        body: chunk1,
      });
      expect(patch1.status).toBe(204);
      expect(patch1.headers.get('upload-offset')).toBe(String(chunk1.length));

      // TUS Chunk 2 (PATCH offset chunk1.length)
      const patch2 = await fetch(resolvedLocation, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerAccessToken}`,
          apikey: publishableKey,
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': String(chunk1.length),
          'Content-Type': 'application/offset+octet-stream',
        },
        body: chunk2,
      });
      expect(patch2.status).toBe(204);
      expect(patch2.headers.get('upload-offset')).toBe(String(fullBytes.length));

      // Verify uploaded content matches byte-for-byte
      const { data: downloaded, error: dlErr } = await ownerClient.storage
        .from('stockwise-temp')
        .download(storagePath);
      expect(dlErr).toBeNull();
      const downloadedBuf = Buffer.from(await downloaded!.arrayBuffer());
      expect(downloadedBuf.equals(fullBytes)).toBe(true);

      // Mark verified -> subsequent TUS POST with x-upsert or standard overwrite must be rejected
      const { error: verifyErr } = await ownerClient.rpc('rpc_mark_import_source_verified', {
        p_import_job_id: jobId,
        p_file_size_bytes: fullBytes.length,
        p_file_sha256: sha256,
      });
      expect(verifyErr).toBeNull();

      const postVerifyTus = await fetch(tusEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerAccessToken}`,
          apikey: publishableKey,
          'x-upsert': 'true',
          'Tus-Resumable': '1.0.0',
          'Upload-Length': String(fullBytes.length),
          'Upload-Metadata': encodeTusMetadata({
            bucketName: 'stockwise-temp',
            objectName: storagePath,
            contentType: 'text/csv',
          }),
        },
      });
      expect(postVerifyTus.ok).toBe(false);
    });

    it('preserves backups/ and restores/ paths on shared stockwise-temp bucket', async () => {
      // Minimal valid ZIP EOCD bytes (22 bytes)
      const emptyZip = new Uint8Array([
        0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      ]);
      const backupPath = `backups/phase4b-compat-${randomUUID()}.zip`;
      const restorePath = `restores/phase4b-compat-${randomUUID()}.zip`;
      cleanupStoragePaths.push(backupPath, restorePath);

      const backupUpload = await ownerClient.storage
        .from('stockwise-temp')
        .upload(backupPath, new Blob([emptyZip], { type: 'application/zip' }), {
          contentType: 'application/zip',
          upsert: false,
        });
      expect(backupUpload.error).toBeNull();

      const restoreUpload = await ownerClient.storage
        .from('stockwise-temp')
        .upload(restorePath, new Blob([emptyZip], { type: 'application/zip' }), {
          contentType: 'application/zip',
          upsert: false,
        });
      expect(restoreUpload.error).toBeNull();
    });

    it('serializes concurrent rpc_create_import_job vs rpc_set_feature_enabled(false) without deadlock or TOCTOU', async () => {
      // Cancel all existing open jobs first so disable is eligible
      for (const jobId of createdJobIds) {
        await ownerClient.rpc('rpc_cancel_or_finalize_import_job', {
          p_import_job_id: jobId,
          p_reason: 'pre-race cleanup',
        });
      }

      const [createRes, disableRes] = await Promise.all([
        ownerClient.rpc('rpc_create_import_job', {
          p_import_type: 'products',
          p_file_format: 'csv',
          p_original_filename: 'race.csv',
          p_file_size_bytes: 256,
          p_duplicate_policy: 'reject',
          p_idempotency_key: randomUUID(),
        }),
        ownerClient.rpc('rpc_set_feature_enabled', {
          p_feature_key: 'import_export',
          p_enabled: false,
        }),
      ]);

      // Neither call may hit a deadlock (40P01)
      expect(createRes.error?.code).not.toBe('40P01');
      expect(disableRes.error?.code).not.toBe('40P01');

      // Strictly mutually exclusive: NEVER both succeed!
      const createOk = createRes.error === null;
      const disableOk = disableRes.error === null;
      expect(createOk && disableOk).toBe(false);
      expect(createOk || disableOk).toBe(true);

      if (createOk) {
        const createdId = String((createRes.data as Record<string, unknown>).job_id);
        createdJobIds.push(createdId);
        // Disable must have been rejected with 23514 dependency block
        expect(disableRes.error?.code).toBe('23514');
      } else {
        // Create must have been rejected with 23514 feature disabled
        expect(createRes.error?.code).toBe('23514');
        // Re-enable for clean post-state
        await ownerClient.rpc('rpc_set_feature_enabled', {
          p_feature_key: 'import_export',
          p_enabled: true,
        });
      }
    });

    it('serializes concurrent rpc_start_import_processing lease acquisition (exactly one winner, one IMPORT_LEASE_ACTIVE)', async () => {
      const { data: jobData, error: jobErr } = await ownerClient.rpc('rpc_create_import_job', {
        p_import_type: 'opening_stock',
        p_file_format: 'csv',
        p_original_filename: 'lease-race.csv',
        p_file_size_bytes: 128,
        p_duplicate_policy: 'reject',
        p_idempotency_key: randomUUID(),
      });
      expect(jobErr).toBeNull();
      const jobId = String((jobData as Record<string, unknown>).job_id);
      createdJobIds.push(jobId);

      // Verify source then simulate validated status (Phase 4C/4D validation workers fail closed in 4B)
      const { error: verErr } = await ownerClient.rpc('rpc_mark_import_source_verified', {
        p_import_job_id: jobId,
        p_file_size_bytes: 128,
        p_file_sha256: 'b'.repeat(64),
      });
      expect(verErr).toBeNull();

      const { error: simErr } = await admin
        .from('import_jobs')
        .update({
          status: 'validated',
          total_rows: 2,
          valid_rows: 2,
          invalid_rows: 0,
          validated_at: new Date().toISOString(),
        })
        .eq('id', jobId);
      expect(simErr).toBeNull();

      const [r1, r2] = await Promise.all([
        ownerClient.rpc('rpc_start_import_processing', { p_import_job_id: jobId }),
        ownerClient.rpc('rpc_start_import_processing', { p_import_job_id: jobId }),
      ]);

      expect(r1.error?.code).not.toBe('40P01');
      expect(r2.error?.code).not.toBe('40P01');

      const ok1 = r1.error === null;
      const ok2 = r2.error === null;
      expect(ok1 !== ok2).toBe(true);

      const winner = ok1 ? r1 : r2;
      const loser = ok1 ? r2 : r1;
      expect((winner.data as Record<string, unknown>).lease_token).toMatch(/^[0-9a-f-]{36}$/i);
      expect(loser.error?.code).toBe('55P03');
      expect(loser.error?.details).toContain('stockwise_code=IMPORT_LEASE_ACTIVE');

      // Heartbeat with winner token succeeds; wrong token rejected with 23514 IMPORT_LEASE_INVALID
      const leaseToken = String((winner.data as Record<string, unknown>).lease_token);
      const hbOk = await ownerClient.rpc('rpc_heartbeat_import_lease', {
        p_import_job_id: jobId,
        p_lease_token: leaseToken,
      });
      expect(hbOk.error).toBeNull();

      const hbBad = await ownerClient.rpc('rpc_heartbeat_import_lease', {
        p_import_job_id: jobId,
        p_lease_token: randomUUID(),
      });
      expect(hbBad.error?.code).toBe('23514');
      expect(hbBad.error?.details).toContain('stockwise_code=IMPORT_LEASE_INVALID');

      // Stale/wrong lease token is rejected on commit with 23514 IMPORT_LEASE_INVALID
      const badCommitRes = await ownerClient.rpc('rpc_commit_import_chunk', {
        p_import_job_id: jobId,
        p_lease_token: randomUUID(),
      });
      expect(badCommitRes.error?.code).toBe('23514');
      expect(badCommitRes.error?.details).toContain('stockwise_code=IMPORT_LEASE_INVALID');
    });

    it('denies live Storage HTTP upload & TUS for cancelled jobs and failed-verification jobs, and blocks processing them', async () => {
      const sampleCsv = new TextEncoder().encode(
        'product_name,sku,base_unit,minimum_stock,tracks_expiry\nGaram,SKU-C1,pcs,1,false\n',
      );
      const tusEndpoint = `${url}/storage/v1/upload/resumable`;

      // A. Cancelled import job -> Storage standard upload & TUS MUST be denied
      const { data: cancelJobData, error: cancelJobErr } = await ownerClient.rpc(
        'rpc_create_import_job',
        {
          p_import_type: 'products',
          p_file_format: 'csv',
          p_original_filename: 'will-cancel.csv',
          p_file_size_bytes: sampleCsv.length,
          p_duplicate_policy: 'reject',
          p_idempotency_key: randomUUID(),
        },
      );
      expect(cancelJobErr).toBeNull();
      const cancelJobId = String((cancelJobData as Record<string, unknown>).job_id);
      const cancelPath = String((cancelJobData as Record<string, unknown>).storage_path);
      createdJobIds.push(cancelJobId);
      cleanupStoragePaths.push(cancelPath);

      const { error: cancelRpcErr } = await ownerClient.rpc('rpc_cancel_or_finalize_import_job', {
        p_import_job_id: cancelJobId,
        p_reason: 'cancelled before upload',
      });
      expect(cancelRpcErr).toBeNull();

      const cancelledUpload = await ownerClient.storage
        .from('stockwise-temp')
        .upload(cancelPath, new Blob([sampleCsv], { type: 'text/csv' }), {
          contentType: 'text/csv',
          upsert: false,
        });
      expect(cancelledUpload.error).not.toBeNull();

      const cancelledTus = await fetch(tusEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerAccessToken}`,
          apikey: publishableKey,
          'Tus-Resumable': '1.0.0',
          'Upload-Length': String(sampleCsv.length),
          'Upload-Metadata': encodeTusMetadata({
            bucketName: 'stockwise-temp',
            objectName: cancelPath,
            contentType: 'text/csv',
          }),
        },
      });
      expect(cancelledTus.ok).toBe(false);

      // Cancelled job cannot accept staged rows or start processing
      const cancelledStage = await ownerClient.rpc('rpc_stage_import_rows', {
        p_import_job_id: cancelJobId,
        p_rows: [{ row_number: 1, raw_payload: { sku: 'SKU-C1' } }],
      });
      expect(cancelledStage.error?.code).toBe('23514');

      // B. Failed source verification -> closes upload path & cannot be staged or processed
      const { data: failJobData, error: failJobErr } = await ownerClient.rpc(
        'rpc_create_import_job',
        {
          p_import_type: 'products',
          p_file_format: 'csv',
          p_original_filename: 'will-fail-verify.csv',
          p_file_size_bytes: sampleCsv.length,
          p_duplicate_policy: 'reject',
          p_idempotency_key: randomUUID(),
        },
      );
      expect(failJobErr).toBeNull();
      const failJobId = String((failJobData as Record<string, unknown>).job_id);
      const failPath = String((failJobData as Record<string, unknown>).storage_path);
      createdJobIds.push(failJobId);
      cleanupStoragePaths.push(failPath);

      const { error: failVerifyErr } = await ownerClient.rpc(
        'rpc_fail_import_source_verification',
        {
          p_import_job_id: failJobId,
          p_error_code: 'SOURCE_CSV_BINARY_CONTENT',
          p_error_details: { reason: 'csv_binary_content' },
        },
      );
      expect(failVerifyErr).toBeNull();

      const failedUpload = await ownerClient.storage
        .from('stockwise-temp')
        .upload(failPath, new Blob([sampleCsv], { type: 'text/csv' }), {
          contentType: 'text/csv',
          upsert: false,
        });
      expect(failedUpload.error).not.toBeNull();

      const failedStage = await ownerClient.rpc('rpc_stage_import_rows', {
        p_import_job_id: failJobId,
        p_rows: [{ row_number: 1, raw_payload: { sku: 'SKU-F1' } }],
      });
      expect(failedStage.error?.code).toBe('23514');

      const failedStart = await ownerClient.rpc('rpc_start_import_processing', {
        p_import_job_id: failJobId,
      });
      expect(failedStart.error?.code).toBe('23514');
    });

    it('denies live Storage HTTP imports/ upload & TUS when import_export is disabled while keeping backups/ writable', async () => {
      const sampleCsv = new TextEncoder().encode(
        'product_name,sku,base_unit,minimum_stock,tracks_expiry\nMinyak,SKU-D1,pcs,1,false\n',
      );
      const emptyZip = new Uint8Array([
        0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      ]);
      const tusEndpoint = `${url}/storage/v1/upload/resumable`;

      const { data: jobData, error: jobErr } = await ownerClient.rpc('rpc_create_import_job', {
        p_import_type: 'products',
        p_file_format: 'csv',
        p_original_filename: 'flag-disabled-check.csv',
        p_file_size_bytes: sampleCsv.length,
        p_duplicate_policy: 'reject',
        p_idempotency_key: randomUUID(),
      });
      expect(jobErr).toBeNull();
      const jobId = String((jobData as Record<string, unknown>).job_id);
      const storagePath = String((jobData as Record<string, unknown>).storage_path);
      createdJobIds.push(jobId);
      cleanupStoragePaths.push(storagePath);

      try {
        // Flip import_export = false directly via local admin to test Storage RLS independently
        const { error: flipErr } = await admin
          .from('feature_flags')
          .update({ enabled: false })
          .eq('feature_key', 'import_export');
        expect(flipErr).toBeNull();

        const deniedStd = await ownerClient.storage
          .from('stockwise-temp')
          .upload(storagePath, new Blob([sampleCsv], { type: 'text/csv' }), {
            contentType: 'text/csv',
            upsert: false,
          });
        expect(deniedStd.error).not.toBeNull();

        const deniedTus = await fetch(tusEndpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerAccessToken}`,
            apikey: publishableKey,
            'Tus-Resumable': '1.0.0',
            'Upload-Length': String(sampleCsv.length),
            'Upload-Metadata': encodeTusMetadata({
              bucketName: 'stockwise-temp',
              objectName: storagePath,
              contentType: 'text/csv',
            }),
          },
        });
        expect(deniedTus.ok).toBe(false);

        // Backup path remains writable when import_export is disabled
        const backupPath = `backups/disabled-flag-${randomUUID()}.zip`;
        cleanupStoragePaths.push(backupPath);
        const backupRes = await ownerClient.storage
          .from('stockwise-temp')
          .upload(backupPath, new Blob([emptyZip], { type: 'application/zip' }), {
            contentType: 'application/zip',
            upsert: false,
          });
        expect(backupRes.error).toBeNull();
      } finally {
        await admin
          .from('feature_flags')
          .update({ enabled: true })
          .eq('feature_key', 'import_export');
      }
    });

    it('denies live Storage HTTP imports/ upload & TUS during active maintenance while preserving backups/ & restores/', async () => {
      const sampleCsv = new TextEncoder().encode(
        'product_name,sku,base_unit,minimum_stock,tracks_expiry\nBeras,SKU-M1,kg,1,false\n',
      );
      const emptyZip = new Uint8Array([
        0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      ]);
      const tusEndpoint = `${url}/storage/v1/upload/resumable`;

      const { data: jobData, error: jobErr } = await ownerClient.rpc('rpc_create_import_job', {
        p_import_type: 'products',
        p_file_format: 'csv',
        p_original_filename: 'maintenance-check.csv',
        p_file_size_bytes: sampleCsv.length,
        p_duplicate_policy: 'reject',
        p_idempotency_key: randomUUID(),
      });
      expect(jobErr).toBeNull();
      const jobId = String((jobData as Record<string, unknown>).job_id);
      const storagePath = String((jobData as Record<string, unknown>).storage_path);
      createdJobIds.push(jobId);
      cleanupStoragePaths.push(storagePath);

      const { data: ownerProf } = await admin
        .from('profiles')
        .select('user_id')
        .eq('role', 'owner')
        .limit(1)
        .single();
      const ownerId = ownerProf!.user_id;

      const setMaintenanceSql = (active: boolean) =>
        active
          ? `UPDATE private.system_operations SET state='active', operation_id=gen_random_uuid(), operation_type='backup', owner_id='${ownerId}', fencing_token=fencing_token+1, started_at=now(), heartbeat_at=now(), lease_expires_at=now()+interval '5 minutes' WHERE id=1;`
          : `UPDATE private.system_operations SET state='idle', operation_id=NULL, operation_type=NULL, owner_id=NULL, started_at=NULL, heartbeat_at=NULL, lease_expires_at=NULL WHERE id=1;`;

      try {
        execFileSync(
          'docker',
          [
            'exec',
            process.env.STOCKWISE_DB_CONTAINER ?? 'supabase_db_StockWise',
            'psql',
            '-U',
            'postgres',
            '-d',
            'postgres',
            '-v',
            'ON_ERROR_STOP=1',
            '-c',
            setMaintenanceSql(true),
          ],
          { stdio: 'pipe' },
        );

        // Standard upload to reserved imports/ path MUST be denied during maintenance
        const deniedStd = await ownerClient.storage
          .from('stockwise-temp')
          .upload(storagePath, new Blob([sampleCsv], { type: 'text/csv' }), {
            contentType: 'text/csv',
            upsert: false,
          });
        expect(deniedStd.error).not.toBeNull();

        // TUS resumable POST to reserved imports/ path MUST be denied during maintenance
        const deniedTus = await fetch(tusEndpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerAccessToken}`,
            apikey: publishableKey,
            'Tus-Resumable': '1.0.0',
            'Upload-Length': String(sampleCsv.length),
            'Upload-Metadata': encodeTusMetadata({
              bucketName: 'stockwise-temp',
              objectName: storagePath,
              contentType: 'text/csv',
            }),
          },
        });
        expect(deniedTus.ok).toBe(false);

        // Backups & restores paths MUST remain writable during active maintenance
        const maintBackupPath = `backups/maint-active-${randomUUID()}.zip`;
        const maintRestorePath = `restores/maint-active-${randomUUID()}.zip`;
        cleanupStoragePaths.push(maintBackupPath, maintRestorePath);

        const maintBackupRes = await ownerClient.storage
          .from('stockwise-temp')
          .upload(maintBackupPath, new Blob([emptyZip], { type: 'application/zip' }), {
            contentType: 'application/zip',
            upsert: false,
          });
        expect(maintBackupRes.error).toBeNull();

        const maintRestoreRes = await ownerClient.storage
          .from('stockwise-temp')
          .upload(maintRestorePath, new Blob([emptyZip], { type: 'application/zip' }), {
            contentType: 'application/zip',
            upsert: false,
          });
        expect(maintRestoreRes.error).toBeNull();
      } finally {
        execFileSync(
          'docker',
          [
            'exec',
            process.env.STOCKWISE_DB_CONTAINER ?? 'supabase_db_StockWise',
            'psql',
            '-U',
            'postgres',
            '-d',
            'postgres',
            '-v',
            'ON_ERROR_STOP=1',
            '-c',
            setMaintenanceSql(false),
          ],
          { stdio: 'pipe' },
        );
      }
    });

    it('rejects live Storage HTTP standard upload, TUS POST, upsert, and mid-flight TUS PATCH after job becomes verified or expired', async () => {
      const chunk1 = new TextEncoder().encode(
        'product_name,sku,base_unit,minimum_stock,tracks_expiry\n',
      );
      const chunk2 = new TextEncoder().encode('Kopi,SKU-MID-1,pcs,1,false\n');
      const fullBytes = Buffer.concat([Buffer.from(chunk1), Buffer.from(chunk2)]);
      const sha256 = createHash('sha256').update(fullBytes).digest('hex');
      const tusEndpoint = `${url}/storage/v1/upload/resumable`;

      // --- A. VERIFIED job: start mid-flight TUS session, verify job, then assert PATCH + replay + upsert fail ---
      const { data: verJobData, error: verJobErr } = await ownerClient.rpc(
        'rpc_create_import_job',
        {
          p_import_type: 'products',
          p_file_format: 'csv',
          p_original_filename: 'midflight-verified.csv',
          p_file_size_bytes: fullBytes.length,
          p_duplicate_policy: 'reject',
          p_idempotency_key: randomUUID(),
        },
      );
      expect(verJobErr).toBeNull();
      const verJobId = String((verJobData as Record<string, unknown>).job_id);
      const verPath = String((verJobData as Record<string, unknown>).storage_path);
      createdJobIds.push(verJobId);
      cleanupStoragePaths.push(verPath);

      const verTusCreate = await fetch(tusEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerAccessToken}`,
          apikey: publishableKey,
          'Tus-Resumable': '1.0.0',
          'Upload-Length': String(fullBytes.length),
          'Upload-Metadata': encodeTusMetadata({
            bucketName: 'stockwise-temp',
            objectName: verPath,
            contentType: 'text/csv',
          }),
        },
      });
      expect(verTusCreate.status).toBe(201);
      const verLocationRaw = verTusCreate.headers.get('location')!;
      const verLocation = verLocationRaw.startsWith('http')
        ? verLocationRaw
        : new URL(verLocationRaw, url).toString();

      // Chunk 1 succeeds while job is still unverified
      const verPatch1 = await fetch(verLocation, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerAccessToken}`,
          apikey: publishableKey,
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': '0',
          'Content-Type': 'application/offset+octet-stream',
        },
        body: chunk1,
      });
      expect(verPatch1.status).toBe(204);

      // Transition job to verified
      const { error: markVerErr } = await ownerClient.rpc('rpc_mark_import_source_verified', {
        p_import_job_id: verJobId,
        p_file_size_bytes: fullBytes.length,
        p_file_sha256: sha256,
      });
      expect(markVerErr).toBeNull();

      // Mid-flight TUS PATCH chunk 2 on the EXISTING resumable session MUST fail
      const verPatch2 = await fetch(verLocation, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerAccessToken}`,
          apikey: publishableKey,
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': String(chunk1.length),
          'Content-Type': 'application/offset+octet-stream',
        },
        body: chunk2,
      });
      expect(verPatch2.ok).toBe(false);

      // Standard upload (upsert: false & upsert: true) and new TUS POST (with & without x-upsert) MUST fail
      const verStdFalse = await ownerClient.storage
        .from('stockwise-temp')
        .upload(verPath, new Blob([fullBytes], { type: 'text/csv' }), {
          contentType: 'text/csv',
          upsert: false,
        });
      expect(verStdFalse.error).not.toBeNull();

      const verStdTrue = await ownerClient.storage
        .from('stockwise-temp')
        .upload(verPath, new Blob([fullBytes], { type: 'text/csv' }), {
          contentType: 'text/csv',
          upsert: true,
        });
      expect(verStdTrue.error).not.toBeNull();

      const verNewTus = await fetch(tusEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerAccessToken}`,
          apikey: publishableKey,
          'Tus-Resumable': '1.0.0',
          'Upload-Length': String(fullBytes.length),
          'Upload-Metadata': encodeTusMetadata({
            bucketName: 'stockwise-temp',
            objectName: verPath,
            contentType: 'text/csv',
          }),
        },
      });
      expect(verNewTus.ok).toBe(false);

      // --- B. EXPIRED job: start mid-flight TUS session, expire job, assert PATCH + standard + TUS + upsert fail ---
      const { data: expJobData, error: expJobErr } = await ownerClient.rpc(
        'rpc_create_import_job',
        {
          p_import_type: 'products',
          p_file_format: 'csv',
          p_original_filename: 'midflight-expired.csv',
          p_file_size_bytes: fullBytes.length,
          p_duplicate_policy: 'reject',
          p_idempotency_key: randomUUID(),
        },
      );
      expect(expJobErr).toBeNull();
      const expJobId = String((expJobData as Record<string, unknown>).job_id);
      const expPath = String((expJobData as Record<string, unknown>).storage_path);
      createdJobIds.push(expJobId);
      cleanupStoragePaths.push(expPath);

      const expTusCreate = await fetch(tusEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerAccessToken}`,
          apikey: publishableKey,
          'Tus-Resumable': '1.0.0',
          'Upload-Length': String(fullBytes.length),
          'Upload-Metadata': encodeTusMetadata({
            bucketName: 'stockwise-temp',
            objectName: expPath,
            contentType: 'text/csv',
          }),
        },
      });
      expect(expTusCreate.status).toBe(201);
      const expLocationRaw = expTusCreate.headers.get('location')!;
      const expLocation = expLocationRaw.startsWith('http')
        ? expLocationRaw
        : new URL(expLocationRaw, url).toString();

      const expPatch1 = await fetch(expLocation, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerAccessToken}`,
          apikey: publishableKey,
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': '0',
          'Content-Type': 'application/offset+octet-stream',
        },
        body: chunk1,
      });
      expect(expPatch1.status).toBe(204);

      // Expire the job timestamp (even BEFORE rpc_expire_stale_import_jobs runs, RLS expires_at > now() denies writes)
      const { error: setExpErr } = await admin
        .from('import_jobs')
        .update({ expires_at: new Date(Date.now() - 3_600_000).toISOString() })
        .eq('id', expJobId);
      expect(setExpErr).toBeNull();

      // Mid-flight TUS PATCH chunk 2 MUST fail after expiry
      const expPatch2 = await fetch(expLocation, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerAccessToken}`,
          apikey: publishableKey,
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': String(chunk1.length),
          'Content-Type': 'application/offset+octet-stream',
        },
        body: chunk2,
      });
      expect(expPatch2.ok).toBe(false);

      // Standard upload (upsert: false & true) and TUS POST (with & without x-upsert) MUST fail while expired
      const expStdFalse = await ownerClient.storage
        .from('stockwise-temp')
        .upload(expPath, new Blob([fullBytes], { type: 'text/csv' }), {
          contentType: 'text/csv',
          upsert: false,
        });
      expect(expStdFalse.error).not.toBeNull();

      const expStdTrue = await ownerClient.storage
        .from('stockwise-temp')
        .upload(expPath, new Blob([fullBytes], { type: 'text/csv' }), {
          contentType: 'text/csv',
          upsert: true,
        });
      expect(expStdTrue.error).not.toBeNull();

      const expTusUpsert = await fetch(tusEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerAccessToken}`,
          apikey: publishableKey,
          'x-upsert': 'true',
          'Tus-Resumable': '1.0.0',
          'Upload-Length': String(fullBytes.length),
          'Upload-Metadata': encodeTusMetadata({
            bucketName: 'stockwise-temp',
            objectName: expPath,
            contentType: 'text/csv',
          }),
        },
      });
      expect(expTusUpsert.ok).toBe(false);

      // Also transition to terminal 'expired' via authoritative RPC and confirm uploads stay denied
      const { error: expireRpcErr } = await ownerClient.rpc('rpc_expire_stale_import_jobs', {
        p_limit: 50,
      });
      expect(expireRpcErr).toBeNull();

      const expAfterRpcStd = await ownerClient.storage
        .from('stockwise-temp')
        .upload(expPath, new Blob([fullBytes], { type: 'text/csv' }), {
          contentType: 'text/csv',
          upsert: true,
        });
      expect(expAfterRpcStd.error).not.toBeNull();
    });

    it('proves failed Storage cleanup is genuinely retryable end-to-end, idempotent, and never reopens upload permission', async () => {
      const disguisedBytes = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00]);
      const tusEndpoint = `${url}/storage/v1/upload/resumable`;

      // 1. Create uploaded job & upload a real file into stockwise-temp
      const { data: jobData, error: jobErr } = await ownerClient.rpc('rpc_create_import_job', {
        p_import_type: 'products',
        p_file_format: 'csv',
        p_original_filename: 'retry-cleanup.csv',
        p_file_size_bytes: disguisedBytes.length,
        p_duplicate_policy: 'reject',
        p_idempotency_key: randomUUID(),
      });
      expect(jobErr).toBeNull();
      const jobId = String((jobData as Record<string, unknown>).job_id);
      const storagePath = String((jobData as Record<string, unknown>).storage_path);
      createdJobIds.push(jobId);
      cleanupStoragePaths.push(storagePath);

      const uploadRes = await ownerClient.storage
        .from('stockwise-temp')
        .upload(storagePath, new Blob([disguisedBytes], { type: 'text/csv' }), {
          contentType: 'text/csv',
          upsert: false,
        });
      expect(uploadRes.error).toBeNull();

      // 2. Mark source verification failed (terminal 'failed') and simulate Storage delete failure
      //    so the real object remains in stockwise-temp and storage_cleaned_at remains NULL.
      const { error: failErr } = await ownerClient.rpc('rpc_fail_import_source_verification', {
        p_import_job_id: jobId,
        p_error_code: 'SOURCE_CONTENT_EXTENSION_MISMATCH',
        p_error_details: { reason: 'content_extension_mismatch' },
      });
      expect(failErr).toBeNull();

      // 3. Confirm job is terminal 'failed', storage_cleaned_at IS NULL, and object STILL exists
      const { data: beforeRow, error: beforeRowErr } = await ownerClient
        .from('import_jobs')
        .select('status, storage_cleaned_at')
        .eq('id', jobId)
        .single();
      expect(beforeRowErr).toBeNull();
      expect(beforeRow?.status).toBe('failed');
      expect(beforeRow?.storage_cleaned_at).toBeNull();

      const { data: stillPresent, error: presentErr } = await ownerClient.storage
        .from('stockwise-temp')
        .download(storagePath);
      expect(presentErr).toBeNull();
      expect(stillPresent).not.toBeNull();

      // 4. Execute the REAL supported retry mechanism (same function backing POST /api/imports/cleanup)
      const retry1 = await runImportStorageCleanup({ supabase: ownerClient }, { limit: 100 });
      expect(retry1.ok).toBe(true);
      if (!retry1.ok) throw retry1.error;
      expect(retry1.data.cleanedJobIds).toContain(jobId);
      expect(retry1.data.failedCleanupCount).toBe(0);
      expect(retry1.data.cleanedCount).toBeGreaterThanOrEqual(1);

      // 5. Confirm Storage object is ACTUALLY removed AND storage_cleaned_at is populated
      const { error: afterDeleteDownloadErr } = await ownerClient.storage
        .from('stockwise-temp')
        .download(storagePath);
      expect(afterDeleteDownloadErr).not.toBeNull();

      const { data: afterRow, error: afterRowErr } = await ownerClient
        .from('import_jobs')
        .select('status, storage_cleaned_at')
        .eq('id', jobId)
        .single();
      expect(afterRowErr).toBeNull();
      expect(afterRow?.status).toBe('failed');
      expect(afterRow?.storage_cleaned_at).toBeTruthy();

      // 6. Confirm retry is idempotent and NEVER reopens upload permission
      const retry2 = await runImportStorageCleanup({ supabase: ownerClient }, { limit: 100 });
      expect(retry2.ok).toBe(true);
      if (!retry2.ok) throw retry2.error;
      expect(retry2.data.cleanedJobIds).not.toContain(jobId);

      const { data: afterRetry2Row } = await ownerClient
        .from('import_jobs')
        .select('storage_cleaned_at')
        .eq('id', jobId)
        .single();
      expect(afterRetry2Row?.storage_cleaned_at).toBe(afterRow?.storage_cleaned_at);

      const reuploadStd = await ownerClient.storage
        .from('stockwise-temp')
        .upload(storagePath, new Blob([disguisedBytes], { type: 'text/csv' }), {
          contentType: 'text/csv',
          upsert: true,
        });
      expect(reuploadStd.error).not.toBeNull();

      const reuploadTus = await fetch(tusEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerAccessToken}`,
          apikey: publishableKey,
          'x-upsert': 'true',
          'Tus-Resumable': '1.0.0',
          'Upload-Length': String(disguisedBytes.length),
          'Upload-Metadata': encodeTusMetadata({
            bucketName: 'stockwise-temp',
            objectName: storagePath,
            contentType: 'text/csv',
          }),
        },
      });
      expect(reuploadTus.ok).toBe(false);
    });

    it('proves TypeScript and PostgreSQL UUIDv5 implementations produce identical UUIDs for RFC 4122 vectors and StockWise custom namespace inputs, and enforces Inventory Reconciliation', async () => {
      const queryPgUuid = (sqlExpr: string) =>
        execFileSync(
          'docker',
          [
            'exec',
            process.env.STOCKWISE_DB_CONTAINER ?? 'supabase_db_StockWise',
            'psql',
            '-U',
            'postgres',
            '-d',
            'postgres',
            '-tA',
            '-v',
            'ON_ERROR_STOP=1',
            '-c',
            `SELECT ${sqlExpr};`,
          ],
          { encoding: 'utf8' },
        ).trim();

      // 1. Official RFC 4122 DNS namespace vectors (TS === PG === RFC vector)
      const dnsNs = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
      expect(computeUuidV5(dnsNs, 'python.org')).toBe('886313e1-3b8a-5372-9b90-0c9aee199e5d');
      expect(queryPgUuid(`private.uuid_v5('${dnsNs}'::uuid, 'python.org')`)).toBe(
        '886313e1-3b8a-5372-9b90-0c9aee199e5d',
      );
      expect(computeUuidV5(dnsNs, 'www.example.com')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2');
      expect(queryPgUuid(`private.uuid_v5('${dnsNs}'::uuid, 'www.example.com')`)).toBe(
        '2ed6657d-e927-568b-95e1-2665a8aea6a2',
      );

      // 2. StockWise custom namespace + opening_stock:<job_id>:<product_id> (TS === PG byte-for-byte)
      const pairs: ReadonlyArray<[string, string]> = [
        ['10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001'],
        ['10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002'],
        ['10000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001'],
      ];

      const derivedKeys = new Set<string>();
      for (const [jobId, productId] of pairs) {
        const tsKey = computeOpeningStockGroupIdempotencyKey(jobId, productId);
        const tsDirect = computeUuidV5(
          STOCKWISE_IMPORT_UUIDV5_NAMESPACE,
          `opening_stock:${jobId}:${productId}`,
        );
        const pgKey = queryPgUuid(
          `private.opening_stock_group_idempotency_key('${jobId}'::uuid, '${productId}'::uuid)`,
        );
        expect(tsKey).toBe(tsDirect);
        expect(tsKey).toBe(pgKey);
        expect(tsKey).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
        derivedKeys.add(tsKey);
      }
      expect(derivedKeys.size).toBe(pairs.length);

      const { data: rec, error: recErr } = await ownerClient.rpc('rpc_reconcile_inventory_balance');
      expect(recErr).toBeNull();
      expect((rec as Record<string, unknown>).is_consistent).toBe(true);
    });
  },
);
