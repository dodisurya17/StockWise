'use client';

import * as React from 'react';
import { lookupBarcodeAction } from '@/lib/actions/barcode-lookup';
import {
  type BarcodeLookupResponse,
  type BarcodeScanMetadata,
  toBarcodeLookupInput,
} from '@/lib/barcode/barcode-utils';
import type { BarcodeLookupContext } from '@/lib/barcode/lookup-details';

/**
 * Resolves each scan in PostgreSQL (`lookupBarcodeAction`) instead of searching a client-side
 * barcode or product list, so correctness never depends on how many barcodes or products exist or
 * how many a page happened to load. For a uniquely resolved product the server also returns the
 * minimum detail this `context` needs, fetched by the resolved product id.
 *
 * `apply` always runs through a ref that is refreshed on every render, so after the `await` it sees
 * the latest component state (draft lines, filters, counts) rather than the closure that was
 * current when the scan started.
 */
export function useBarcodeLookup(
  context: BarcodeLookupContext,
  apply: (response: BarcodeLookupResponse, metadata?: BarcodeScanMetadata) => void,
  onError: (messageKey: string) => void,
) {
  const applyRef = React.useRef(apply);
  const onErrorRef = React.useRef(onError);
  const contextRef = React.useRef(context);

  React.useEffect(() => {
    applyRef.current = apply;
    onErrorRef.current = onError;
    contextRef.current = context;
  });

  return React.useCallback(async (rawBarcode: string, metadata?: BarcodeScanMetadata) => {
    try {
      const result = await lookupBarcodeAction(
        toBarcodeLookupInput(rawBarcode, metadata, contextRef.current),
      );
      if (!result.ok) {
        onErrorRef.current(result.messageKey);
        return;
      }
      applyRef.current(result.data, metadata);
    } catch {
      onErrorRef.current('errors.internal');
    }
  }, []);
}
