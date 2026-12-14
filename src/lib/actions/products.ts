'use server';

import { revalidatePath } from 'next/cache';
import { mapServerError } from '@/lib/actions/error-mapper';
import { type ActionResult, actionErr, actionOk, validationErr } from '@/lib/actions/result';
import {
  type SupportedBarcodeFormat,
  barcodeLegacyAliases,
  computeBarcodeCanonicalKey,
  getBarcodeReasonMessageKey,
  requiresExplicitSymbologyChoice,
  validateBarcodeFormat,
} from '@/lib/barcode/barcode-utils';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import { removePrivateImage, uploadPrivateImage } from '@/lib/storage/images-server';
import {
  type ClassifyBarcodeInput,
  type ProductBarcodeInput,
  classifyBarcodeSchema,
  type ProductConversionInput,
  productBarcodeSchema,
  productConversionSchema,
  productFormSchema,
} from '@/lib/validations/master-data';

function parseProductFormData(formData: FormData) {
  return productFormSchema.safeParse({
    sku: String(formData.get('sku') ?? ''),
    name: String(formData.get('name') ?? ''),
    categoryId: String(formData.get('categoryId') ?? ''),
    baseUnitId: String(formData.get('baseUnitId') ?? ''),
    description: String(formData.get('description') ?? ''),
    purchasePrice: String(formData.get('purchasePrice') ?? '0'),
    sellingPrice: String(formData.get('sellingPrice') ?? '0'),
    minStockLevel: String(formData.get('minStockLevel') ?? '0'),
    tracksExpiry: formData.get('tracksExpiry') === 'true',
    primaryBarcode: String(formData.get('primaryBarcode') ?? ''),
    primaryBarcodeSymbology: String(formData.get('primaryBarcodeSymbology') ?? ''),
  });
}

/**
 * Single normalization + identity rule shared by every product-barcode write path.
 * - Typed input (explicit symbology, or a supported AIM prefix) is validated against that symbology.
 * - Untyped input is accepted ONLY when exactly one symbology is possible. A payload that is valid
 *   under several (e.g. a numeric Code 128 that also passes a GTIN check digit, or an 8-digit
 *   EAN-8/UPC-E value) is rejected until the caller states the symbology explicitly.
 */
function resolvePersistedBarcode(
  rawBarcode: string,
  explicitSymbology?: SupportedBarcodeFormat | '' | null,
):
  | { ok: true; barcode: string; symbology: SupportedBarcodeFormat }
  | { ok: false; messageKey: string } {
  const hint = explicitSymbology ? explicitSymbology : null;
  const validated = validateBarcodeFormat(rawBarcode, {
    source: 'manual',
    symbologyHint: hint,
  });

  if (!validated.valid || !validated.format) {
    // Server-reported field errors are rendered without ICU params, so AIM failures use
    // parameter-free keys.
    if (validated.reason === 'unsupported_aim_identifier') {
      return { ok: false, messageKey: 'errors.unsupportedBarcodeFormat' };
    }
    if (validated.reason === 'invalid_aim_payload') {
      return { ok: false, messageKey: 'errors.invalidAimPayload' };
    }
    return { ok: false, messageKey: getBarcodeReasonMessageKey(validated.reason) };
  }

  if (validated.format === 'AMBIGUOUS_EAN8_UPCE') {
    return { ok: false, messageKey: 'barcode.ambiguousSelectRequired' };
  }

  const typed = Boolean(hint) || Boolean(validated.aimIdentifier);
  if (!typed && requiresExplicitSymbologyChoice(validated.normalized)) {
    return { ok: false, messageKey: 'barcode.ambiguousSelectRequired' };
  }

  return {
    ok: true,
    barcode: validated.normalized,
    symbology: validated.format,
  };
}

type OwnerSupabase = Awaited<ReturnType<typeof requireAuthenticatedOwner>>['supabase'];

/**
 * UX pre-check run BEFORE any product row is created so a conflicting barcode never leaves an
 * orphaned product behind. PostgreSQL (`uq_product_barcodes_canonical_key` + the identity trigger)
 * remains the authority; this only mirrors it to return a precise, localized reason.
 */
