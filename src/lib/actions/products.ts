'use server';

import { revalidatePath } from 'next/cache';
import { mapServerError } from '@/lib/actions/error-mapper';
import { type ActionResult, actionErr, actionOk, validationErr } from '@/lib/actions/result';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import { removePrivateImage, uploadPrivateImage } from '@/lib/storage/images-server';
import {
  type ProductBarcodeInput,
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
  });
}

export async function createProductAction(
  formData: FormData,
): Promise<ActionResult<{ id: string }>> {
  const parsed = parseProductFormData(formData);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  let ownerSupabase: Awaited<ReturnType<typeof requireAuthenticatedOwner>>['supabase'] | null =
    null;
  let uploadedImagePath: string | null = null;
  let imageCommitted = false;

  try {
    const owner = await requireAuthenticatedOwner();
    ownerSupabase = owner.supabase;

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

    if (parsed.data.primaryBarcode) {
      const { error: bcError } = await owner.supabase.from('product_barcodes').insert({
        product_id: data.id,
        barcode: parsed.data.primaryBarcode,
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

  try {
    const owner = await requireAuthenticatedOwner();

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
        barcode: parsed.data.barcode,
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
