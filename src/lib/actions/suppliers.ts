'use server';

import { revalidatePath } from 'next/cache';
import { mapServerError } from '@/lib/actions/error-mapper';
import { type ActionResult, actionOk, validationErr } from '@/lib/actions/result';
import { requireAuthenticatedOwner } from '@/lib/security/owner';
import { type SupplierFormInput, supplierFormSchema } from '@/lib/validations/master-data';

export async function createSupplierAction(
  input: SupplierFormInput,
): Promise<ActionResult<{ id: string }>> {
  const parsed = supplierFormSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();
    const { data, error } = await owner.supabase
      .from('suppliers')
      .insert({
        name: parsed.data.name,
        contact_person: parsed.data.contactPerson || null,
        phone: parsed.data.phone || null,
        email: parsed.data.email || null,
        address: parsed.data.address || null,
        notes: parsed.data.notes || null,
        is_active: parsed.data.isActive,
      })
      .select('id')
      .single();

    if (error || !data) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk({ id: data.id }, 'suppliers.createdToast');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function updateSupplierAction(
  supplierId: string,
  input: SupplierFormInput,
): Promise<ActionResult> {
  const parsed = supplierFormSchema.safeParse(input);
  if (!parsed.success) {
    return validationErr(parsed.error.flatten().fieldErrors);
  }

  try {
    const owner = await requireAuthenticatedOwner();
    const { error } = await owner.supabase
      .from('suppliers')
      .update({
        name: parsed.data.name,
        contact_person: parsed.data.contactPerson || null,
        phone: parsed.data.phone || null,
        email: parsed.data.email || null,
        address: parsed.data.address || null,
        notes: parsed.data.notes || null,
        is_active: parsed.data.isActive,
      })
      .eq('id', supplierId);

    if (error) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'suppliers.updatedToast');
  } catch (error) {
    return mapServerError(error);
  }
}

export async function deleteSupplierAction(supplierId: string): Promise<ActionResult> {
  try {
    const owner = await requireAuthenticatedOwner();
    const { error } = await owner.supabase.from('suppliers').delete().eq('id', supplierId);

    if (error) {
      return mapServerError(error);
    }

    revalidatePath('/', 'layout');
    return actionOk(undefined, 'suppliers.deletedToast');
  } catch (error) {
    return mapServerError(error);
  }
}
