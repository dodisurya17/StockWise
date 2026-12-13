'use client';

import dynamic from 'next/dynamic';
import { BarChart3 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { EmptyState } from '@/components/shared/EmptyState';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import type { DailyMovementPoint } from '@/lib/queries/inventory-metrics';

// Lazy-load Recharts inside a Client Component wrapper (never ssr: false in a Server Component).
const LazyRechartsBarChart = dynamic(
  () => import('./StockMovementChartInner').then((mod) => mod.StockMovementChartInner),
  {
    ssr: false,
    loading: () => <Skeleton className="h-64 w-full rounded-md" />,
  },
);

export interface StockMovementChartProps {
  data: DailyMovementPoint[];
}

export function StockMovementChart({ data }: StockMovementChartProps) {
  const t = useTranslations();

  const totalIn = data.reduce((sum, d) => sum + d.inCount, 0);
  const totalOut = data.reduce((sum, d) => sum + d.outCount, 0);
  const hasActivity = totalIn > 0 || totalOut > 0;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t('dashboard.movementChartTitle')}</CardTitle>
        <CardDescription>{t('dashboard.movementChartDescription')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {!hasActivity ? (
          <EmptyState
            icon={<BarChart3 className="h-5 w-5" aria-hidden="true" />}
            title={t('states.emptyTitle')}
            description={t('dashboard.movementChartEmpty')}
          />
        ) : (
          <>
            <div aria-hidden="true">
              <LazyRechartsBarChart
                data={data}
                inLabel={t('dashboard.chartInLabel')}
                outLabel={t('dashboard.chartOutLabel')}
              />
            </div>

            {/* Accessible textual summary for screen readers and quick scanning */}
            <p className="text-muted-foreground text-xs">
              {t('dashboard.movementChartSummary', { inCount: totalIn, outCount: totalOut })}
            </p>
            <table className="sr-only">
              <caption>{t('dashboard.movementChartTitle')}</caption>
              <thead>
                <tr>
                  <th>{t('common.date')}</th>
                  <th>{t('dashboard.chartInLabel')}</th>
                  <th>{t('dashboard.chartOutLabel')}</th>
                </tr>
              </thead>
              <tbody>
                {data.map((point) => (
                  <tr key={point.date}>
                    <td>{point.date}</td>
                    <td>{point.inCount}</td>
                    <td>{point.outCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </CardContent>
    </Card>
  );
}
