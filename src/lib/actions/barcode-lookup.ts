'use server';

import { z } from 'zod';
import { mapServerError } from '@/lib/actions/error-mapper';
import { type ActionResult, actionOk, validationErr } from '@/lib/actions/result';
import {
  type BarcodeLookupInput,
  type BarcodeLookupResponse,
  type BarcodeLookupRow,
  type BarcodeScanMetadata,
  MAX_BARCODE_LENGTH,
  SUPPORTED_BARCODE_FORMATS,
  buildBarcodeLookupResponse,
  planBarcodeLookup,
} from '@/lib/barcode/barcode-utils';
import { loadBarcodeMatchedDetails } from '@/lib/queries/barcode-product-details';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import { uuidSchema } from '@/lib/validations/common';

// Raw scans may carry an AIM prefix and control characters before normalization.
const MAX_RAW_SCAN_LENGTH = MAX_BARCODE_LENGTH + 16;

const lookupInputSchema = z.object({
  raw: z.string().min(1).max(MAX_RAW_SCAN_LENGTH),
  context: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('products') }),
    z.object({
      kind: z.literal('transaction'),
      mode: z.enum(['stock_in', 'stock_out', 'adjustment']),
    }),
    z.object({ kind: z.literal('stock_count'), stockCountId: uuidSchema }),
  ]),
  metadata: z
    .object({
      source: z.enum(['camera', 'hid', 'manual']),
      format: z.enum([...SUPPORTED_BARCODE_FORMATS, 'AMBIGUOUS_EAN8_UPCE']),
      ambiguous: z.boolean(),
      typed: z.boolean().optional(),
      aimIdentifier: z.string().max(8).optional(),
    })
    .optional(),
});

/**
 * Resolves ONE scanned barcode in PostgreSQL, then fetches the minimum product detail the scanning
 * workflow needs for the uniquely resolved product id.
 *
 * - The barcode catalog never reaches the browser: `public.rpc_find_product_barcodes` matches by the
 *   unique `canonical_key` index and by legacy `UNKNOWN` raw payloads (both indexed), is Owner-only
 *   and enforces the `barcode_scanner` flag.
 * - Matching is exact and CASE-SENSITIVE. A miss is a miss: there is no case-folding retry, because
 *   Code 128 distinguishes `StockWise01` from `stockwise01`.
 * - Only a unique `matched` outcome loads product detail, by the resolved id, through the Owner's
 *   RLS-scoped client. `ambiguous`, `duplicate`, `not_found` and `invalid` return no product data.
 */
export async function lookupBarcodeAction(
  input: BarcodeLookupInput,
): Promise<ActionResult<BarcodeLookupResponse>> {
  const parsed = lookupInputSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();

    const metadata: BarcodeScanMetadata | undefined = parsed.data.metadata
      ? {
          value: parsed.data.raw,
          source: parsed.data.metadata.source,
          format: parsed.data.metadata.format,
          possibleFormats: [],
          ambiguous: parsed.data.metadata.ambiguous,
          typed: parsed.data.metadata.typed,
          aimIdentifier: parsed.data.metadata.aimIdentifier,
        }
      : undefined;

    const planned = planBarcodeLookup(parsed.data.raw, metadata);
    if (planned.status === 'invalid') {
      return actionOk({
        status: 'invalid',
        normalized: planned.normalized,
        reason: planned.reason,
        ...(planned.aimIdentifier ? { aimIdentifier: planned.aimIdentifier } : {}),
      });
    }
    const { plan } = planned;

    const { data, error } = await owner.supabase.rpc('rpc_find_product_barcodes', {
      p_canonical_keys: plan.identityKeys,
      p_legacy_raw: plan.legacyRawForms,
    });
    if (error) {
      return mapServerError(error);
    }
    const rows: BarcodeLookupRow[] = data ?? [];

    const response = buildBarcodeLookupResponse(plan, rows);
    if (response.status !== 'matched') {
      return actionOk(response);
    }

    const details = await loadBarcodeMatchedDetails(
      owner.supabase,
      parsed.data.context,
      response.match.productId,
      response.match.barcode,
    );
    return actionOk({ ...response, details });
  } catch (error) {
    return mapServerError(error);
  }
}
