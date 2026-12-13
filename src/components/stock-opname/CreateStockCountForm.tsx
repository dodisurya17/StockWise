'use client';

import * as React from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { FormField } from '@/components/shared/FormField';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { createStockCountSessionAction } from '@/lib/actions/stock-counts';
import { Link, useRouter } from '@/lib/i18n/navigation';

export interface CreateStockCountFormProps {
  categories: { id: string; name: string }[];
  products: { id: string; sku: string; name: string }[];
}

export function CreateStockCountForm({ categories, products }: CreateStockCountFormProps) {
  const t = useTranslations();
  const router = useRouter();

  const [scope, setScope] = React.useState<'all_active' | 'category' | 'selected'>('all_active');
  const [categoryId, setCategoryId] = React.useState(categories[0]?.id ?? '');
  const [selectedIds, setSelectedIds] = React.useState<Set<string>>(() => new Set());
  const [notes, setNotes] = React.useState('');
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  function toggleProduct(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);

    if (scope === 'category' && !categoryId) {
      setError(t('validation.required'));
      return;
    }

    if (scope === 'selected' && selectedIds.size === 0) {
      setError(t('validation.minOneItem'));
      return;
    }

    setPending(true);
    try {
      const res = await createStockCountSessionAction({
        scope,
        categoryId: scope === 'category' ? categoryId : undefined,
        productIds: scope === 'selected' ? Array.from(selectedIds) : undefined,
        notes,
      });

      if (!res.ok) {
        setError(t(res.messageKey));
        toast.error(t(res.messageKey));
        return;
      }

      router.push(`/stock-opname/${res.data.id}`);
      router.refresh();
    } catch {
      setError(t('errors.internal'));
      toast.error(t('errors.internal'));
    } finally {
      setPending(false);
    }
  }

  const canSubmit =
    !pending &&
    (scope === 'all_active' ||
      (scope === 'category' && Boolean(categoryId)) ||
      (scope === 'selected' && selectedIds.size > 0));

  return (
    <Card>
      <CardContent className="pt-6">
        <form onSubmit={handleSubmit} className="max-w-2xl space-y-5">
          {error ? (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}

          <FormField id="opname-scope" label={t('stockOpname.scope')} required>
            <Select
              id="opname-scope"
              value={scope}
              onChange={(e) => setScope(e.target.value as 'all_active' | 'category' | 'selected')}
              disabled={pending}
            >
              <option value="all_active">{t('stockOpname.scopeAllActive')}</option>
              <option value="category">{t('stockOpname.scopeCategory')}</option>
              <option value="selected">{t('stockOpname.scopeSelected')}</option>
            </Select>
          </FormField>

          {scope === 'category' ? (
            <FormField id="opname-category" label={t('products.category')} required>
              {categories.length === 0 ? (
                <p className="text-muted-foreground border-border rounded-md border px-3 py-2 text-sm">
                  {t('categories.emptyTitle')}
                </p>
              ) : (
                <Select
                  id="opname-category"
                  value={categoryId}
                  onChange={(e) => setCategoryId(e.target.value)}
                  disabled={pending}
                  required
                >
                  {categories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.name}
                    </option>
                  ))}
                </Select>
              )}
            </FormField>
          ) : null}

          {scope === 'selected' ? (
            <div className="border-border max-h-64 space-y-2 overflow-y-auto rounded-lg border p-3">
              {products.length === 0 ? (
                <p className="text-muted-foreground py-2 text-center text-sm">
                  {t('products.emptyTitle')}
                </p>
              ) : (
                products.map((prod) => (
                  <div key={prod.id} className="flex items-center gap-2.5 text-sm">
                    <Checkbox
                      id={`opname-prod-${prod.id}`}
                      checked={selectedIds.has(prod.id)}
                      onChange={() => toggleProduct(prod.id)}
                      disabled={pending}
                    />
                    <Label htmlFor={`opname-prod-${prod.id}`} className="font-normal">
                      <span className="text-muted-foreground font-mono text-xs">{prod.sku}</span> —{' '}
                      {prod.name}
                    </Label>
                  </div>
                ))
              )}
            </div>
          ) : null}

          <FormField id="opname-notes" label={t('common.notes')}>
            <Textarea
              id="opname-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              disabled={pending}
            />
          </FormField>

          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" asChild>
              <Link href="/stock-opname">{t('common.cancel')}</Link>
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
              <span>{t('stockOpname.createSession')}</span>
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
