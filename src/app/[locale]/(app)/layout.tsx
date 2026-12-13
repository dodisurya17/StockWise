import type * as React from 'react';
import { AppShell } from '@/components/layout/AppShell';

export default function AppRouteLayout({ children }: { children: React.ReactNode }) {
  return <AppShell>{children}</AppShell>;
}
