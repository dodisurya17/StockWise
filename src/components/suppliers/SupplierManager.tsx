'use client';

import * as React from 'react';
import { Eye, Loader2, Pencil, Plus, Trash2, Truck } from 'lucide-react';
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
  createSupplierAction,
  deleteSupplierAction,
  updateSupplierAction,
} from '@/lib/actions/suppliers';
import { Link, useRouter } from '@/lib/i18n/navigation';

export interface SupplierRecord {
  id: string;
  name: string;
  contactPerson: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  notes: string | null;
  isActive: boolean;
}

export interface SupplierManagerProps {
  suppliers: SupplierRecord[];
}

export function SupplierManager({ suppliers }: SupplierManagerProps) {
  const t = useTranslations();
  const router = useRouter();

  const [query, setQuery] = React.useState('');
  const [formOpen, setFormOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<SupplierRecord | null>(null);
  const [deleting, setDeleting] = React.useState<SupplierRecord | null>(null);
  const [pending, setPending] = React.useState(false);

  const [name, setName] = React.useState('');
  const [contactPerson, setContactPerson] = React.useState('');
  const [phone, setPhone] = React.useState('');
  const [email, setEmail] = React.useState('');
  const [address, setAddress] = React.useState('');
  const [notes, setNotes] = React.useState('');
  const [isActive, setIsActive] = React.useState(true);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return suppliers;
    return suppliers.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        (s.contactPerson?.toLowerCase().includes(q) ?? false) ||
        (s.phone?.toLowerCase().includes(q) ?? false),
    );
  }, [suppliers, query]);

  function openCreate() {
    setEditing(null);
    setName('');
    setContactPerson('');
    setPhone('');
    setEmail('');
    setAddress('');
    setNotes('');
    setIsActive(true);
    setFormOpen(true);
  }

  function openEdit(supplier: SupplierRecord) {
    setEditing(supplier);
    setName(supplier.name);
    setContactPerson(supplier.contactPerson ?? '');
    setPhone(supplier.phone ?? '');
    setEmail(supplier.email ?? '');
    setAddress(supplier.address ?? '');
    setNotes(supplier.notes ?? '');
    setIsActive(supplier.isActive);
    setFormOpen(true);
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    const payload = { name, contactPerson, phone, email, address, notes, isActive };
    const res = editing
      ? await updateSupplierAction(editing.id, payload)
      : await createSupplierAction(payload);
    setPending(false);

    if (!res.ok) {
      toast.error(t(res.messageKey));
      return;
    }

    toast.success(t(res.messageKey ?? 'suppliers.updatedToast'));
    setFormOpen(false);
    router.refresh();
  }

  async function handleDelete() {
    if (!deleting) return;
    setPending(true);
    const res = await deleteSupplierAction(deleting.id);
    setPending(false);

    if (!res.ok) {
      toast.error(t(res.messageKey));
      return;
    }

    toast.success(t('suppliers.deletedToast'));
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
          <span>{t('suppliers.addSupplier')}</span>
        </Button>
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          icon={<Truck className="h-5 w-5" aria-hidden="true" />}
          title={t('suppliers.emptyTitle')}
          description={t('suppliers.emptyDescription')}
          action={
            <Button type="button" onClick={openCreate}>
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>{t('suppliers.addSupplier')}</span>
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
                    <TableHead>{t('suppliers.name')}</TableHead>
                    <TableHead>{t('suppliers.contactPerson')}</TableHead>
                    <TableHead>{t('suppliers.phone')}</TableHead>
                    <TableHead>{t('common.status')}</TableHead>
                    <TableHead className="text-right">{t('common.actions')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.map((s) => (
                    <TableRow key={s.id}>
                      <TableCell>
                        <Link
                          href={`/suppliers/${s.id}`}
                          className="text-foreground hover:text-primary font-medium hover:underline"
                        >
                          {s.name}
                        </Link>
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {s.contactPerson ?? '—'}
                      </TableCell>
                      <TableCell className="text-muted-foreground">{s.phone ?? '—'}</TableCell>
                      <TableCell>
                        <StatusBadge
                          tone={s.isActive ? 'success' : 'neutral'}
                          label={s.isActive ? t('common.active') : t('common.inactive')}
                        />
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex items-center gap-1">
                          <Button variant="ghost" size="sm" asChild>
                            <Link href={`/suppliers/${s.id}`}>
                              <Eye className="h-4 w-4" aria-hidden="true" />
                              <span className="sr-only">{t('common.viewDetail')}</span>
                            </Link>
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => openEdit(s)}
                          >
                            <Pencil className="h-4 w-4" aria-hidden="true" />
                            <span>{t('common.edit')}</span>
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => setDeleting(s)}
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
              {filtered.map((s) => (
                <div key={s.id} className="space-y-2 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <Link
                        href={`/suppliers/${s.id}`}
                        className="text-foreground block truncate font-medium hover:underline"
                      >
                        {s.name}
                      </Link>
                      <p className="text-muted-foreground text-xs">
                        {s.contactPerson ?? '—'} · {s.phone ?? '—'}
                      </p>
                    </div>
                    <StatusBadge
                      tone={s.isActive ? 'success' : 'neutral'}
                      label={s.isActive ? t('common.active') : t('common.inactive')}
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="outline" size="sm" asChild>
                      <Link href={`/suppliers/${s.id}`}>{t('common.viewDetail')}</Link>
                    </Button>
                    <Button type="button" variant="outline" size="sm" onClick={() => openEdit(s)}>
                      {t('common.edit')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setDeleting(s)}
                      className="text-destructive hover:text-destructive"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t('common.delete')}</span>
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
              {editing ? t('suppliers.editSupplier') : t('suppliers.addSupplier')}
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSubmit} className="space-y-4">
            <FormField id="sup-name" label={t('suppliers.name')} required>
              <Input
                id="sup-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                disabled={pending}
              />
            </FormField>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <FormField id="sup-contact" label={t('suppliers.contactPerson')}>
                <Input
                  id="sup-contact"
                  value={contactPerson}
                  onChange={(e) => setContactPerson(e.target.value)}
                  disabled={pending}
                />
              </FormField>
              <FormField id="sup-phone" label={t('suppliers.phone')}>
                <Input
                  id="sup-phone"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  disabled={pending}
                />
              </FormField>
            </div>

            <FormField id="sup-email" label={t('suppliers.email')}>
              <Input
                id="sup-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={pending}
              />
            </FormField>

            <FormField id="sup-address" label={t('suppliers.address')}>
              <Textarea
                id="sup-address"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                disabled={pending}
              />
            </FormField>

            <FormField id="sup-notes" label={t('common.notes')}>
              <Textarea
                id="sup-notes"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                disabled={pending}
              />
            </FormField>

            <div className="flex items-center gap-2">
              <Checkbox
                id="sup-active"
                checked={isActive}
                onChange={(e) => setIsActive(e.target.checked)}
                disabled={pending}
              />
              <Label htmlFor="sup-active">{t('common.active')}</Label>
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
        title={t('suppliers.deleteConfirmTitle')}
        description={t('suppliers.deleteConfirmDescription')}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        destructive
        pending={pending}
        onConfirm={handleDelete}
      />
    </div>
  );
}
