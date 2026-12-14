import {
  ArrowDownToLine,
  ArrowUpFromLine,
  BarChart3,
  CalendarClock,
  ClipboardCheck,
  FileSpreadsheet,
  FolderTree,
  History,
  LayoutDashboard,
  Package,
  Settings,
  SlidersHorizontal,
  Truck,
} from 'lucide-react';
import type { NavIconName } from '@/lib/constants/navigation';
import { cn } from '@/lib/utils/cn';

const ICON_MAP: Record<NavIconName, typeof LayoutDashboard> = {
  'layout-dashboard': LayoutDashboard,
  package: Package,
  'folder-tree': FolderTree,
  'arrow-down-to-line': ArrowDownToLine,
  'arrow-up-from-line': ArrowUpFromLine,
  'sliders-horizontal': SlidersHorizontal,
  'clipboard-check': ClipboardCheck,
  history: History,
  truck: Truck,
  'calendar-clock': CalendarClock,
  'file-spreadsheet': FileSpreadsheet,
  'bar-chart-3': BarChart3,
  settings: Settings,
};

export interface NavIconProps {
  name: NavIconName;
  className?: string;
}

export function NavIcon({ name, className }: NavIconProps) {
  const Icon = ICON_MAP[name];
  return <Icon className={cn('h-4 w-4 shrink-0', className)} aria-hidden="true" />;
}
