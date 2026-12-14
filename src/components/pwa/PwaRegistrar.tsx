'use client';

import * as React from 'react';
import { registerServiceWorker } from '@/lib/pwa/client';

/**
 * Registers the StockWise static-only Service Worker in production/secure contexts.
 * Silently no-ops in unsupported browsers, development mode, or non-HTTPS LAN origins.
 */
export function PwaRegistrar() {
  React.useEffect(() => {
    if (process.env.NODE_ENV !== 'production') {
      return;
    }

    const run = () => {
      void registerServiceWorker();
    };

    if (document.readyState === 'complete') {
      run();
      return;
    }

    window.addEventListener('load', run, { once: true });
    return () => {
      window.removeEventListener('load', run);
    };
  }, []);

  return null;
}
