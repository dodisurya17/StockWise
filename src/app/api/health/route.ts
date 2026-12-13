import { NextResponse } from 'next/server';
import { siteConfig } from '@/config/site';
import { isSupabasePublicEnvConfigured } from '@/lib/supabase/env';

export async function GET() {
  return NextResponse.json(
    {
      status: 'ok',
      service: siteConfig.name,
      version: siteConfig.version,
      supabaseConfigured: isSupabasePublicEnvConfigured(),
      timestamp: new Date().toISOString(),
    },
    {
      status: 200,
      headers: {
        'Cache-Control': 'no-store',
      },
    },
  );
}
