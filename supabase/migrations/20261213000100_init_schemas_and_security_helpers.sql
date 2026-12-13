-- =============================================================================
-- Migration 000100: Initialize Internal Schemas & Core Trigger Helpers
-- StockWise Milestone 1 — Database & Security Foundation
-- =============================================================================

-- Ensure cryptographic extension is available in Supabase's extensions schema
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- Non-exposed internal schema for helpers, staging tables, and system guards.
-- MUST NOT be included in PostgREST api.schemas (configured in supabase/config.jsonc).
CREATE SCHEMA IF NOT EXISTS private;

REVOKE ALL ON SCHEMA private FROM PUBLIC;
REVOKE ALL ON SCHEMA private FROM anon;
REVOKE ALL ON SCHEMA private FROM authenticated;

-- Revoke PostgreSQL's built-in global default EXECUTE grant on functions from PUBLIC
-- for the migration-owner role (postgres). Per-schema REVOKE alone does NOT override
-- global default privileges in PostgreSQL.
ALTER DEFAULT PRIVILEGES
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Prevent future objects in private from inheriting permissive grants.
ALTER DEFAULT PRIVILEGES IN SCHEMA private
  REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA private
  REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA private
  REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Generic updated_at timestamp trigger helper
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$$;

-- -----------------------------------------------------------------------------
-- Generic immutability guard for append-only ledger and audit tables
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.prevent_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION
    USING
      ERRCODE = '42501',
      MESSAGE = pg_catalog.format(
        'Table %I.%I is append-only / immutable; %s is not permitted.',
        TG_TABLE_SCHEMA,
        TG_TABLE_NAME,
        TG_OP
      );
END;
$$;