async function findBarcodeIdentityConflict(
  supabase: OwnerSupabase,
  barcode: string,
  symbology: SupportedBarcodeFormat,
  productId: string | null,
): Promise<'duplicate' | 'legacy_conflict' | null> {
  const key = computeBarcodeCanonicalKey(barcode, symbology);
  if (!key) {
    return null;
  }

  const { data: sameIdentity } = await supabase
    .from('product_barcodes')
    .select('id')
    .eq('canonical_key', key)
    .limit(1);
  if (sameIdentity && sameIdentity.length > 0) {
    return 'duplicate';
  }

  let legacyQuery = supabase
    .from('product_barcodes')
    .select('id')
    .eq('symbology', 'UNKNOWN')
    .in('barcode', barcodeLegacyAliases(barcode))
    .limit(1);
  if (productId) {
    legacyQuery = legacyQuery.neq('product_id', productId);
  }
  const { data: legacy } = await legacyQuery;
  return legacy && legacy.length > 0 ? 'legacy_conflict' : null;
}

function identityConflictResult(kind: 'duplicate' | 'legacy_conflict'): ActionResult<never> {
  const messageKey =
    kind === 'duplicate' ? 'errors.duplicateBarcode' : 'errors.barcodeIdentityConflict';
  return actionErr('CONFLICT_DUPLICATE', messageKey, {
    fieldErrors: { barcode: [messageKey], primaryBarcode: [messageKey] },
  });
}

export async function createProductAction(
  formData: FormData,
): Promise<ActionResult<{ id: string }>> {
  const parsed = parseProductFormData(formData);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  let resolvedPrimaryBarcode: { barcode: string; symbology: SupportedBarcodeFormat } | null = null;
  if (parsed.data.primaryBarcode) {
    const bcCheck = resolvePersistedBarcode(
      parsed.data.primaryBarcode,
      parsed.data.primaryBarcodeSymbology,
    );
    if (!bcCheck.ok) {
      return validationErr({
        primaryBarcode: [bcCheck.messageKey],
        barcode: [bcCheck.messageKey],
      });
    }
    resolvedPrimaryBarcode = { barcode: bcCheck.barcode, symbology: bcCheck.symbology };
  }

  let ownerSupabase: Awaited<ReturnType<typeof requireAuthenticatedOwner>>['supabase'] | null =
    null;
  let uploadedImagePath: string | null = null;
  let imageCommitted = false;

  try {
    const owner = await requireAuthenticatedOwner();
    ownerSupabase = owner.supabase;

    if (resolvedPrimaryBarcode) {
      const conflict = await findBarcodeIdentityConflict(
        owner.supabase,
        resolvedPrimaryBarcode.barcode,
        resolvedPrimaryBarcode.symbology,
        null,
      );
      if (conflict) {
        return identityConflictResult(conflict);
      }
    }

    const imageFile = formData.get('image');
    if (imageFile instanceof File && imageFile.size > 0) {
      const uploaded = await uploadPrivateImage(
        owner.supabase,
        'product-images',
        'products',
        imageFile,
      );
      if ('errorKey' in uploaded) {
        return actionErr('UPLOAD_ERROR', uploaded.errorKey);
      }
      uploadedImagePath = uploaded.path;
    }

    const { data, error } = await owner.supabase
      .from('products')
      .insert({
        sku: parsed.data.sku,
        name: parsed.data.name,
        category_id: parsed.data.categoryId || null,
        base_unit_id: parsed.data.baseUnitId,
        description: parsed.data.description || null,
        purchase_price: Number(parsed.data.purchasePrice),
        selling_price: Number(parsed.data.sellingPrice),
        min_stock_level: Number(parsed.data.minStockLevel),
        tracks_expiry: parsed.data.tracksExpiry,
        image_path: uploadedImagePath,
        is_active: true,
      })
      .select('id')
      .single();

    if (error || !data) {
      if (uploadedImagePath) {
        await removePrivateImage(owner.supabase, 'product-images', uploadedImagePath).catch(
          () => {},
        );
      }
      return mapServerError(error);
    }

    imageCommitted = true;

    if (resolvedPrimaryBarcode) {
      const { error: bcError } = await owner.supabase.from('product_barcodes').insert({
        product_id: data.id,
        barcode: resolvedPrimaryBarcode.barcode,
        symbology: resolvedPrimaryBarcode.symbology,
        is_primary: true,
      });
      if (bcError) {
        // Product was created cleanly; inform user barcode failed (e.g. duplicate)
        revalidatePath('/', 'layout');
        return mapServerError(bcError);
      }
    }

    revalidatePath('/', 'layout');
    return actionOk({ id: data.id }, 'products.createdToast');
  } catch (error) {
    if (ownerSupabase && uploadedImagePath && !imageCommitted) {
      await removePrivateImage(ownerSupabase, 'product-images', uploadedImagePath).catch(() => {});
    }
    return mapServerError(error);
  }
}

