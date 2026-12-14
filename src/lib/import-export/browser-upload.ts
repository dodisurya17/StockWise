'use client';

import type { ImportFileFormat } from './limits';
import { createSupabaseBrowserClient } from '@/lib/supabase/client';
import { getSupabasePublicEnv } from '@/lib/supabase/env';

const TUS_CHUNK_BYTES = 1024 * 1024; // 1 MB chunks for TUS PATCH

function encodeTusMetadata(entries: Record<string, string>): string {
  return Object.entries(entries)
    .map(([key, value]) => {
      const bytes = new TextEncoder().encode(value);
      let binary = '';
      for (const b of bytes) {
        binary += String.fromCharCode(b);
      }
      return `${key} ${btoa(binary)}`;
    })
    .join(',');
}

export interface BrowserImportUploadParams {
  file: File;
  format: ImportFileFormat;
  storageBucket: string;
  storagePath: string;
  uploadStrategy: 'standard' | 'tus';
  onProgress?: (percent: number) => void;
}

/**
 * Uploads an import file directly from the browser to Supabase Storage using the Owner's
 * authenticated JWT session and Storage RLS (`upsert: false`, zero signed URLs, zero service-role).
 */
export async function uploadImportFileAuthenticated(
  params: BrowserImportUploadParams,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const { file, format, storageBucket, storagePath, uploadStrategy, onProgress } = params;
  const contentType =
    format === 'csv'
      ? 'text/csv'
      : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  const supabase = createSupabaseBrowserClient();

  if (uploadStrategy === 'standard') {
    onProgress?.(20);
    const { error } = await supabase.storage.from(storageBucket).upload(storagePath, file, {
      contentType,
      upsert: false,
    });
    if (error) {
      return { ok: false, message: error.message };
    }
    onProgress?.(100);
    return { ok: true };
  }

  // Authenticated TUS resumable upload (> 6 MB..10 MB)
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  const accessToken = sessionData.session?.access_token;
  if (sessionError || !accessToken) {
    return { ok: false, message: 'Authentication required for upload.' };
  }

  const { url, publishableKey } = getSupabasePublicEnv();
  const tusEndpoint = `${url}/storage/v1/upload/resumable`;

  const createRes = await fetch(tusEndpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      apikey: publishableKey,
      'Tus-Resumable': '1.0.0',
      'Upload-Length': String(file.size),
      'Upload-Metadata': encodeTusMetadata({
        bucketName: storageBucket,
        objectName: storagePath,
        contentType,
      }),
    },
  });

  if (createRes.status !== 201) {
    return { ok: false, message: `TUS upload initialization failed (${createRes.status}).` };
  }

  const locationHeader = createRes.headers.get('location');
  if (!locationHeader) {
    return { ok: false, message: 'TUS upload location missing.' };
  }
  const uploadUrl = locationHeader.startsWith('http')
    ? locationHeader
    : new URL(locationHeader, url).toString();

  const allBytes = new Uint8Array(await file.arrayBuffer());
  let offset = 0;

  while (offset < allBytes.byteLength) {
    const end = Math.min(offset + TUS_CHUNK_BYTES, allBytes.byteLength);
    const chunk = allBytes.slice(offset, end);

    const patchRes = await fetch(uploadUrl, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        apikey: publishableKey,
        'Tus-Resumable': '1.0.0',
        'Upload-Offset': String(offset),
        'Content-Type': 'application/offset+octet-stream',
      },
      body: chunk,
    });

    if (patchRes.status !== 204) {
      return { ok: false, message: `TUS chunk upload failed (${patchRes.status}).` };
    }

    offset = end;
    onProgress?.(Math.min(100, Math.round((offset / allBytes.byteLength) * 100)));
  }

  return { ok: true };
}
