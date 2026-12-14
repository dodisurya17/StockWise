-- =============================================================================
-- Migration 20261214000050: Read-Only System Operation Status RPC
-- StockWise Milestone 4 — Phase 0 (Approved Minimal Schema Addition)
--
-- Purpose:
--   Exposes authoritative read-only maintenance state from
--   `private.system_operations` to the authenticated single Owner without
--   weakening private-schema isolation, RLS policies, or using
--   SUPABASE_SECRET_KEY at runtime.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.rpc_get_system_operation_status()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row private.system_operations%ROWTYPE;
BEGIN
  PERFORM private.require_owner();

  SELECT *
  INTO v_row
  FROM private.system_operations AS so
  WHERE so.id = 1;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'state', 'idle',
      'operation_type', NULL,
      'started_at', NULL,
      'lease_expires_at', NULL,
      'heartbeat_at', NULL
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'state', v_row.state,
    'operation_type', v_row.operation_type,
    'started_at', v_row.started_at,
    'lease_expires_at', v_row.lease_expires_at,
    'heartbeat_at', v_row.heartbeat_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_system_operation_status() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_get_system_operation_status() TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_get_system_operation_status() TO service_role;
