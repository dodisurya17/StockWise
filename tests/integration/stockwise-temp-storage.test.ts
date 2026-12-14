// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type SupabaseClient, createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseEnvFileContent } from '../../scripts/lib/bootstrap-admin.mjs';

/**
 * M4 Phase 4A: the `stockwise-temp` bucket MIME policy, exercised through the REAL Supabase Storage
 * API on the LOCAL stack. Supabase Storage enforces the bucket's MIME allow-list for every caller
 * (including the service role), so this proves the policy end to end. MIME is NOT the security
 * boundary for imports; that is the application's content validation (see file-validation tests).
 *
 * Skipped (not failed) when no local Supabase credentials are configured.
 */

function loadConfig() {
  const envPath = resolve(process.cwd(), '.env.local');
  const fileEnv = existsSync(envPath) ? parseEnvFileContent(readFileSync(envPath, 'utf8')) : {};
  return {
    url: process.env.NEXT_PUBLIC_SUPABASE_URL ?? fileEnv.NEXT_PUBLIC_SUPABASE_URL ?? '',
    secretKey: process.env.SUPABASE_SECRET_KEY ?? fileEnv.SUPABASE_SECRET_KEY ?? '',
  };
}

const { url, secretKey } = loadConfig();
const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(url);
const configured = Boolean(url && secretKey && isLocal);

const BUCKET = 'stockwise-temp';
const RUN = randomUUID().slice(0, 8);
const csvBytes = new TextEncoder().encode('sku,name\nA1,Kopi\n');

describe.skipIf(!configured)('M4 Phase 4A - stockwise-temp MIME policy via Storage API', () => {
  let admin: SupabaseClient;
  const uploaded: string[] = [];

  beforeAll(() => {
    admin = createClient(url, secretKey, { auth: { persistSession: false } });
  });

  afterAll(async () => {
    if (uploaded.length > 0) {
      await admin.storage.from(BUCKET).remove(uploaded);
    }
  });

  async function upload(name: string, contentType: string) {
    const path = `phase4a-${RUN}/${name}`;
    const result = await admin.storage
      .from(BUCKET)
      .upload(path, new Blob([csvBytes], { type: contentType }), { contentType, upsert: false });
    if (!result.error) uploaded.push(path);
    return result;
  }

  it.each([
    ['text/csv', 'ok.csv'],
    ['application/vnd.ms-excel', 'browser-labelled.csv'],
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'book.xlsx'],
  ])('accepts %s', async (contentType, name) => {
    const { error } = await upload(name, contentType);
    expect(error).toBeNull();
  });

  it.each([
    ['application/octet-stream', 'binary.csv'],
    ['application/vnd.ms-excel.sheet.macroEnabled.12', 'macro.xlsm'],
    ['text/html', 'page.csv'],
    ['image/svg+xml', 'image.csv'],
    ['application/x-msdownload', 'tool.csv'],
  ])('rejects %s', async (contentType, name) => {
    const { error } = await upload(name, contentType);
    expect(error).not.toBeNull();
    expect(JSON.stringify(error)).toMatch(/mime|not supported|415/i);
  });

  it('reports the configured allow-list through the Storage bucket API', async () => {
    const { data, error } = await admin.storage.getBucket(BUCKET);
    expect(error).toBeNull();
    expect(data?.public).toBe(false);
    expect([...(data?.allowed_mime_types ?? [])].sort()).toEqual(
      [
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/x-zip-compressed',
        'application/zip',
        'text/csv',
      ].sort(),
    );
  });
});
