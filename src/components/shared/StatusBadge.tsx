import { AlertCircle, AlertTriangle, CheckCircle2, Clock, Info, XCircle } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils/cn';

export type StatusTone = 'success' | 'warning' | 'danger' | 'info' | 'neutral';

const TONE_CONFIG: Record<
  StatusTone,
  {
    variant: 'success' | 'warning' | 'destructive' | 'info' | 'secondary';
    Icon: typeof CheckCircle2;
  }
> = {
  success: { variant: 'success', Icon: CheckCircle2 },
  warning: { variant: 'warning', Icon: AlertTriangle },
  danger: { variant: 'destructive', Icon: XCircle },
  info: { variant: 'info', Icon: Info },
  neutral: { variant: 'secondary', Icon: Clock },
};

export interface StatusBadgeProps {
  tone: StatusTone;
  label: string;
  className?: string;
}

/**
 * Displays status using both an icon and explicit text label so color is never
 * the sole status indicator (Master Spec G6).
 */
export function StatusBadge({ tone, label, className }: StatusBadgeProps) {
  const { variant, Icon } = TONE_CONFIG[tone];

  return (
    <Badge variant={variant} className={cn('gap-1.5', className)}>
      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{label}</span>
    </Badge>
  );
}

export function ErrorIndicatorIcon({ className }: { className?: string }) {
  return <AlertCircle className={cn('h-4 w-4 shrink-0', className)} aria-hidden="true" />;
}
