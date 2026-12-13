import { ClipboardCheck, Plus } from 'lucide-react';
import { getTranslations } from 'next-intl/server';
import { PageHeader } from '@/components/layout/PageHeader';
import { EmptyState } from '@/components/shared/EmptyState';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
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

export default async function StockOpnamePage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const [context, t] = await Promise.all([
    requireAuthenticatedAppContext(),
    getTranslations({ locale }),
  ]);

  const [countsRes, itemsRes] = await Promise.all([
    context.owner.supabase
      .from('stock_counts')
      .select('id, count_number, status, notes, created_at, completed_at, posted_transaction_id')
      .order('created_at', { ascending: false })
      .limit(50),
    context.owner.supabase.from('stock_count_items').select('stock_count_id, counted_quantity'),
  ]);

  const statsMap = new Map<string, { total: number; counted: number }>();
  for (const row of itemsRes.data ?? []) {
    const entry = statsMap.get(row.stock_count_id) ?? { total: 0, counted: 0 };
    entry.total += 1;
    if (row.counted_quantity !== null) entry.counted += 1;
    statsMap.set(row.stock_count_id, entry);
  }

  const sessions = countsRes.data ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('pages.stockOpname.title')}
        description={t('pages.stockOpname.description')}
        actions={
          <Button asChild>
            <Link href="/stock-opname/new">
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>{t('stockOpname.createSession')}</span>
            </Link>
          </Button>
        }
      />

      {sessions.length === 0 ? (
        <EmptyState
          icon={<ClipboardCheck className="h-5 w-5" aria-hidden="true" />}
          title={t('stockOpname.emptyTitle')}
          description={t('stockOpname.emptyDescription')}
          action={
            <Button asChild>
              <Link href="/stock-opname/new">
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>{t('stockOpname.createSession')}</span>
              </Link>
            </Button>
          }
        />
      ) : (
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('stockOpname.countNumber')}</TableHead>
                  <TableHead>{t('common.status')}</TableHead>
                  <TableHead>{t('history.itemsCount')}</TableHead>
                  <TableHead>{t('common.date')}</TableHead>
                  <TableHead className="text-right">{t('common.actions')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sessions.map((sc) => {
                  const st = statsMap.get(sc.id) ?? { total: 0, counted: 0 };
                  return (
                    <TableRow key={sc.id}>
                      <TableCell className="font-mono text-xs font-semibold">
                        <Link
                          href={`/stock-opname/${sc.id}`}
                          className="text-primary hover:underline"
                        >
                          {sc.count_number}
                        </Link>
                      </TableCell>
                      <TableCell>
                        <StatusBadge
                          tone={
                            sc.status === 'posted'
                              ? 'success'
                              : sc.status === 'cancelled'
                                ? 'neutral'
                                : 'info'
                          }
                          label={t(`status.${sc.status}`)}
                        />
                      </TableCell>
                      <TableCell className="text-muted-foreground text-xs tabular-nums">
                        {t('stockOpname.progress', { counted: st.counted, total: st.total })}
                      </TableCell>
                      <TableCell className="text-muted-foreground text-xs">
                        {formatDateTime(sc.created_at, {
                          locale: locale as AppLocale,
                          timeZone: context.settings.timezone,
                        })}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button variant="ghost" size="sm" asChild>
                          <Link href={`/stock-opname/${sc.id}`}>{t('common.viewDetail')}</Link>
                        </Button>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
