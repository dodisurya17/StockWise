'use client';

import * as React from 'react';
import { FolderTree, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { EmptyState } from '@/components/shared/EmptyState';
import { FormField } from '@/components/shared/FormField';
import { SearchInput } from '@/components/shared/SearchInput';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import {
  createCategoryAction,
  deleteCategoryAction,
  updateCategoryAction,
} from '@/lib/actions/categories';
import { useRouter } from '@/lib/i18n/navigation';

export interface CategoryRecord {
  id: string;
  name: string;
  parentId: string | null;
  parentName: string | null;
  description: string | null;
  isActive: boolean;
  productCount: number;
}

export interface CategoryManagerProps {
  categories: CategoryRecord[];
}

function collectDescendantIds(categories: CategoryRecord[], rootId: string): Set<string> {
  const result = new Set<string>([rootId]);
  let added = true;
  while (added) {
    added = false;
    for (const cat of categories) {
      if (cat.parentId && result.has(cat.parentId) && !result.has(cat.id)) {
        result.add(cat.id);
        added = true;
      }
    }
  }
  return result;
}

export function CategoryManager({ categories }: CategoryManagerProps) {
  const t = useTranslations();
  const router = useRouter();

  const [query, setQuery] = React.useState('');
  const [formOpen, setFormOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<CategoryRecord | null>(null);
  const [deleting, setDeleting] = React.useState<CategoryRecord | null>(null);
  const [pending, setPending] = React.useState(false);

  const [name, setName] = React.useState('');
  const [parentId, setParentId] = React.useState('');
  const [description, setDescription] = React.useState('');
  const [isActive, setIsActive] = React.useState(true);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return categories;
    return categories.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        (c.parentName?.toLowerCase().includes(q) ?? false) ||
        (c.description?.toLowerCase().includes(q) ?? false),
    );
  }, [categories, query]);

  const disallowedParents = React.useMemo(
    () => (editing ? collectDescendantIds(categories, editing.id) : new Set<string>()),
    [categories, editing],
  );

  function openCreate() {
    setEditing(null);
    setName('');
    setParentId('');
    setDescription('');
    setIsActive(true);
    setFormOpen(true);
  }

  function openEdit(cat: CategoryRecord) {
    setEditing(cat);
    setName(cat.name);
    setParentId(cat.parentId ?? '');
    setDescription(cat.description ?? '');
    setIsActive(cat.isActive);
    setFormOpen(true);
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    const payload = { name, parentId, description, isActive };
    const res = editing
      ? await updateCategoryAction(editing.id, payload)
      : await createCategoryAction(payload);
    setPending(false);

    if (!res.ok) {
      toast.error(t(res.messageKey));
      return;
    }

    toast.success(t(res.messageKey ?? 'categories.updatedToast'));
    setFormOpen(false);
    router.refresh();
  }

  async function handleDelete() {
    if (!deleting) return;
    setPending(true);
    const res = await deleteCategoryAction(deleting.id);
    setPending(false);

    if (!res.ok) {
      toast.error(t(res.messageKey));
      return;
    }

    toast.success(t('categories.deletedToast'));
    setDeleting(null);
    router.refresh();
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <SearchInput
          value={query}
          onChange={setQuery}
          placeholder={t('common.search')}
          ariaLabel={t('common.search')}
          clearLabel={t('common.clearSearch')}
          className="sm:max-w-xs"
        />
        <Button type="button" onClick={openCreate}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          <span>{t('categories.addCategory')}</span>
        </Button>
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          icon={<FolderTree className="h-5 w-5" aria-hidden="true" />}
          title={t('categories.emptyTitle')}
          description={t('categories.emptyDescription')}
          action={
            <Button type="button" onClick={openCreate}>
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>{t('categories.addCategory')}</span>
            </Button>
          }
        />
      ) : (
        <Card>
          <CardContent className="p-0">
            <div className="hidden md:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('categories.name')}</TableHead>
                    <TableHead>{t('categories.parent')}</TableHead>
                    <TableHead>{t('categories.productCount')}</TableHead>
                    <TableHead>{t('common.status')}</TableHead>
                    <TableHead className="text-right">{t('common.actions')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.map((cat) => (
                    <TableRow key={cat.id}>
                      <TableCell>
                        <p className="text-foreground font-medium">{cat.name}</p>
                        {cat.description ? (
                          <p className="text-muted-foreground line-clamp-1 text-xs">
                            {cat.description}
                          </p>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {cat.parentName ?? t('categories.noParent')}
                      </TableCell>
                      <TableCell className="tabular-nums">{cat.productCount}</TableCell>
                      <TableCell>
                        <StatusBadge
                          tone={cat.isActive ? 'success' : 'neutral'}
                          label={cat.isActive ? t('common.active') : t('common.inactive')}
                        />
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex items-center gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => openEdit(cat)}
                          >
                            <Pencil className="h-4 w-4" aria-hidden="true" />
                            <span>{t('common.edit')}</span>
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => setDeleting(cat)}
                            className="text-destructive hover:text-destructive"
                          >
                            <Trash2 className="h-4 w-4" aria-hidden="true" />
                            <span className="sr-only">{t('common.delete')}</span>
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            <div className="divide-border divide-y md:hidden">
              {filtered.map((cat) => (
                <div key={cat.id} className="space-y-2 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-foreground truncate font-medium">{cat.name}</p>
                      <p className="text-muted-foreground text-xs">
                        {cat.parentName ?? t('categories.noParent')} · {cat.productCount}{' '}
                        {t('nav.products')}
                      </p>
                    </div>
                    <StatusBadge
                      tone={cat.isActive ? 'success' : 'neutral'}
                      label={cat.isActive ? t('common.active') : t('common.inactive')}
                    />
                  </div>
                  <div className="flex items-center gap-2 pt-1">
                    <Button type="button" variant="outline" size="sm" onClick={() => openEdit(cat)}>
                      {t('common.edit')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setDeleting(cat)}
                      className="text-destructive hover:text-destructive"
                    >
                      {t('common.delete')}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      <Dialog open={formOpen} onOpenChange={(next) => !pending && setFormOpen(next)}>
        <DialogContent closeLabel={t('common.close')}>
          <DialogHeader>
            <DialogTitle>
              {editing ? t('categories.editCategory') : t('categories.addCategory')}
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSubmit} className="space-y-4">
            <FormField id="cat-name" label={t('categories.name')} required>
              <Input
                id="cat-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                disabled={pending}
              />
            </FormField>

            <FormField id="cat-parent" label={t('categories.parent')}>
              <Select
                id="cat-parent"
                value={parentId}
                onChange={(e) => setParentId(e.target.value)}
                disabled={pending}
              >
                <option value="">{t('categories.noParent')}</option>
                {categories
                  .filter((c) => !disallowedParents.has(c.id))
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
              </Select>
            </FormField>

            <FormField id="cat-desc" label={t('common.description')}>
              <Textarea
                id="cat-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                disabled={pending}
              />
            </FormField>

            <div className="flex items-center gap-2">
              <Checkbox
                id="cat-active"
                checked={isActive}
                onChange={(e) => setIsActive(e.target.checked)}
                disabled={pending}
              />
              <Label htmlFor="cat-active">{t('common.active')}</Label>
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setFormOpen(false)}
                disabled={pending}
              >
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={pending}>
                {pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
                <span>{t('common.save')}</span>
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={t('categories.deleteConfirmTitle')}
        description={t('categories.deleteConfirmDescription')}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        destructive
        pending={pending}
        onConfirm={handleDelete}
      />
    </div>
  );
}