export async function updateProductAction(
  productId: string,
  formData: FormData,
): Promise<ActionResult> {
  const parsed = parseProductFormData(formData);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  let ownerSupabase: Awaited<ReturnType<typeof requireAuthenticatedOwner>>['supabase'] | null =
    null;
  let newlyUploadedPath: string | null = null;
  let dbUpdated = false;

  try {
    const owner = await requireAuthenticatedOwner();
    ownerSupabase = owner.supabase;

    const { data: current, error: fetchError } = await owner.supabase
      .from('products')
      .select('image_path')
      .eq('id', productId)
      .single();

    if (fetchError || !current) {
      return mapServerError(fetchError);
    }

    const previousImagePath = current.image_path;
    let nextImagePath = previousImagePath;
    const removeImage = formData.get('removeImage') === 'true';
    const imageFile = formData.get('image');

    if (imageFile instanceof File && imageFile.size > 0) {
      const uploaded = await uploadPrivateImage(
        owner.supabase,
        'product-images',
        'products',
        imageFile,
      );
      if ('errorKey' in uploaded) {
        return actionErr('UPLOAD_ERROR', uploaded.errorKey);
      }
      newlyUploadedPath = uploaded.path;
      nextImagePath = uploaded.path;
    } else if (removeImage && previousImagePath) {
      nextImagePath = null;
    }

    const { error } = await owner.supabase
      .from('products')
      .update({
        sku: parsed.data.sku,
        name: parsed.data.name,
        category_id: parsed.data.categoryId || null,
        base_unit_id: parsed.data.baseUnitId,
        description: parsed.data.description || null,
        purchase_price: Number(parsed.data.purchasePrice),
        selling_price: Number(parsed.data.sellingPrice),
        min_stock_level: Number(parsed.data.minStockLevel),
        tracks_expiry: parsed.data.tracksExpiry,
        image_path: nextImagePath,
      })
      .eq('id', productId);

    if (error) {
      if (newlyUploadedPath) {
        await removePrivateImage(owner.supabase, 'product-images', newlyUploadedPath).catch(
          () => {},
        );
      }
      return mapServerError(error);
    }

    dbUpdated = true;

    if (previousImagePath && previousImagePath !== nextImagePath) {
      await removePrivateImage(owner.supabase, 'product-images', previousImagePath).catch(() => {});
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'products.updatedToast');
  } catch (error) {
    if (ownerSupabase && newlyUploadedPath && !dbUpdated) {
      await removePrivateImage(ownerSupabase, 'product-images', newlyUploadedPath).catch(() => {});
    }
    return mapServerError(error);
  }
}

