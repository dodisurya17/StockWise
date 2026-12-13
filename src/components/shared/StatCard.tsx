import type * as React from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { cn } from '@/lib/utils/cn';

export type StatTone = 'default' | 'success' | 'warning' | 'danger' | 'info';

const TONE_ICON_STYLES: Record<StatTone, string> = {
  default: 'bg-secondary text-foreground',
  success: 'bg-emerald-50 text-emerald-700',
  warning: 'bg-amber-50 text-amber-700',
  danger: 'bg-red-50 text-red-700',
  info: 'bg-blue-50 text-blue-700',
};

export interface StatCardProps {
  label: string;
  value: string;
  helper?: string;
  icon?: React.ReactNode;
  tone?: StatTone;
  className?: string;
}

export function StatCard({
  label,
  value,
  helper,
  icon,
  tone = 'default',
  className,
}: StatCardProps) {
  return (
    <Card className={cn('h-full', className)}>
      <CardContent className="flex items-start justify-between gap-3 p-4 sm:p-5">
        <div className="min-w-0 space-y-1">
          <p className="text-muted-foreground truncate text-xs font-medium tracking-wide uppercase">
            {label}
          </p>
          <p className="text-foreground truncate text-xl font-semibold tracking-tight tabular-nums sm:text-2xl">
            {value}
          </p>
          {helper ? (
            <p className="text-muted-foreground text-xs leading-relaxed">{helper}</p>
          ) : null}
        </div>
        {icon ? (
          <div
            className={cn(
              'flex h-10 w-10 shrink-0 items-center justify-center rounded-lg',
              TONE_ICON_STYLES[tone],
            )}
            aria-hidden="true"
          >
            {icon}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
