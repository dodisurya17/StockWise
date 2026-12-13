/**
 * Placeholder Supabase Database type for Milestone 0 foundation.
 * Will be replaced by generated schema types from committed PostgreSQL
 * migrations in Milestone 1.
 */
export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export interface Database {
  public: {
    Tables: Record<string, never>;
    Views: Record<string, never>;
    Functions: Record<string, never>;
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
}
