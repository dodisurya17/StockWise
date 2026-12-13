import { ArrowLeft } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/layout/PageHeader';
import { EmptyState } from '@/components/shared/EmptyState';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { AppLocale } from '@/lib/constants/app';
import { formatDateTime } from '@/lib/i18n/format';
import { Link } from '@/lib/i18n/navigation';
import { requireAuthenticatedAppContext } from '@/lib/queries/app-context';

export const dynamic = 'force-dynamic';

export default async function SupplierDetailPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { locale, id } = await params;
  const [context, t] = await Promise.all([
    requireAuthenticatedAppContext(),
    getTranslations({ locale }),
  ]);

  const [supplierRes, txRes] = await Promise.all([
    context.owner.supabase
      .from('suppliers')
      .select('id, name, contact_person, phone, email, address, notes, is_active')
      .eq('id', id)
      .maybeSingle(),
    context.owner.supabase
      .from('inventory_transactions')
      .select('id, transaction_number, transaction_type, reference_number, posted_at, notes')
      .eq('supplier_id', id)
      .order('posted_at', { ascending: false })
      .limit(25),
  ]);

  if (!supplierRes.data) {
    notFound();
  }

  const supplier = supplierRes.data;
  const transactions = txRes.data ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        title={supplier.name}
        description={t('suppliers.supplierDetail')}
        actions={
          <Button variant="outline" size="sm" asChild>
            <Link href="/suppliers">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>{t('common.back')}</span>
            </Link>
          </Button>
        }
      />

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <CardTitle className="text-base">{t('suppliers.supplierDetail')}</CardTitle>
          <StatusBadge
            tone={supplier.is_active ? 'success' : 'neutral'}
            label={supplier.is_active ? t('common.active') : t('common.inactive')}
          />
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-1 gap-4 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-muted-foreground text-xs">{t('suppliers.contactPerson')}</dt>
              <dd className="text-foreground font-medium">{supplier.contact_person ?? '—'}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground text-xs">{t('suppliers.phone')}</dt>
              <dd className="text-foreground font-medium">{supplier.phone ?? '—'}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground text-xs">{t('suppliers.email')}</dt>
              <dd className="text-foreground font-medium">{supplier.email ?? '—'}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground text-xs">{t('suppliers.address')}</dt>
              <dd className="text-foreground font-medium">{supplier.address ?? '—'}</dd>
            </div>
            {supplier.notes ? (
              <div className="sm:col-span-2">
                <dt className="text-muted-foreground text-xs">{t('common.notes')}</dt>
                <dd className="text-foreground">{supplier.notes}</dd>
              </div>
            ) : null}
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('suppliers.transactionHistory')}</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {transactions.length === 0 ? (
            <div className="p-6">
              <EmptyState
                title={t('history.emptyTransactions')}
                description={t('states.emptyDescription')}
              />
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('history.transactionNumber')}</TableHead>
                  <TableHead>{t('transactions.referenceNumber')}</TableHead>
                  <TableHead>{t('history.postedAt')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {transactions.map((tx) => (
                  <TableRow key={tx.id}>
                    <TableCell className="font-mono text-xs font-medium">
                      <Link
                        href={`/stock-history/${tx.id}`}
                        className="text-primary hover:underline"
                      >
                        {tx.transaction_number}
                      </Link>
                    </TableCell>
                    <TableCell>{tx.reference_number ?? '—'}</TableCell>
                    <TableCell className="text-muted-foreground text-xs">
                      {formatDateTime(tx.posted_at, {
                        locale: locale as AppLocale,
                        timeZone: context.settings.timezone,
                      })}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
