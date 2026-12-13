import 'server-only';
import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database';
import { type PrivateImageBucket, validateImageUpload } from './images';

const SIGNED_URL_EXPIRY_SECONDS = 300;

export async function uploadPrivateImage(
  supabase: SupabaseClient<Database>,
  bucket: PrivateImageBucket,
  folder: string,
  file: File,
): Promise<{ path: string } | { errorKey: string }> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);

  const check = validateImageUpload(bytes, file.name, file.type);
  if (!check.valid || !check.detectedMime || !check.canonicalExt) {
    return { errorKey: check.errorKey ?? 'errors.imageUnsupportedType' };
  }

  const safeFolder = folder.replace(/[^a-zA-Z0-9_-]/g, '');
  const objectPath = `${safeFolder}/${randomUUID()}.${check.canonicalExt}`;

  const { error } = await supabase.storage.from(bucket).upload(objectPath, bytes, {
    contentType: check.detectedMime,
    upsert: false,
  });

  if (error) {
    return { errorKey: 'errors.uploadFailed' };
  }

  return { path: objectPath };
}

export async function createSignedImageUrl(
  supabase: SupabaseClient<Database>,
  bucket: PrivateImageBucket,
  path: string | null | undefined,
): Promise<string | null> {
  if (!path) {
    return null;
  }

  const { data, error } = await supabase.storage
    .from(bucket)
    .createSignedUrl(path, SIGNED_URL_EXPIRY_SECONDS);

  if (error || !data?.signedUrl) {
    return null;
  }

  return data.signedUrl;
}

export async function removePrivateImage(
  supabase: SupabaseClient<Database>,
  bucket: PrivateImageBucket,
  path: string | null | undefined,
): Promise<void> {
  if (!path) {
    return;
  }

  await supabase.storage.from(bucket).remove([path]);
}