export async function setProductActiveAction(
  productId: string,
  isActive: boolean,
): Promise<ActionResult> {
  try {
    const owner = await requireAuthenticatedOwner();

    const { error } = await owner.supabase
      .from('products')
      .update({
        is_active: isActive,
        archived_at: isActive ? null : new Date().toISOString(),
      })
      .eq('id', productId);

    if (error) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, isActive ? 'products.unarchivedToast' : 'products.archivedToast');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function addProductBarcodeAction(
  input: ProductBarcodeInput,
): Promise<ActionResult<{ id: string }>> {
  const parsed = productBarcodeSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  const bcCheck = resolvePersistedBarcode(parsed.data.barcode, parsed.data.symbology);
  if (!bcCheck.ok) {
    return validationErr({ barcode: [bcCheck.messageKey] });
  }

  try {
    const owner = await requireAuthenticatedOwner();

    const conflict = await findBarcodeIdentityConflict(
      owner.supabase,
      bcCheck.barcode,
      bcCheck.symbology,
      parsed.data.productId,
    );
    if (conflict) {
      return identityConflictResult(conflict);
    }

    if (parsed.data.isPrimary) {
      await owner.supabase
        .from('product_barcodes')
        .update({ is_primary: false })
        .eq('product_id', parsed.data.productId)
        .eq('is_primary', true);
    }

    const { data, error } = await owner.supabase
      .from('product_barcodes')
      .insert({
        product_id: parsed.data.productId,
        barcode: bcCheck.barcode,
        symbology: bcCheck.symbology,
        is_primary: parsed.data.isPrimary,
      })
      .select('id')
      .single();

    if (error || !data) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk({ id: data.id }, 'products.barcodeAdded');
  } catch (error) {
    return mapServerError(error);
  }
}

/**
 * Lets the Owner explicitly classify a legacy `UNKNOWN` barcode. The symbology is never guessed:
 * it must be supplied, only `UNKNOWN` rows are eligible (typed identities are immutable here), and
 * the stored payload must be a valid instance of the chosen symbology. PostgreSQL recomputes the
 * identity key and rejects any resulting identity collision.
 */
export async function classifyLegacyBarcodeAction(
  input: ClassifyBarcodeInput,
): Promise<ActionResult> {
  const parsed = classifyBarcodeSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();

    const { data: row, error: fetchError } = await owner.supabase
      .from('product_barcodes')
      .select('id, product_id, barcode, symbology')
      .eq('id', parsed.data.barcodeId)
      .single();
    if (fetchError || !row) {
      return mapServerError(fetchError);
    }
    if (row.symbology !== 'UNKNOWN') {
      return validationErr({ symbology: ['barcode.alreadyClassified'] });
    }

    const check = validateBarcodeFormat(row.barcode, {
      source: 'camera',
      symbologyHint: parsed.data.symbology,
    });
    if (!check.valid) {
      return validationErr({ symbology: [getBarcodeReasonMessageKey(check.reason)] });
    }

    const conflict = await findBarcodeIdentityConflict(
      owner.supabase,
      row.barcode,
      parsed.data.symbology,
      row.product_id,
    );
    if (conflict) {
      return identityConflictResult(conflict);
    }

    const { error } = await owner.supabase
      .from('product_barcodes')
      .update({ symbology: parsed.data.symbology })
      .eq('id', row.id);
    if (error) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'products.updatedToast');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function setPrimaryBarcodeAction(
  productId: string,
  barcodeId: string,
): Promise<ActionResult> {
  try {
    const owner = await requireAuthenticatedOwner();
    await owner.supabase
      .from('product_barcodes')
      .update({ is_primary: false })
      .eq('product_id', productId)
      .eq('is_primary', true);

    const { error } = await owner.supabase
      .from('product_barcodes')
      .update({ is_primary: true })
      .eq('id', barcodeId)
      .eq('product_id', productId);

    if (error) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'products.updatedToast');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function deleteProductBarcodeAction(barcodeId: string): Promise<ActionResult> {
  try {
    const owner = await requireAuthenticatedOwner();
    const { error } = await owner.supabase.from('product_barcodes').delete().eq('id', barcodeId);

    if (error) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'products.barcodeRemoved');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function addProductConversionAction(
  input: ProductConversionInput,
): Promise<ActionResult<{ id: string }>> {
  const parsed = productConversionSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();
    const { data, error } = await owner.supabase
      .from('product_unit_conversions')
      .insert({
        product_id: parsed.data.productId,
        from_unit_id: parsed.data.fromUnitId,
        conversion_factor: Number(parsed.data.conversionFactor),
      })
      .select('id')
      .single();

    if (error || !data) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk({ id: data.id }, 'products.conversionAdded');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function deleteProductConversionAction(conversionId: string): Promise<ActionResult> {
  try {
    const owner = await requireAuthenticatedOwner();
    const { error } = await owner.supabase
      .from('product_unit_conversions')
      .delete()
      .eq('id', conversionId);

    if (error) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'products.conversionRemoved');
  } catch (error) {
    return mapServerError(error);
  }
}
