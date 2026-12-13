import { getTranslations } from 'next-intl/server';
import { CategoryManager } from '@/components/categories/CategoryManager';
import { PageHeader } from '@/components/layout/PageHeader';
import { requireAuthenticatedAppContext } from '@/lib/queries/app-context';

export const dynamic = 'force-dynamic';

export default async function CategoriesPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const [context, t] = await Promise.all([
    requireAuthenticatedAppContext(),
    getTranslations({ locale }),
  ]);

  const [categoriesRes, productsRes] = await Promise.all([
    context.owner.supabase
      .from('categories')
      .select('id, name, parent_id, description, is_active')
      .order('name', { ascending: true }),
    context.owner.supabase.from('products').select('category_id'),
  ]);

  const counts = new Map<string, number>();
  for (const row of productsRes.data ?? []) {
    if (row.category_id) {
      counts.set(row.category_id, (counts.get(row.category_id) ?? 0) + 1);
    }
  }

  const rawCategories = categoriesRes.data ?? [];
  const nameById = new Map(rawCategories.map((c) => [c.id, c.name]));

  const categories = rawCategories.map((c) => ({
    id: c.id,
    name: c.name,
    parentId: c.parent_id,
    parentName: c.parent_id ? (nameById.get(c.parent_id) ?? null) : null,
    description: c.description,
    isActive: c.is_active,
    productCount: counts.get(c.id) ?? 0,
  }));

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('pages.categories.title')}
        description={t('pages.categories.description')}
      />
      <CategoryManager categories={categories} />
    </div>
  );
}
