'use client';

import { Toaster as SonnerToaster, type ToasterProps } from 'sonner';

/**
 * Single shared Sonner Toaster styled to StockWise Professional Minimalist tokens.
 * Mounted once in src/app/[locale]/layout.tsx.
 * - Transient operation feedback only (field-level validation errors stay inline).
 * - Preserves keyboard dismissal (Escape) and screen-reader announcements via Sonner's aria-live region.
 */
export function Toaster(props: ToasterProps) {
  return (
    <SonnerToaster
      theme="light"
      position="top-right"
      richColors
      closeButton
      duration={4500}
      toastOptions={{
        classNames: {
          toast:
            'group border border-border bg-card text-foreground shadow-md rounded-lg font-sans text-sm',
          title: 'font-semibold text-foreground',
          description: 'text-muted-foreground text-xs',
          actionButton:
            'bg-primary text-primary-foreground rounded-md px-2.5 py-1 text-xs font-medium',
          cancelButton:
            'bg-secondary text-secondary-foreground rounded-md px-2.5 py-1 text-xs font-medium',
          closeButton: 'border-border bg-card text-muted-foreground hover:text-foreground',
        },
      }}
      {...props}
    />
  );
}
