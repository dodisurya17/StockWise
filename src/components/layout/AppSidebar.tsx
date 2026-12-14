'use client';

import { Boxes, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { NavIcon } from '@/components/navigation/NavIcon';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import {
  MAIN_NAV_ITEMS,
  type NavGroupKey,
  type NavItemConfig,
  filterNavItemsByFeatures,
} from '@/lib/constants/navigation';
import type { V1FeatureKey } from '@/lib/constants/features';
import { Link, usePathname } from '@/lib/i18n/navigation';
import { cn } from '@/lib/utils/cn';

const NAV_GROUP_ORDER: readonly NavGroupKey[] = [
  'overview',
  'catalog',
  'transactions',
  'operations',
  'system',
];

export interface AppSidebarProps {
  collapsed: boolean;
  onToggleCollapse: () => void;
  businessName?: string;
  locationName?: string;
  ownerName?: string;
  enabledFeatures?: Partial<Record<V1FeatureKey, boolean>>;
  navItems?: readonly NavItemConfig[];
}

export function AppSidebar({
  collapsed,
  onToggleCollapse,
  businessName,
  locationName,
  ownerName,
  enabledFeatures,
  navItems = MAIN_NAV_ITEMS,
}: AppSidebarProps) {
  const t = useTranslations();
  const pathname = usePathname();

  const visibleItems = filterNavItemsByFeatures(navItems, enabledFeatures);
  const groupedItems = NAV_GROUP_ORDER.map((group) => ({
    group,
    items: visibleItems.filter((item) => item.group === group),
  })).filter((section) => section.items.length > 0);

  return (
    <TooltipProvider delayDuration={150}>
      <aside
        aria-label={t('nav.sidebar.navigationAriaLabel')}
        className={cn(
          'bg-sidebar border-sidebar-border hidden shrink-0 flex-col border-r transition-[width] duration-200 lg:flex',
          collapsed ? 'w-[72px]' : 'w-[248px]',
        )}
      >
        <div
          className={cn(
            'border-sidebar-border flex h-16 items-center border-b px-4',
            collapsed ? 'justify-center' : 'justify-between',
          )}
        >
          <Link
            href="/dashboard"
            className="text-foreground flex min-w-0 items-center gap-2.5 rounded-md font-semibold focus-visible:outline-none"
          >
            <span className="bg-primary text-primary-foreground flex h-8 w-8 shrink-0 items-center justify-center rounded-md">
              <Boxes className="h-4 w-4" aria-hidden="true" />
            </span>
            {!collapsed ? (
              <span className="truncate text-base tracking-tight">{t('app.name')}</span>
            ) : null}
          </Link>

          {!collapsed ? (
            <Button
              variant="ghost"
              size="icon"
              onClick={onToggleCollapse}
              aria-label={t('nav.sidebar.collapse')}
              className="text-muted-foreground h-8 w-8 shrink-0"
            >
              <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
            </Button>
          ) : null}
        </div>

        <nav className="flex-1 space-y-5 overflow-y-auto px-3 py-4">
          {groupedItems.map(({ group, items }, sectionIndex) => (
            <div key={group} className="space-y-1">
              {!collapsed ? (
                <p className="text-muted-foreground px-2.5 pb-1 text-[11px] font-semibold tracking-wider uppercase">
                  {t(`nav.groups.${group}`)}
                </p>
              ) : sectionIndex > 0 ? (
                <Separator className="my-2" />
              ) : null}

              <ul className="space-y-0.5">
                {items.map((item) => (
                  <SidebarNavItem
                    key={item.id}
                    item={item}
                    label={t(item.labelKey)}
                    isActive={pathname === item.href || pathname.startsWith(`${item.href}/`)}
                    collapsed={collapsed}
                  />
                ))}
              </ul>
            </div>
          ))}
        </nav>

        <div className="border-sidebar-border border-t p-3">
          {collapsed ? (
            <div className="flex justify-center">
              <Button
                variant="ghost"
                size="icon"
                onClick={onToggleCollapse}
                aria-label={t('nav.sidebar.expand')}
                className="text-muted-foreground h-9 w-9"
              >
                <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
              </Button>
            </div>
          ) : (
            <div className="bg-secondary/70 rounded-md px-3 py-2.5">
              <p className="text-foreground truncate text-xs font-medium">
                {businessName || locationName || t('foundation.defaultLocation')}
              </p>
              <p className="text-muted-foreground mt-0.5 truncate text-[11px]">
                {ownerName || t('foundation.ownerMode')}
              </p>
            </div>
          )}
        </div>
      </aside>
    </TooltipProvider>
  );
}

interface SidebarNavItemProps {
  item: NavItemConfig;
  label: string;
  isActive: boolean;
  collapsed: boolean;
}

function SidebarNavItem({ item, label, isActive, collapsed }: SidebarNavItemProps) {
  const linkElement = (
    <Link
      href={item.href}
      aria-current={isActive ? 'page' : undefined}
      className={cn(
        'flex items-center gap-3 rounded-md px-2.5 py-2 text-sm font-medium transition-colors',
        collapsed && 'justify-center px-0',
        isActive
          ? 'bg-sidebar-accent text-sidebar-accent-foreground'
          : 'text-muted-foreground hover:bg-secondary hover:text-foreground',
      )}
    >
      <NavIcon name={item.icon} />
      {!collapsed ? (
        <span className="truncate">{label}</span>
      ) : (
        <span className="sr-only">{label}</span>
      )}
    </Link>
  );

  if (!collapsed) {
    return <li>{linkElement}</li>;
  }

  return (
    <li>
      <Tooltip>
        <TooltipTrigger asChild>{linkElement}</TooltipTrigger>
        <TooltipContent side="right">{label}</TooltipContent>
      </Tooltip>
    </li>
  );
}
