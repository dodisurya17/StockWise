import { getTranslations } from 'next-intl/server';
import { PageHeader } from '@/components/layout/PageHeader';
import { SupplierManager } from '@/components/suppliers/SupplierManager';
import { requireAuthenticatedAppContext } from '@/lib/queries/app-context';

export const dynamic = 'force-dynamic';

export default async function SuppliersPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const [context, t] = await Promise.all([
    requireAuthenticatedAppContext(),
    getTranslations({ locale }),
  ]);

  const { data } = await context.owner.supabase
    .from('suppliers')
    .select('id, name, contact_person, phone, email, address, notes, is_active')
    .order('name', { ascending: true });

  const suppliers = (data ?? []).map((s) => ({
    id: s.id,
    name: s.name,
    contactPerson: s.contact_person,
    phone: s.phone,
    email: s.email,
    address: s.address,
    notes: s.notes,
    isActive: s.is_active,
  }));

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('pages.suppliers.title')}
        description={t('pages.suppliers.description')}
      />
      <SupplierManager suppliers={suppliers} />
    </div>
  );
}
