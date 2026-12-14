import {
  EXPORT_HEADER_BYTE_LENGTH,
  filenameFromContentDisposition,
  readExportResponseMeta,
} from '@/lib/import-export/export-format';

export type ExportDownloadOutcome =
  | {
      ok: true;
      filename: string;
      rowCount: number | null;
      truncated: boolean;
      limit: number | null;
      jsonOnlyBarcodes: number;
      bytes: number;
    }
  | { ok: false; messageKey: string; status: number };

/**
 * Same-origin, cookie-authenticated export download. Success is reported ONLY after the complete
 * response body has been received as a Blob (a dropped connection rejects `blob()` and is reported
 * as a failure). The Blob is then handed to the browser through a temporary object URL.
 */
export async function downloadExport(
  url: string,
  fallbackFilename: string,
  options: { signal?: AbortSignal; saveBlob?: (blob: Blob, filename: string) => void } = {},
): Promise<ExportDownloadOutcome> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      signal: options.signal,
    });
  } catch {
    return { ok: false, messageKey: 'importExport.export.errors.network', status: 0 };
  }

  if (!response.ok) {
    let messageKey = 'errors.internal';
    try {
      const body = (await response.json()) as { messageKey?: unknown };
      if (typeof body.messageKey === 'string' && body.messageKey.length > 0) {
        messageKey = body.messageKey;
      }
    } catch {
      // Non-JSON failure body: keep the generic message.
    }
    return { ok: false, messageKey, status: response.status };
  }

  let blob: Blob;
  try {
    blob = await response.blob();
  } catch {
    return { ok: false, messageKey: 'importExport.export.errors.network', status: 0 };
  }

  // Uncompressed byte length set by the route (Content-Length may describe a compressed body).
  const expectedLength = response.headers.get(EXPORT_HEADER_BYTE_LENGTH);
  if (
    expectedLength !== null &&
    /^\d+$/.test(expectedLength) &&
    Number(expectedLength) !== blob.size
  ) {
    return { ok: false, messageKey: 'importExport.export.errors.network', status: 0 };
  }

  const filename =
    filenameFromContentDisposition(response.headers.get('Content-Disposition')) ?? fallbackFilename;
  (options.saveBlob ?? saveBlobWithAnchor)(blob, filename);

  const meta = readExportResponseMeta(response.headers);
  return { ok: true, filename, bytes: blob.size, ...meta };
}

function saveBlobWithAnchor(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Give the browser time to start reading the Blob before releasing it.
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}
