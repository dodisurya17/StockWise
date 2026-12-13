'use server';

import { revalidatePath } from 'next/cache';
import { mapServerError } from '@/lib/actions/error-mapper';
import { type ActionResult, actionOk, validationErr } from '@/lib/actions/result';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import { type CategoryFormInput, categoryFormSchema } from '@/lib/validations/master-data';

export async function createCategoryAction(
  input: CategoryFormInput,
): Promise<ActionResult<{ id: string }>> {
  const parsed = categoryFormSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();
    const { data, error } = await owner.supabase
      .from('categories')
      .insert({
        name: parsed.data.name,
        parent_id: parsed.data.parentId || null,
        description: parsed.data.description || null,
        is_active: parsed.data.isActive,
      })
      .select('id')
      .single();

    if (error || !data) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk({ id: data.id }, 'categories.createdToast');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function updateCategoryAction(
  categoryId: string,
  input: CategoryFormInput,
): Promise<ActionResult> {
  const parsed = categoryFormSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();
    const { error } = await owner.supabase
      .from('categories')
      .update({
        name: parsed.data.name,
        parent_id: parsed.data.parentId || null,
        description: parsed.data.description || null,
        is_active: parsed.data.isActive,
      })
      .eq('id', categoryId);

    if (error) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'categories.updatedToast');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function deleteCategoryAction(categoryId: string): Promise<ActionResult> {
  try {
    const owner = await requireAuthenticatedOwner();
    const { error } = await owner.supabase.from('categories').delete().eq('id', categoryId);

    if (error) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'categories.deletedToast');
  } catch (error) {
    return mapServerError(error);
  }
}
