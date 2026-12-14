import type { V1FeatureKey } from './features';

export type NavIconName =
  | 'layout-dashboard'
  | 'package'
  | 'folder-tree'
  | 'arrow-down-to-line'
  | 'arrow-up-from-line'
  | 'sliders-horizontal'
  | 'clipboard-check'
  | 'history'
  | 'truck'
  | 'calendar-clock'
  | 'file-spreadsheet'
  | 'bar-chart-3'
  | 'settings';

export type NavGroupKey = 'overview' | 'catalog' | 'transactions' | 'operations' | 'system';

export interface NavItemConfig {
  id: string;
  href: AppRoutePath;
  labelKey: string;
  icon: NavIconName;
  group: NavGroupKey;
  requiredFeature?: V1FeatureKey;
}

export const APP_ROUTES = {
  login: '/login',
  setup: '/setup',
  dashboard: '/dashboard',
  products: '/products',
  categories: '/categories',
  stockIn: '/stock-in',
  stockOut: '/stock-out',
  adjustments: '/adjustments',
  stockOpname: '/stock-opname',
  stockHistory: '/stock-history',
  suppliers: '/suppliers',
  expiry: '/expiry',
  importExport: '/import-export',
  reports: '/reports',
  settings: '/settings',
} as const;

export type AppRoutePath = (typeof APP_ROUTES)[keyof typeof APP_ROUTES];

export const MAIN_NAV_ITEMS: readonly NavItemConfig[] = [
  {
    id: 'dashboard',
    href: APP_ROUTES.dashboard,
    labelKey: 'nav.dashboard',
    icon: 'layout-dashboard',
    group: 'overview',
  },
  {
    id: 'products',
    href: APP_ROUTES.products,
    labelKey: 'nav.products',
    icon: 'package',
    group: 'catalog',
  },
  {
    id: 'categories',
    href: APP_ROUTES.categories,
    labelKey: 'nav.categories',
    icon: 'folder-tree',
    group: 'catalog',
  },
  {
    id: 'suppliers',
    href: APP_ROUTES.suppliers,
    labelKey: 'nav.suppliers',
    icon: 'truck',
    group: 'catalog',
  },
  {
    id: 'stock-in',
    href: APP_ROUTES.stockIn,
    labelKey: 'nav.stockIn',
    icon: 'arrow-down-to-line',
    group: 'transactions',
  },
  {
    id: 'stock-out',
    href: APP_ROUTES.stockOut,
    labelKey: 'nav.stockOut',
    icon: 'arrow-up-from-line',
    group: 'transactions',
  },
  {
    id: 'adjustments',
    href: APP_ROUTES.adjustments,
    labelKey: 'nav.adjustments',
    icon: 'sliders-horizontal',
    group: 'transactions',
  },
  {
    id: 'stock-opname',
    href: APP_ROUTES.stockOpname,
    labelKey: 'nav.stockOpname',
    icon: 'clipboard-check',
    group: 'operations',
  },
  {
    id: 'stock-history',
    href: APP_ROUTES.stockHistory,
    labelKey: 'nav.stockHistory',
    icon: 'history',
    group: 'operations',
  },
  {
    id: 'expiry',
    href: APP_ROUTES.expiry,
    labelKey: 'nav.expiryAlerts',
    icon: 'calendar-clock',
    group: 'operations',
    requiredFeature: 'expiry_tracking',
  },
  {
    id: 'import-export',
    href: APP_ROUTES.importExport,
    labelKey: 'nav.importExport',
    icon: 'file-spreadsheet',
    group: 'operations',
    requiredFeature: 'import_export',
  },
  {
    id: 'reports',
    href: APP_ROUTES.reports,
    labelKey: 'nav.reports',
    icon: 'bar-chart-3',
    group: 'operations',
  },
  {
    id: 'settings',
    href: APP_ROUTES.settings,
    labelKey: 'nav.settings',
    icon: 'settings',
    group: 'system',
  },
] as const;

export const TRANSACTION_QUICK_ROUTES: readonly NavItemConfig[] = MAIN_NAV_ITEMS.filter(
  (item) => item.group === 'transactions' || item.id === 'stock-opname',
);

export function filterNavItemsByFeatures(
  items: readonly NavItemConfig[],
  enabledFeatures?: Partial<Record<V1FeatureKey, boolean>>,
): NavItemConfig[] {
  return items.filter((item) => {
    if (!item.requiredFeature) {
      return true;
    }
    return enabledFeatures?.[item.requiredFeature] === true;
  });
}
