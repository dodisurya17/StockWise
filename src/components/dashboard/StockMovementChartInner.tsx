'use client';

import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { DailyMovementPoint } from '@/lib/queries/inventory-metrics';

export interface StockMovementChartInnerProps {
  data: DailyMovementPoint[];
  inLabel: string;
  outLabel: string;
}

export function StockMovementChartInner({ data, inLabel, outLabel }: StockMovementChartInnerProps) {
  const chartData = data.map((d) => ({
    label: d.date.slice(5), // MM-DD compact axis label
    fullDate: d.date,
    inCount: d.inCount,
    outCount: d.outCount,
  }));

  return (
    <div className="h-64 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart
          data={chartData}
          accessibilityLayer={false}
          margin={{ top: 8, right: 8, left: -16, bottom: 0 }}
        >
          <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" vertical={false} />
          <XAxis
            dataKey="label"
            tick={{ fontSize: 11, fill: '#475569' }}
            tickLine={false}
            axisLine={{ stroke: '#E2E8F0' }}
          />
          <YAxis
            allowDecimals={false}
            tick={{ fontSize: 11, fill: '#475569' }}
            tickLine={false}
            axisLine={false}
          />
          <Tooltip
            contentStyle={{
              backgroundColor: '#FFFFFF',
              borderColor: '#E2E8F0',
              borderRadius: '0.5rem',
              fontSize: '12px',
            }}
          />
          <Legend wrapperStyle={{ fontSize: '12px' }} />
          <Bar dataKey="inCount" name={inLabel} fill="#16A34A" radius={[4, 4, 0, 0]} />
          <Bar dataKey="outCount" name={outLabel} fill="#2563EB" radius={[4, 4, 0, 0]} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
