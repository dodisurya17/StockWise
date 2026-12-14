-- =============================================================================
-- Migration 20261214000100: Import/Export Infrastructure, Leases, Traceability,
--                           Structured Engine Codes & Scoped Storage RLS
-- StockWise Milestone 4 — Phase 4B
--
-- Forward-only migration (does NOT modify any M1-M3 or M4 Phase 0-4A migration).
--
-- Delivers:
--   1. public.import_jobs extensions (file verification, leases, skipped_rows,
--      request_hash, M4 import_type restriction rejecting 'categories').
--   2. private.import_job_rows extensions (group_key, target_product_id,
--      created_transaction_id ON DELETE RESTRICT, structured JSON error check,
--      post-validation payload immutability trigger).
--   3. Pure private helpers: RFC 4122 UUIDv5 deterministic idempotency key,
--      strict independent unit code/name resolver, structured error builder,
--      and Level-2 feature-flag FOR SHARE lock helper.
--   4. Forward-only addition of machine-readable `DETAIL = 'stockwise_code=...'`
--      on public.rpc_create_and_post_inventory_transaction (preserving exact
--      signature, SQLSTATE, MESSAGE, grants, and all M2/Phase 2 invariants).
--   5. Public import lifecycle RPCs (GRANT EXECUTE TO authenticated ONLY;
--      NO service_role, anon, or PUBLIC; global lock ordering:
--      Maintenance Gate -> Feature Flag -> Import Job -> Staging Rows -> Domain).
--   6. Narrowly scoped stockwise-temp Storage RLS for imports/ (supporting
--      standard authenticated upload + TUS POST/PATCH before verification,
--      denying overwrite after verification, preserving backups/ & restores/).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Pure internal helpers in private schema
-- -----------------------------------------------------------------------------

-- Genuine RFC 4122 / RFC 9562 Version 5 (SHA-1 name-based) UUID derivation.
-- Used for deterministic Opening Stock product-group idempotency keys.
CREATE OR REPLACE FUNCTION private.uuid_v5(
  p_namespace UUID,
  p_name      TEXT
)
RETURNS UUID
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = ''
AS $$
DECLARE
  v_ns_bytes  BYTEA;
  v_digest    BYTEA;
  v_bytes     BYTEA;
  v_b6        INTEGER;
  v_b8        INTEGER;
  v_hex       TEXT;
BEGIN
  v_ns_bytes := pg_catalog.decode(pg_catalog.replace(p_namespace::text, '-', ''), 'hex');
  v_digest := extensions.digest(v_ns_bytes || pg_catalog.convert_to(p_name, 'UTF8'), 'sha1');
  v_bytes := pg_catalog.substr(v_digest, 1, 16);

  -- Set RFC 4122 version 5 (0101xxxx) on octet 6 and variant (10xxxxxx) on octet 8
  v_b6 := (pg_catalog.get_byte(v_bytes, 6) & 15) | 80;
  v_b8 := (pg_catalog.get_byte(v_bytes, 8) & 63) | 128;

  v_bytes := pg_catalog.set_byte(v_bytes, 6, v_b6);
  v_bytes := pg_catalog.set_byte(v_bytes, 8, v_b8);

  v_hex := pg_catalog.encode(v_bytes, 'hex');

  RETURN (
    pg_catalog.substr(v_hex, 1, 8) || '-' ||
    pg_catalog.substr(v_hex, 9, 4) || '-' ||
    pg_catalog.substr(v_hex, 13, 4) || '-' ||
    pg_catalog.substr(v_hex, 17, 4) || '-' ||
    pg_catalog.substr(v_hex, 21, 12)
  )::uuid;
END;
$$;

-- Stable StockWise Opening Stock group idempotency key derivation:
-- RFC 4122 UUIDv5 under fixed StockWise import namespace over
-- `opening_stock:<import_job_id>:<product_id>`.
CREATE OR REPLACE FUNCTION private.opening_stock_group_idempotency_key(
  p_import_job_id UUID,
  p_product_id    UUID
)
RETURNS UUID
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = ''
AS $$
  SELECT private.uuid_v5(
    '9b7e2f40-6b8a-4d3e-9a1c-4f2d8e7c5a31'::uuid,
    'opening_stock:' || p_import_job_id::text || ':' || p_product_id::text
  );
$$;

-- Validates that error_messages is a JSON array of structured error objects:
--   { code: non-empty string, message_key: non-empty string,
--     source: 'validation'|'commit'|'engine'|'system',
--     field?: string|null, params?: object }
CREATE OR REPLACE FUNCTION private.is_valid_import_error_array(p_errors JSONB)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_elem JSONB;
BEGIN
  IF p_errors IS NULL OR pg_catalog.jsonb_typeof(p_errors) <> 'array' THEN
    RETURN FALSE;
  END IF;

  FOR v_elem IN
    SELECT elem FROM pg_catalog.jsonb_array_elements(p_errors) AS elem
  LOOP
    IF pg_catalog.jsonb_typeof(v_elem) <> 'object' THEN
      RETURN FALSE;
    END IF;

    IF pg_catalog.jsonb_typeof(v_elem->'code') <> 'string'
       OR pg_catalog.char_length(pg_catalog.btrim(v_elem->>'code')) NOT BETWEEN 1 AND 80 THEN
      RETURN FALSE;
    END IF;

    IF pg_catalog.jsonb_typeof(v_elem->'message_key') <> 'string'
       OR pg_catalog.char_length(pg_catalog.btrim(v_elem->>'message_key')) NOT BETWEEN 1 AND 120 THEN
      RETURN FALSE;
    END IF;

    IF pg_catalog.jsonb_typeof(v_elem->'source') <> 'string'
       OR (v_elem->>'source') NOT IN ('validation', 'commit', 'engine', 'system') THEN
      RETURN FALSE;
    END IF;

    IF (v_elem ? 'field')
       AND pg_catalog.jsonb_typeof(v_elem->'field') NOT IN ('string', 'null') THEN
      RETURN FALSE;
    END IF;

    IF (v_elem ? 'params')
       AND pg_catalog.jsonb_typeof(v_elem->'params') <> 'object' THEN
      RETURN FALSE;
    END IF;
  END LOOP;

  RETURN TRUE;
END;
$$;

CREATE OR REPLACE FUNCTION private.make_import_error(
  p_code        TEXT,
  p_message_key TEXT,
  p_field       TEXT DEFAULT NULL,
  p_params      JSONB DEFAULT '{}'::jsonb,
  p_source      TEXT DEFAULT 'validation'
)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.jsonb_build_object(
    'code', p_code,
    'message_key', p_message_key,
    'field', p_field,
    'params', COALESCE(p_params, '{}'::jsonb),
    'source', COALESCE(p_source, 'validation')
  );
$$;

CREATE OR REPLACE FUNCTION private.extract_stockwise_error_code(p_detail TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_match TEXT[];
BEGIN
  IF p_detail IS NULL THEN
    RETURN NULL;
  END IF;
  v_match := pg_catalog.regexp_match(p_detail, '(?:^|[\s,;])stockwise_code=([A-Z0-9_]+)');
  IF v_match IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN v_match[1];
END;
$$;

-- Resolves unit code and unit name INDEPENDENTLY (case-insensitive trimmed).
-- Rejects ambiguous matches where code matches one unit and name matches another.
CREATE OR REPLACE FUNCTION private.resolve_active_unit_strict(p_input TEXT)
RETURNS TABLE (
  unit_id        UUID,
  unit_code      TEXT,
  unit_name      TEXT,
  allows_decimal BOOLEAN,
  error_code     TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_norm    TEXT;
  v_by_code RECORD;
  v_by_name RECORD;
  v_found_c BOOLEAN := FALSE;
  v_found_n BOOLEAN := FALSE;
  v_chosen  RECORD;
BEGIN
  v_norm := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_input, '')));
  IF v_norm = '' THEN
    RETURN QUERY SELECT NULL::uuid, NULL::text, NULL::text, NULL::boolean, 'UNIT_NOT_FOUND'::text;
    RETURN;
  END IF;

  SELECT u.id, u.code, u.name, u.allows_decimal, u.is_active
  INTO v_by_code
  FROM public.units AS u
  WHERE pg_catalog.lower(pg_catalog.btrim(u.code)) = v_norm;
  v_found_c := FOUND;

  SELECT u.id, u.code, u.name, u.allows_decimal, u.is_active
  INTO v_by_name
  FROM public.units AS u
  WHERE pg_catalog.lower(pg_catalog.btrim(u.name)) = v_norm;
  v_found_n := FOUND;

  IF v_found_c AND v_found_n AND v_by_code.id <> v_by_name.id THEN
    RETURN QUERY SELECT NULL::uuid, NULL::text, NULL::text, NULL::boolean, 'AMBIGUOUS_UNIT_REFERENCE'::text;
    RETURN;
  END IF;

  IF v_found_c THEN
    v_chosen := v_by_code;
  ELSIF v_found_n THEN
    v_chosen := v_by_name;
  ELSE
    RETURN QUERY SELECT NULL::uuid, NULL::text, NULL::text, NULL::boolean, 'UNIT_NOT_FOUND'::text;
    RETURN;
  END IF;

  IF NOT v_chosen.is_active THEN
    RETURN QUERY SELECT v_chosen.id, v_chosen.code, v_chosen.name, v_chosen.allows_decimal, 'UNIT_INACTIVE'::text;
    RETURN;
  END IF;

  RETURN QUERY SELECT v_chosen.id, v_chosen.code, v_chosen.name, v_chosen.allows_decimal, NULL::text;
END;
$$;

-- Level-2 Global Lock Ordering helper: locks the import_export feature_flags row
-- FOR SHARE after Level-1 assert_not_in_maintenance(), eliminating any TOCTOU
-- race against rpc_set_feature_enabled('import_export', false) (which locks
-- the same row FOR UPDATE).
CREATE OR REPLACE FUNCTION private.assert_import_export_enabled_locked()
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_enabled BOOLEAN;
BEGIN
  SELECT ff.enabled
  INTO v_enabled
  FROM public.feature_flags AS ff
  WHERE ff.feature_key = 'import_export'
  FOR SHARE;

  IF NOT COALESCE(v_enabled, FALSE) THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'Feature import_export must be enabled to run import operations.',
        DETAIL  = 'stockwise_code=IMPORT_EXPORT_DISABLED';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.uuid_v5(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.opening_stock_group_idempotency_key(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.is_valid_import_error_array(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.make_import_error(TEXT, TEXT, TEXT, JSONB, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.extract_stockwise_error_code(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.resolve_active_unit_strict(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.assert_import_export_enabled_locked() FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 2. Extend public.import_jobs (forward-only, upgrade-safe)
-- -----------------------------------------------------------------------------
ALTER TABLE public.import_jobs
  ADD COLUMN IF NOT EXISTS file_size_bytes             BIGINT,
  ADD COLUMN IF NOT EXISTS file_sha256                 TEXT,
  ADD COLUMN IF NOT EXISTS source_verified_at          TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS validated_at                TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS started_at                  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS skipped_rows                INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS request_hash                TEXT,
  ADD COLUMN IF NOT EXISTS processing_lease_token      UUID,
  ADD COLUMN IF NOT EXISTS processing_lease_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS processing_heartbeat_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS storage_cleaned_at          TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_error_code             TEXT,
  ADD COLUMN IF NOT EXISTS last_error_details          JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_import_jobs_m4_import_type'
      AND conrelid = 'public.import_jobs'::regclass
  ) THEN
    ALTER TABLE public.import_jobs
      ADD CONSTRAINT chk_import_jobs_m4_import_type
      CHECK (import_type IN ('products', 'opening_stock'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_import_jobs_file_size_bytes'
      AND conrelid = 'public.import_jobs'::regclass
  ) THEN
    ALTER TABLE public.import_jobs
      ADD CONSTRAINT chk_import_jobs_file_size_bytes
      CHECK (file_size_bytes IS NULL OR (file_size_bytes > 0 AND file_size_bytes <= 10485760));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_import_jobs_file_sha256'
      AND conrelid = 'public.import_jobs'::regclass
  ) THEN
    ALTER TABLE public.import_jobs
      ADD CONSTRAINT chk_import_jobs_file_sha256
      CHECK (file_sha256 IS NULL OR file_sha256 ~ '^[0-9a-f]{64}$');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_import_jobs_skipped_rows'
      AND conrelid = 'public.import_jobs'::regclass
  ) THEN
    ALTER TABLE public.import_jobs
      ADD CONSTRAINT chk_import_jobs_skipped_rows
      CHECK (skipped_rows >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_import_jobs_request_hash'
      AND conrelid = 'public.import_jobs'::regclass
  ) THEN
    ALTER TABLE public.import_jobs
      ADD CONSTRAINT chk_import_jobs_request_hash
      CHECK (request_hash IS NULL OR pg_catalog.char_length(pg_catalog.btrim(request_hash)) >= 16);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_import_jobs_last_error_code'
      AND conrelid = 'public.import_jobs'::regclass
  ) THEN
    ALTER TABLE public.import_jobs
      ADD CONSTRAINT chk_import_jobs_last_error_code
      CHECK (last_error_code IS NULL OR pg_catalog.char_length(pg_catalog.btrim(last_error_code)) BETWEEN 1 AND 80);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_import_jobs_last_error_details'
      AND conrelid = 'public.import_jobs'::regclass
  ) THEN
    ALTER TABLE public.import_jobs
      ADD CONSTRAINT chk_import_jobs_last_error_details
      CHECK (pg_catalog.jsonb_typeof(last_error_details) = 'object');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_import_jobs_storage_path_format'
      AND conrelid = 'public.import_jobs'::regclass
  ) THEN
    ALTER TABLE public.import_jobs
      ADD CONSTRAINT chk_import_jobs_storage_path_format
      CHECK (
        storage_path ~ '^imports/[^[:cntrl:]]+\.(csv|xlsx)$'
        AND pg_catalog.strpos(storage_path, '..') = 0
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_import_jobs_lease_consistency'
      AND conrelid = 'public.import_jobs'::regclass
  ) THEN
    ALTER TABLE public.import_jobs
      ADD CONSTRAINT chk_import_jobs_lease_consistency
      CHECK (
        (processing_lease_token IS NULL) = (processing_lease_expires_at IS NULL)
        AND (
          status = 'processing'
          OR (processing_lease_token IS NULL AND processing_lease_expires_at IS NULL)
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_import_jobs_counter_consistency'
      AND conrelid = 'public.import_jobs'::regclass
  ) THEN
    ALTER TABLE public.import_jobs
      ADD CONSTRAINT chk_import_jobs_counter_consistency
      CHECK (processed_rows = succeeded_rows + skipped_rows + failed_rows);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_import_jobs_source_verified_consistency'
      AND conrelid = 'public.import_jobs'::regclass
  ) THEN
    ALTER TABLE public.import_jobs
      ADD CONSTRAINT chk_import_jobs_source_verified_consistency
      CHECK (
        (source_verified_at IS NULL AND file_sha256 IS NULL)
        OR (source_verified_at IS NOT NULL AND file_sha256 IS NOT NULL AND file_size_bytes IS NOT NULL)
      );
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_import_jobs_storage_path
  ON public.import_jobs (storage_path);

CREATE INDEX IF NOT EXISTS idx_import_jobs_processing_lease
  ON public.import_jobs (processing_lease_expires_at)
  WHERE status = 'processing';

CREATE INDEX IF NOT EXISTS idx_import_jobs_uncleaned_storage
  ON public.import_jobs (expires_at)
  WHERE storage_cleaned_at IS NULL;

-- -----------------------------------------------------------------------------
-- 3. Extend private.import_job_rows & enforce post-validation immutability
-- -----------------------------------------------------------------------------
ALTER TABLE private.import_job_rows
  ADD COLUMN IF NOT EXISTS group_key              TEXT,
  ADD COLUMN IF NOT EXISTS target_product_id      UUID REFERENCES public.products(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS created_transaction_id UUID REFERENCES public.inventory_transactions(id) ON DELETE RESTRICT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_import_job_rows_group_key'
      AND conrelid = 'private.import_job_rows'::regclass
  ) THEN
    ALTER TABLE private.import_job_rows
      ADD CONSTRAINT chk_import_job_rows_group_key
      CHECK (group_key IS NULL OR pg_catalog.char_length(pg_catalog.btrim(group_key)) BETWEEN 1 AND 128);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_import_job_rows_traceability_exclusive'
      AND conrelid = 'private.import_job_rows'::regclass
  ) THEN
    ALTER TABLE private.import_job_rows
      ADD CONSTRAINT chk_import_job_rows_traceability_exclusive
      CHECK (NOT (created_product_id IS NOT NULL AND created_transaction_id IS NOT NULL));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_import_job_rows_structured_errors'
      AND conrelid = 'private.import_job_rows'::regclass
  ) THEN
    ALTER TABLE private.import_job_rows
      ADD CONSTRAINT chk_import_job_rows_structured_errors
      CHECK (private.is_valid_import_error_array(error_messages));
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_import_job_rows_created_transaction_id
  ON private.import_job_rows (created_transaction_id)
  WHERE created_transaction_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_import_job_rows_target_product_id
  ON private.import_job_rows (target_product_id)
  WHERE target_product_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_import_job_rows_job_group_status
  ON private.import_job_rows (import_job_id, group_key, validation_status, row_number)
  WHERE group_key IS NOT NULL;

CREATE OR REPLACE FUNCTION private.trg_protect_import_job_rows()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT ij.status, ij.validated_at
    INTO v_job
    FROM public.import_jobs AS ij
    WHERE ij.id = NEW.import_job_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23503',
          MESSAGE = 'Referenced import_job does not exist.',
          DETAIL  = 'stockwise_code=IMPORT_JOB_NOT_FOUND';
    END IF;

    IF v_job.validated_at IS NOT NULL OR v_job.status NOT IN ('uploaded', 'staging') THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '42501',
          MESSAGE = 'Staging rows cannot be inserted after validation has completed.',
          DETAIL  = 'stockwise_code=STAGING_PAYLOAD_IMMUTABLE';
    END IF;

    RETURN NEW;
  END IF;

  SELECT ij.status, ij.validated_at, ij.processed_rows
  INTO v_job
  FROM public.import_jobs AS ij
  WHERE ij.id = OLD.import_job_id;

  IF TG_OP = 'DELETE' THEN
    IF NOT FOUND THEN
      -- Parent row is being deleted directly (not permitted in normal workflow)
      RETURN OLD;
    END IF;

    IF v_job.processed_rows = 0
       AND v_job.status IN ('cancelled', 'expired')
       AND pg_catalog.current_setting('stockwise.allow_unprocessed_import_cleanup', true) = 'on' THEN
      RETURN OLD;
    END IF;

    IF v_job.validated_at IS NOT NULL OR v_job.processed_rows > 0 THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '42501',
          MESSAGE = 'Validated or processed import staging rows cannot be deleted.',
          DETAIL  = 'stockwise_code=IMPORT_HISTORY_PROTECTED';
    END IF;

    RETURN OLD;
  END IF;

  -- TG_OP = 'UPDATE'
  IF v_job.validated_at IS NOT NULL THEN
    IF NEW.import_job_id IS DISTINCT FROM OLD.import_job_id
       OR NEW.row_number IS DISTINCT FROM OLD.row_number
       OR NEW.raw_payload IS DISTINCT FROM OLD.raw_payload
       OR NEW.normalized_payload IS DISTINCT FROM OLD.normalized_payload
       OR NEW.group_key IS DISTINCT FROM OLD.group_key
       OR NEW.target_product_id IS DISTINCT FROM OLD.target_product_id THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '42501',
          MESSAGE = 'Validated staging payloads are immutable.',
          DETAIL  = 'stockwise_code=STAGING_PAYLOAD_IMMUTABLE';
    END IF;

    IF OLD.validation_status IN ('invalid', 'processed', 'skipped', 'failed')
       AND NEW.validation_status IS DISTINCT FROM OLD.validation_status THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '42501',
          MESSAGE = pg_catalog.format(
            'Finalized import row status %s cannot transition to %s.',
            OLD.validation_status,
            NEW.validation_status
          ),
          DETAIL  = 'stockwise_code=STAGING_ROW_FINALIZED';
    END IF;

    IF OLD.created_product_id IS NOT NULL
       AND NEW.created_product_id IS DISTINCT FROM OLD.created_product_id THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '42501',
          MESSAGE = 'created_product_id cannot be overwritten once recorded.',
          DETAIL  = 'stockwise_code=TRACEABILITY_IMMUTABLE';
    END IF;

    IF OLD.created_transaction_id IS NOT NULL
       AND NEW.created_transaction_id IS DISTINCT FROM OLD.created_transaction_id THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '42501',
          MESSAGE = 'created_transaction_id cannot be overwritten once recorded.',
          DETAIL  = 'stockwise_code=TRACEABILITY_IMMUTABLE';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.trg_protect_import_job_rows() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_import_job_rows_protect_after_validation ON private.import_job_rows;
CREATE TRIGGER trg_import_job_rows_protect_after_validation
  BEFORE INSERT OR UPDATE OR DELETE ON private.import_job_rows
  FOR EACH ROW
  EXECUTE FUNCTION private.trg_protect_import_job_rows();

-- -----------------------------------------------------------------------------
-- 4. Forward-only structured DETAIL enhancement for M2 Inventory Engine RPC
--    Preserves exact signature, SQLSTATE, MESSAGE, grants, and all M2 & Phase 2
--    inventory invariants while emitting machine-readable `stockwise_code=...`
--    in PostgreSQL DETAIL.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_create_and_post_inventory_transaction(
  p_transaction_type TEXT,
  p_idempotency_key  UUID,
  p_items            JSONB,
  p_location_id      UUID DEFAULT NULL,
  p_supplier_id      UUID DEFAULT NULL,
  p_reference_number TEXT DEFAULT NULL,
  p_reason_code      TEXT DEFAULT NULL,
  p_notes            TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id         UUID;
  v_location_id      UUID;
  v_business_today   DATE;
  v_request_hash     TEXT;
  v_existing_tx_id   UUID;
  v_existing_hash    TEXT;
  v_tx_id            UUID;
  v_tx_number        TEXT;
  v_product_ids      UUID[];
  v_item_json        JSONB;
  v_item_idx         INTEGER := 0;
  v_product          RECORD;
  v_entered_unit_id  UUID;
  v_entered_unit     RECORD;
  v_entered_qty      NUMERIC(18,4);
  v_conv_factor      NUMERIC(18,6);
  v_base_qty         NUMERIC(18,4);
  v_direction        SMALLINT;
  v_unit_cost_raw    NUMERIC(18,4);
  v_unit_cost        NUMERIC(18,4);
  v_item_notes       TEXT;
  v_batch_id         UUID;
  v_batch_number     TEXT;
  v_expiry_date      DATE;
  v_mfg_date         DATE;
  v_existing_batch   RECORD;
  v_bal              RECORD;
  v_new_qty          NUMERIC(18,4);
  v_new_val          NUMERIC(20,4);
  v_new_avg          NUMERIC(18,4);
  v_in_val           NUMERIC(20,4);
  v_total_out_val    NUMERIC(20,4);
  v_tx_item_id       UUID;
  v_alloc_id         UUID;
  v_allow_expired    BOOLEAN;
  v_batch_rec        RECORD;
  v_remaining_qty    NUMERIC(18,4);
  v_remaining_val    NUMERIC(20,4);
  v_take_qty         NUMERIC(18,4);
  v_alloc_val        NUMERIC(20,4);
  v_dup_opening      BOOLEAN;
BEGIN
  -- 1. Authorization & maintenance gate
  v_actor_id := private.require_owner();
  PERFORM private.assert_not_in_maintenance();

  -- 2. Input validation
  IF p_transaction_type IS NULL OR p_transaction_type NOT IN (
    'opening_stock',
    'stock_in',
    'stock_out',
    'adjustment'
  ) THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = pg_catalog.format(
          'Invalid transaction_type for direct posting: %s.',
          COALESCE(p_transaction_type, '<null>')
        ),
        DETAIL  = 'stockwise_code=INVALID_TRANSACTION_TYPE';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'idempotency_key is required.',
        DETAIL  = 'stockwise_code=IDEMPOTENCY_KEY_REQUIRED';
  END IF;

  IF p_items IS NULL
     OR pg_catalog.jsonb_typeof(p_items) <> 'array'
     OR pg_catalog.jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'items must be a non-empty JSON array.',
        DETAIL  = 'stockwise_code=ITEMS_REQUIRED';
  END IF;

  -- Strictly restrict reason_code='expired' to stock_out transactions
  IF COALESCE(p_reason_code, '') = 'expired' AND p_transaction_type <> 'stock_out' THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = pg_catalog.format(
          'reason_code=expired is only permitted for stock_out transactions (received %s).',
          p_transaction_type
        ),
        DETAIL  = 'stockwise_code=EXPIRED_DISPOSAL_STOCK_OUT_ONLY';
  END IF;

  IF p_transaction_type = 'stock_out' AND (
    p_reason_code IS NULL
    OR p_reason_code NOT IN ('sale', 'internal_usage', 'damaged', 'expired', 'lost', 'other')
  ) THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'A valid stock_out reason_code is required (sale, internal_usage, damaged, expired, lost, other).',
        DETAIL  = 'stockwise_code=INVALID_STOCK_OUT_REASON';
  END IF;

  IF p_transaction_type = 'adjustment' AND (
    p_reason_code IS NULL OR pg_catalog.btrim(p_reason_code) = ''
    OR p_notes IS NULL OR pg_catalog.btrim(p_notes) = ''
  ) THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'Both reason_code and notes are mandatory for adjustment transactions.',
        DETAIL  = 'stockwise_code=ADJUSTMENT_REASON_AND_NOTES_REQUIRED';
  END IF;

  v_location_id := private.resolve_active_location(p_location_id);

  IF p_supplier_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.suppliers AS s WHERE s.id = p_supplier_id
  ) THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23503',
        MESSAGE = pg_catalog.format('Referenced supplier %s does not exist.', p_supplier_id),
        DETAIL  = 'stockwise_code=SUPPLIER_NOT_FOUND';
  END IF;

  -- 3. Canonical payload hash & transaction-scoped idempotency lock
  v_request_hash := private.compute_request_hash(
    pg_catalog.jsonb_build_object(
      'transaction_type', p_transaction_type,
      'location_id', v_location_id,
      'supplier_id', p_supplier_id,
      'reference_number', p_reference_number,
      'reason_code', p_reason_code,
      'notes', p_notes,
      'items', p_items
    )
  );

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('stockwise:idempotency:' || p_idempotency_key::text, 0)
  );

  SELECT t.id, t.request_hash
  INTO v_existing_tx_id, v_existing_hash
  FROM public.inventory_transactions AS t
  WHERE t.idempotency_key = p_idempotency_key;

  IF v_existing_tx_id IS NOT NULL THEN
    IF v_existing_hash = v_request_hash THEN
      RETURN private.build_transaction_result(v_existing_tx_id, true);
    END IF;

    RAISE EXCEPTION
      USING
        ERRCODE = '23505',
        MESSAGE = 'Idempotency key has already been used with a different request payload.',
        DETAIL  = 'stockwise_code=IDEMPOTENCY_CONFLICT';
  END IF;

  -- 4. Collect distinct product_ids and verify existence before locking/mutating
  SELECT pg_catalog.array_agg(DISTINCT (elem->>'product_id')::uuid ORDER BY (elem->>'product_id')::uuid)
  INTO v_product_ids
  FROM pg_catalog.jsonb_array_elements(p_items) AS elem;

  IF v_product_ids IS NULL OR pg_catalog.cardinality(v_product_ids) = 0 THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'Every transaction item must include a valid product_id.',
        DETAIL  = 'stockwise_code=PRODUCT_ID_REQUIRED';
  END IF;

  IF (
    SELECT pg_catalog.count(*)::int
    FROM public.products AS p
    WHERE p.id = ANY(v_product_ids)
  ) <> pg_catalog.cardinality(v_product_ids) THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23503',
        MESSAGE = 'One or more referenced products do not exist.',
        DETAIL  = 'stockwise_code=PRODUCT_NOT_FOUND';
  END IF;

  v_business_today := private.get_business_today();

  -- 4b. Pre-mutation validation for expired stock disposal (before any balance or ledger writes)
  IF p_transaction_type = 'stock_out' AND COALESCE(p_reason_code, '') = 'expired' THEN
    IF NOT private.is_feature_enabled('expiry_tracking') THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = 'Feature expiry_tracking must be enabled before posting expired disposal transactions.',
          DETAIL  = 'stockwise_code=EXPIRY_TRACKING_DISABLED';
    END IF;

    v_item_idx := 0;
    FOR v_item_json IN
      SELECT elem
      FROM pg_catalog.jsonb_array_elements(p_items) AS elem
    LOOP
      v_item_idx := v_item_idx + 1;

      IF pg_catalog.jsonb_typeof(v_item_json) <> 'object' THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '22023',
            MESSAGE = pg_catalog.format('Item #%s must be a JSON object.', v_item_idx),
            DETAIL  = 'stockwise_code=INVALID_ITEM_OBJECT';
      END IF;

      SELECT p.id, p.sku, p.tracks_expiry
      INTO v_product
      FROM public.products AS p
      WHERE p.id = (v_item_json->>'product_id')::uuid;

      IF NOT v_product.tracks_expiry THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '23514',
            MESSAGE = pg_catalog.format(
              'Expired disposal requires an expiry-tracked product (product %s does not track expiry).',
              v_product.sku
            ),
            DETAIL  = 'stockwise_code=EXPIRED_DISPOSAL_PRODUCT_NOT_TRACKED';
      END IF;

      v_batch_id := NULLIF(v_item_json->>'batch_id', '')::uuid;
      IF v_batch_id IS NULL THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '22023',
            MESSAGE = pg_catalog.format(
              'Expired disposal requires an explicitly selected batch_id for item #%s.',
              v_item_idx
            ),
            DETAIL  = 'stockwise_code=EXPIRED_DISPOSAL_BATCH_REQUIRED';
      END IF;

      SELECT bib.quantity_on_hand, sb.expiry_date, sb.batch_number
      INTO v_batch_rec
      FROM public.batch_inventory_balances AS bib
      JOIN public.stock_batches AS sb ON sb.id = bib.batch_id
      WHERE bib.product_id = v_product.id
        AND bib.location_id = v_location_id
        AND bib.batch_id = v_batch_id
      FOR UPDATE;

      IF NOT FOUND OR v_batch_rec.quantity_on_hand <= 0 THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '23514',
            MESSAGE = pg_catalog.format(
              'Batch %s has no available balance for product %s.',
              v_batch_id,
              v_product.sku
            ),
            DETAIL  = 'stockwise_code=BATCH_BALANCE_UNAVAILABLE';
      END IF;

      IF v_batch_rec.expiry_date >= v_business_today THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '23514',
            MESSAGE = pg_catalog.format(
              'Batch %s (expiry %s) is not expired as of %s and cannot be disposed with reason_code=expired.',
              v_batch_rec.batch_number,
              v_batch_rec.expiry_date,
              v_business_today
            ),
            DETAIL  = 'stockwise_code=EXPIRED_DISPOSAL_NOT_EXPIRED';
      END IF;
    END LOOP;
    v_item_idx := 0;
  END IF;

  -- Create missing aggregate balance rows safely, then lock in deterministic order
  INSERT INTO public.inventory_balances (product_id, location_id)
  SELECT pid, v_location_id
  FROM pg_catalog.unnest(v_product_ids) AS pid
  ORDER BY pid ASC
  ON CONFLICT (product_id, location_id) DO NOTHING;

  PERFORM 1
  FROM public.inventory_balances AS ib
  WHERE ib.location_id = v_location_id
    AND ib.product_id = ANY(v_product_ids)
  ORDER BY ib.product_id ASC, ib.location_id ASC
  FOR UPDATE;

  -- Lock existing batch balances in deterministic order for all affected products
  PERFORM 1
  FROM public.batch_inventory_balances AS bib
  WHERE bib.location_id = v_location_id
    AND bib.product_id = ANY(v_product_ids)
  ORDER BY bib.product_id ASC, bib.location_id ASC, bib.batch_id ASC
  FOR UPDATE;

  -- 5. Insert immutable transaction header
  v_tx_number := private.next_transaction_number(p_transaction_type);

  INSERT INTO public.inventory_transactions (
    transaction_number,
    transaction_type,
    supplier_id,
    reference_number,
    reason_code,
    notes,
    created_by,
    posted_by,
    idempotency_key,
    request_hash
  )
  VALUES (
    v_tx_number,
    p_transaction_type,
    p_supplier_id,
    p_reference_number,
    p_reason_code,
    p_notes,
    v_actor_id,
    v_actor_id,
    p_idempotency_key,
    v_request_hash
  )
  RETURNING id INTO v_tx_id;

  -- 6. Process each line item sequentially within the locked transaction
  FOR v_item_json IN
    SELECT elem
    FROM pg_catalog.jsonb_array_elements(p_items) AS elem
  LOOP
    v_item_idx := v_item_idx + 1;

    IF pg_catalog.jsonb_typeof(v_item_json) <> 'object' THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '22023',
          MESSAGE = pg_catalog.format('Item #%s must be a JSON object.', v_item_idx),
          DETAIL  = 'stockwise_code=INVALID_ITEM_OBJECT';
    END IF;

    SELECT p.id, p.sku, p.base_unit_id, p.tracks_expiry, p.is_active
    INTO v_product
    FROM public.products AS p
    WHERE p.id = (v_item_json->>'product_id')::uuid;

    IF NOT FOUND THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23503',
          MESSAGE = pg_catalog.format('Item #%s references non-existent product.', v_item_idx),
          DETAIL  = 'stockwise_code=PRODUCT_NOT_FOUND';
    END IF;

    -- Archived products cannot receive opening_stock or stock_in (Master Spec F10)
    IF NOT v_product.is_active AND p_transaction_type IN ('opening_stock', 'stock_in') THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = pg_catalog.format(
            'Archived product %s cannot be used for %s.',
            v_product.sku,
            p_transaction_type
          ),
          DETAIL  = 'stockwise_code=PRODUCT_ARCHIVED';
    END IF;

    -- Prevent duplicate active opening_stock for the same product/location (Master Spec F3)
    IF p_transaction_type = 'opening_stock' THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.inventory_transaction_items AS iti
        JOIN public.inventory_transactions AS it ON it.id = iti.transaction_id
        WHERE it.transaction_type = 'opening_stock'
          AND it.id <> v_tx_id
          AND iti.product_id = v_product.id
          AND iti.location_id = v_location_id
          AND NOT EXISTS (
            SELECT 1
            FROM public.inventory_transactions AS rev
            WHERE rev.reversal_of_transaction_id = it.id
          )
      )
      INTO v_dup_opening;

      IF v_dup_opening THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '23505',
            MESSAGE = pg_catalog.format(
              'Opening stock already exists for product %s at this location.',
              v_product.sku
            ),
            DETAIL  = 'stockwise_code=OPENING_STOCK_ALREADY_EXISTS';
      END IF;
    END IF;

    -- Enforce expiry_tracking feature flag inside the RPC (Master Spec E5)
    IF v_product.tracks_expiry AND NOT private.is_feature_enabled('expiry_tracking') THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = pg_catalog.format(
            'Feature expiry_tracking must be enabled before transacting expiry-tracked product %s.',
            v_product.sku
          ),
          DETAIL  = 'stockwise_code=EXPIRY_TRACKING_DISABLED';
    END IF;

    -- Resolve movement direction
    IF p_transaction_type IN ('opening_stock', 'stock_in') THEN
      IF v_item_json ? 'movement_direction' AND (v_item_json->>'movement_direction')::smallint <> 1 THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '22023',
            MESSAGE = pg_catalog.format('Item #%s must have movement_direction = 1 for %s.', v_item_idx, p_transaction_type),
            DETAIL  = 'stockwise_code=INVALID_MOVEMENT_DIRECTION';
      END IF;
      v_direction := 1;
    ELSIF p_transaction_type = 'stock_out' THEN
      IF v_item_json ? 'movement_direction' AND (v_item_json->>'movement_direction')::smallint <> -1 THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '22023',
            MESSAGE = pg_catalog.format('Item #%s must have movement_direction = -1 for stock_out.', v_item_idx),
            DETAIL  = 'stockwise_code=INVALID_MOVEMENT_DIRECTION';
      END IF;
      v_direction := -1;
    ELSE
      IF NOT (v_item_json ? 'movement_direction')
         OR (v_item_json->>'movement_direction')::smallint NOT IN (-1, 1) THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '22023',
            MESSAGE = pg_catalog.format('Item #%s requires movement_direction (1 or -1) for adjustment.', v_item_idx),
            DETAIL  = 'stockwise_code=INVALID_MOVEMENT_DIRECTION';
      END IF;
      v_direction := (v_item_json->>'movement_direction')::smallint;
    END IF;

    -- Parse quantity and unit conversion
    IF NOT (v_item_json ? 'entered_quantity') OR (v_item_json->>'entered_quantity') IS NULL THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '22023',
          MESSAGE = pg_catalog.format('Item #%s requires entered_quantity.', v_item_idx),
          DETAIL  = 'stockwise_code=INVALID_QUANTITY';
    END IF;

    v_entered_qty := (v_item_json->>'entered_quantity')::NUMERIC(18,4);
    IF v_entered_qty <= 0 THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '22023',
          MESSAGE = pg_catalog.format('Item #%s entered_quantity must be greater than zero.', v_item_idx),
          DETAIL  = 'stockwise_code=INVALID_QUANTITY';
    END IF;

    v_entered_unit_id := COALESCE(
      NULLIF(v_item_json->>'entered_unit_id', '')::uuid,
      v_product.base_unit_id
    );

    SELECT u.id, u.code, u.dimension, u.allows_decimal
    INTO v_entered_unit
    FROM public.units AS u
    WHERE u.id = v_entered_unit_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23503',
          MESSAGE = pg_catalog.format('Item #%s references non-existent entered_unit_id.', v_item_idx),
          DETAIL  = 'stockwise_code=UNIT_NOT_FOUND';
    END IF;

    IF NOT v_entered_unit.allows_decimal AND v_entered_qty <> pg_catalog.trunc(v_entered_qty) THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '22023',
          MESSAGE = pg_catalog.format(
            'Item #%s unit %s does not allow decimal quantities.',
            v_item_idx,
            v_entered_unit.code
          ),
          DETAIL  = 'stockwise_code=INTEGER_UNIT_REQUIRED';
    END IF;

    IF v_entered_unit_id = v_product.base_unit_id THEN
      v_conv_factor := 1.000000;
    ELSE
      SELECT puc.conversion_factor
      INTO v_conv_factor
      FROM public.product_unit_conversions AS puc
      WHERE puc.product_id = v_product.id
        AND puc.from_unit_id = v_entered_unit_id;

      IF v_conv_factor IS NULL THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '23503',
            MESSAGE = pg_catalog.format(
              'No unit conversion defined for product %s from unit %s.',
              v_product.sku,
              v_entered_unit.code
            ),
            DETAIL  = 'stockwise_code=UNIT_CONVERSION_NOT_FOUND';
      END IF;
    END IF;

    v_base_qty := pg_catalog.round(v_entered_qty * v_conv_factor, 4);
    IF v_base_qty <= 0 THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '22023',
          MESSAGE = pg_catalog.format('Item #%s converted base_quantity must be positive.', v_item_idx),
          DETAIL  = 'stockwise_code=INVALID_QUANTITY';
    END IF;

    v_item_notes    := NULLIF(v_item_json->>'notes', '');
    v_unit_cost_raw := NULLIF(v_item_json->>'unit_cost', '')::NUMERIC(18,4);
    v_batch_id      := NULLIF(v_item_json->>'batch_id', '')::uuid;
    v_batch_number  := NULLIF(pg_catalog.btrim(COALESCE(v_item_json->>'batch_number', '')), '');
    v_expiry_date   := NULLIF(v_item_json->>'expiry_date', '')::date;
    v_mfg_date      := NULLIF(v_item_json->>'manufactured_date', '')::date;

    -- Read live locked aggregate balance
    SELECT ib.quantity_on_hand, ib.average_unit_cost, ib.total_value, ib.version
    INTO v_bal
    FROM public.inventory_balances AS ib
    WHERE ib.product_id = v_product.id
      AND ib.location_id = v_location_id;

    -- -------------------------------------------------------------------------
    -- Branch A: INCOMING movement (+1)
    -- -------------------------------------------------------------------------
    IF v_direction = 1 THEN
      IF p_transaction_type IN ('opening_stock', 'stock_in') THEN
        IF v_unit_cost_raw IS NULL OR v_unit_cost_raw < 0 THEN
          RAISE EXCEPTION
            USING
              ERRCODE = '22023',
              MESSAGE = pg_catalog.format(
                'Item #%s requires a non-negative unit_cost for %s.',
                v_item_idx,
                p_transaction_type
              ),
              DETAIL  = 'stockwise_code=INVALID_UNIT_COST';
        END IF;
        v_unit_cost := v_unit_cost_raw;
      ELSE
        -- Positive adjustment (Master Spec D6): reuse existing avg cost or require explicit input
        IF v_unit_cost_raw IS NOT NULL THEN
          IF v_unit_cost_raw < 0 THEN
            RAISE EXCEPTION
              USING
                ERRCODE = '22023',
                MESSAGE = pg_catalog.format('Item #%s unit_cost cannot be negative.', v_item_idx),
                DETAIL  = 'stockwise_code=INVALID_UNIT_COST';
          END IF;
          v_unit_cost := v_unit_cost_raw;
        ELSIF v_bal.average_unit_cost > 0 THEN
          v_unit_cost := v_bal.average_unit_cost;
        ELSE
          RAISE EXCEPTION
            USING
              ERRCODE = '22023',
              MESSAGE = pg_catalog.format(
                'Item #%s positive adjustment requires explicit unit_cost when no existing average cost exists.',
                v_item_idx
              ),
              DETAIL  = 'stockwise_code=INVALID_UNIT_COST';
        END IF;
      END IF;

      -- Resolve batch for incoming stock
      IF v_product.tracks_expiry THEN
        IF v_batch_id IS NOT NULL THEN
          SELECT sb.id, sb.product_id, sb.expiry_date
          INTO v_existing_batch
          FROM public.stock_batches AS sb
          WHERE sb.id = v_batch_id;

          IF NOT FOUND OR v_existing_batch.product_id <> v_product.id THEN
            RAISE EXCEPTION
              USING
                ERRCODE = '23514',
                MESSAGE = pg_catalog.format('Item #%s batch_id does not belong to product %s.', v_item_idx, v_product.sku),
                DETAIL  = 'stockwise_code=BATCH_PRODUCT_MISMATCH';
          END IF;
        ELSIF v_batch_number IS NOT NULL THEN
          SELECT sb.id, sb.expiry_date
          INTO v_existing_batch
          FROM public.stock_batches AS sb
          WHERE sb.product_id = v_product.id
            AND sb.batch_number = v_batch_number;

          IF FOUND THEN
            IF v_expiry_date IS NOT NULL AND v_existing_batch.expiry_date <> v_expiry_date THEN
              RAISE EXCEPTION
                USING
                  ERRCODE = '23514',
                  MESSAGE = pg_catalog.format(
                    'Batch %s for product %s already exists with expiry_date %s (cannot conflict with %s).',
                    v_batch_number,
                    v_product.sku,
                    v_existing_batch.expiry_date,
                    v_expiry_date
                  ),
                  DETAIL  = 'stockwise_code=BATCH_EXPIRY_MISMATCH';
            END IF;
            v_batch_id := v_existing_batch.id;
          ELSE
            IF v_expiry_date IS NULL THEN
              RAISE EXCEPTION
                USING
                  ERRCODE = '23514',
                  MESSAGE = pg_catalog.format(
                    'Item #%s requires expiry_date when creating batch %s for expiry-tracked product %s.',
                    v_item_idx,
                    v_batch_number,
                    v_product.sku
                  ),
                  DETAIL  = 'stockwise_code=EXPIRY_DATE_REQUIRED';
            END IF;

            INSERT INTO public.stock_batches (
              product_id,
              batch_number,
              manufactured_date,
              expiry_date,
              supplier_id
            )
            VALUES (
              v_product.id,
              v_batch_number,
              v_mfg_date,
              v_expiry_date,
              p_supplier_id
            )
            RETURNING id INTO v_batch_id;
          END IF;
        ELSE
          RAISE EXCEPTION
            USING
              ERRCODE = '23514',
              MESSAGE = pg_catalog.format(
                'Item #%s requires batch_number and expiry_date (or existing batch_id) for expiry-tracked product %s.',
                v_item_idx,
                v_product.sku
              ),
              DETAIL  = 'stockwise_code=BATCH_NUMBER_REQUIRED';
        END IF;

        INSERT INTO public.batch_inventory_balances (product_id, location_id, batch_id)
        VALUES (v_product.id, v_location_id, v_batch_id)
        ON CONFLICT (product_id, location_id, batch_id) DO NOTHING;

        PERFORM 1
        FROM public.batch_inventory_balances AS bib
        WHERE bib.product_id = v_product.id
          AND bib.location_id = v_location_id
          AND bib.batch_id = v_batch_id
        FOR UPDATE;
      ELSE
        IF v_batch_id IS NOT NULL OR v_batch_number IS NOT NULL THEN
          RAISE EXCEPTION
            USING
              ERRCODE = '23514',
              MESSAGE = pg_catalog.format(
                'Item #%s batch metadata is not permitted for non-expiry product %s.',
                v_item_idx,
                v_product.sku
              ),
              DETAIL  = 'stockwise_code=BATCH_NOT_ALLOWED_FOR_NON_EXPIRY';
        END IF;
        v_batch_id := NULL;
      END IF;

      -- Moving weighted average update (Master Spec D6)
      v_in_val  := pg_catalog.round(v_base_qty * v_unit_cost, 4);
      v_new_qty := v_bal.quantity_on_hand + v_base_qty;
      v_new_val := pg_catalog.round(v_bal.total_value + v_in_val, 4);
      v_new_avg := pg_catalog.round(v_new_val / v_new_qty, 4);

      INSERT INTO public.inventory_transaction_items (
        transaction_id,
        product_id,
        location_id,
        entered_quantity,
        entered_unit_id,
        conversion_factor_snapshot,
        base_quantity,
        movement_direction,
        unit_cost,
        notes
      )
      VALUES (
        v_tx_id,
        v_product.id,
        v_location_id,
        v_entered_qty,
        v_entered_unit_id,
        v_conv_factor,
        v_base_qty,
        1,
        v_unit_cost,
        v_item_notes
      )
      RETURNING id INTO v_tx_item_id;

      INSERT INTO public.inventory_transaction_item_allocations (
        transaction_item_id,
        batch_id,
        allocated_quantity
      )
      VALUES (
        v_tx_item_id,
        v_batch_id,
        v_base_qty
      )
      RETURNING id INTO v_alloc_id;

      INSERT INTO public.stock_movements (
        allocation_id,
        transaction_id,
        product_id,
        location_id,
        batch_id,
        quantity_delta,
        unit_cost_snapshot,
        value_delta
      )
      VALUES (
        v_alloc_id,
        v_tx_id,
        v_product.id,
        v_location_id,
        v_batch_id,
        v_base_qty,
        v_unit_cost,
        v_in_val
      );

      UPDATE public.inventory_balances
      SET
        quantity_on_hand  = v_new_qty,
        average_unit_cost = v_new_avg,
        total_value       = v_new_val,
        version           = version + 1
      WHERE product_id = v_product.id
        AND location_id = v_location_id;

      IF v_batch_id IS NOT NULL THEN
        UPDATE public.batch_inventory_balances
        SET
          quantity_on_hand = quantity_on_hand + v_base_qty,
          version          = version + 1
        WHERE product_id = v_product.id
          AND location_id = v_location_id
          AND batch_id = v_batch_id;
      END IF;

    -- -------------------------------------------------------------------------
    -- Branch B: OUTGOING movement (-1)
    -- -------------------------------------------------------------------------
    ELSE
      IF v_bal.quantity_on_hand < v_base_qty THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '23514',
            MESSAGE = pg_catalog.format(
              'Insufficient stock for product %s: requested %s, available %s.',
              v_product.sku,
              v_base_qty,
              v_bal.quantity_on_hand
            ),
            DETAIL  = 'stockwise_code=INSUFFICIENT_STOCK';
      END IF;

      v_unit_cost := v_bal.average_unit_cost;
      v_new_qty   := v_bal.quantity_on_hand - v_base_qty;

      -- Zero-balance deterministic policy (Master Spec D6)
      IF v_new_qty = 0 THEN
        v_total_out_val := v_bal.total_value;
        v_new_val       := 0;
        v_new_avg       := 0;
      ELSE
        v_total_out_val := LEAST(v_bal.total_value, pg_catalog.round(v_base_qty * v_unit_cost, 4));
        v_new_val       := pg_catalog.round(v_bal.total_value - v_total_out_val, 4);
        v_new_avg       := v_bal.average_unit_cost;
      END IF;

      INSERT INTO public.inventory_transaction_items (
        transaction_id,
        product_id,
        location_id,
        entered_quantity,
        entered_unit_id,
        conversion_factor_snapshot,
        base_quantity,
        movement_direction,
        unit_cost,
        notes
      )
      VALUES (
        v_tx_id,
        v_product.id,
        v_location_id,
        v_entered_qty,
        v_entered_unit_id,
        v_conv_factor,
        v_base_qty,
        -1,
        v_unit_cost,
        v_item_notes
      )
      RETURNING id INTO v_tx_item_id;

      IF NOT v_product.tracks_expiry THEN
        IF COALESCE(p_reason_code, '') = 'expired' THEN
          RAISE EXCEPTION
            USING
              ERRCODE = '23514',
              MESSAGE = pg_catalog.format(
                'Expired disposal requires an expiry-tracked product (product %s does not track expiry).',
                v_product.sku
              ),
              DETAIL  = 'stockwise_code=EXPIRED_DISPOSAL_PRODUCT_NOT_TRACKED';
        END IF;

        IF v_batch_id IS NOT NULL OR v_batch_number IS NOT NULL THEN
          RAISE EXCEPTION
            USING
              ERRCODE = '23514',
              MESSAGE = pg_catalog.format(
                'Item #%s batch metadata is not permitted for non-expiry product %s.',
                v_item_idx,
                v_product.sku
              ),
              DETAIL  = 'stockwise_code=BATCH_NOT_ALLOWED_FOR_NON_EXPIRY';
        END IF;

        INSERT INTO public.inventory_transaction_item_allocations (
          transaction_item_id,
          batch_id,
          allocated_quantity
        )
        VALUES (v_tx_item_id, NULL, v_base_qty)
        RETURNING id INTO v_alloc_id;

        INSERT INTO public.stock_movements (
          allocation_id,
          transaction_id,
          product_id,
          location_id,
          batch_id,
          quantity_delta,
          unit_cost_snapshot,
          value_delta
        )
        VALUES (
          v_alloc_id,
          v_tx_id,
          v_product.id,
          v_location_id,
          NULL,
          -v_base_qty,
          v_unit_cost,
          -v_total_out_val
        );
      ELSE
        v_allow_expired := (p_transaction_type = 'stock_out' AND COALESCE(p_reason_code, '') = 'expired');

        IF v_allow_expired AND v_batch_id IS NULL THEN
          RAISE EXCEPTION
            USING
              ERRCODE = '22023',
              MESSAGE = pg_catalog.format(
                'Expired disposal requires an explicitly selected batch_id for item #%s.',
                v_item_idx
              ),
              DETAIL  = 'stockwise_code=EXPIRED_DISPOSAL_BATCH_REQUIRED';
        END IF;

        IF v_batch_id IS NOT NULL THEN
          SELECT bib.quantity_on_hand, sb.expiry_date, sb.batch_number
          INTO v_batch_rec
          FROM public.batch_inventory_balances AS bib
          JOIN public.stock_batches AS sb ON sb.id = bib.batch_id
          WHERE bib.product_id = v_product.id
            AND bib.location_id = v_location_id
            AND bib.batch_id = v_batch_id;

          IF NOT FOUND THEN
            RAISE EXCEPTION
              USING
                ERRCODE = '23514',
                MESSAGE = pg_catalog.format(
                  'Batch %s has no available balance for product %s.',
                  v_batch_id,
                  v_product.sku
                ),
                DETAIL  = 'stockwise_code=BATCH_BALANCE_UNAVAILABLE';
          END IF;

          IF NOT v_allow_expired AND v_batch_rec.expiry_date < v_business_today THEN
            RAISE EXCEPTION
              USING
                ERRCODE = '23514',
                MESSAGE = pg_catalog.format(
                  'Expired batch %s cannot be allocated with reason_code=%s; use reason_code=expired for disposal.',
                  v_batch_rec.batch_number,
                  COALESCE(p_reason_code, '<null>')
                ),
                DETAIL  = 'stockwise_code=EXPIRED_BATCH_BLOCKED';
          END IF;

          IF v_allow_expired AND v_batch_rec.expiry_date >= v_business_today THEN
            RAISE EXCEPTION
              USING
                ERRCODE = '23514',
                MESSAGE = pg_catalog.format(
                  'Batch %s (expiry %s) is not expired as of %s and cannot be disposed with reason_code=expired.',
                  v_batch_rec.batch_number,
                  v_batch_rec.expiry_date,
                  v_business_today
                ),
                DETAIL  = 'stockwise_code=EXPIRED_DISPOSAL_NOT_EXPIRED';
          END IF;

          IF v_batch_rec.quantity_on_hand < v_base_qty THEN
            RAISE EXCEPTION
              USING
                ERRCODE = '23514',
                MESSAGE = pg_catalog.format(
                  'Insufficient batch stock for %s (batch %s): requested %s, available %s.',
                  v_product.sku,
                  v_batch_rec.batch_number,
                  v_base_qty,
                  v_batch_rec.quantity_on_hand
                ),
                DETAIL  = 'stockwise_code=INSUFFICIENT_BATCH_STOCK';
          END IF;

          INSERT INTO public.inventory_transaction_item_allocations (
            transaction_item_id,
            batch_id,
            allocated_quantity
          )
          VALUES (v_tx_item_id, v_batch_id, v_base_qty)
          RETURNING id INTO v_alloc_id;

          INSERT INTO public.stock_movements (
            allocation_id,
            transaction_id,
            product_id,
            location_id,
            batch_id,
            quantity_delta,
            unit_cost_snapshot,
            value_delta
          )
          VALUES (
            v_alloc_id,
            v_tx_id,
            v_product.id,
            v_location_id,
            v_batch_id,
            -v_base_qty,
            v_unit_cost,
            -v_total_out_val
          );

          UPDATE public.batch_inventory_balances
          SET
            quantity_on_hand = quantity_on_hand - v_base_qty,
            version          = version + 1
          WHERE product_id = v_product.id
            AND location_id = v_location_id
            AND batch_id = v_batch_id;
        ELSE
          v_remaining_qty := v_base_qty;
          v_remaining_val := v_total_out_val;

          FOR v_batch_rec IN
            SELECT
              bib.batch_id,
              bib.quantity_on_hand,
              sb.expiry_date,
              sb.received_at
            FROM public.batch_inventory_balances AS bib
            JOIN public.stock_batches AS sb ON sb.id = bib.batch_id
            WHERE bib.product_id = v_product.id
              AND bib.location_id = v_location_id
              AND bib.quantity_on_hand > 0
              AND sb.expiry_date >= v_business_today
            ORDER BY sb.expiry_date ASC, sb.received_at ASC, sb.id ASC
          LOOP
            EXIT WHEN v_remaining_qty <= 0;

            v_take_qty := LEAST(v_batch_rec.quantity_on_hand, v_remaining_qty);
            IF v_take_qty = v_remaining_qty THEN
              v_alloc_val := v_remaining_val;
            ELSE
              v_alloc_val := LEAST(v_remaining_val, pg_catalog.round(v_take_qty * v_unit_cost, 4));
            END IF;

            INSERT INTO public.inventory_transaction_item_allocations (
              transaction_item_id,
              batch_id,
              allocated_quantity
            )
            VALUES (v_tx_item_id, v_batch_rec.batch_id, v_take_qty)
            RETURNING id INTO v_alloc_id;

            INSERT INTO public.stock_movements (
              allocation_id,
              transaction_id,
              product_id,
              location_id,
              batch_id,
              quantity_delta,
              unit_cost_snapshot,
              value_delta
            )
            VALUES (
              v_alloc_id,
              v_tx_id,
              v_product.id,
              v_location_id,
              v_batch_rec.batch_id,
              -v_take_qty,
              v_unit_cost,
              -v_alloc_val
            );

            UPDATE public.batch_inventory_balances
            SET
              quantity_on_hand = quantity_on_hand - v_take_qty,
              version          = version + 1
            WHERE product_id = v_product.id
              AND location_id = v_location_id
              AND batch_id = v_batch_rec.batch_id;

            v_remaining_qty := v_remaining_qty - v_take_qty;
            v_remaining_val := v_remaining_val - v_alloc_val;
          END LOOP;

          IF v_remaining_qty > 0 THEN
            RAISE EXCEPTION
              USING
                ERRCODE = '23514',
                MESSAGE = pg_catalog.format(
                  'Insufficient eligible batch stock for FEFO allocation on product %s (shortfall: %s).',
                  v_product.sku,
                  v_remaining_qty
                ),
                DETAIL  = 'stockwise_code=INSUFFICIENT_FEFO_STOCK';
          END IF;
        END IF;
      END IF;

      UPDATE public.inventory_balances
      SET
        quantity_on_hand  = v_new_qty,
        average_unit_cost = v_new_avg,
        total_value       = v_new_val,
        version           = version + 1
      WHERE product_id = v_product.id
        AND location_id = v_location_id;
    END IF;
  END LOOP;

  -- 7. Record audit trail
  PERFORM private.write_audit_log(
    v_actor_id,
    'inventory_transaction_posted',
    'inventory_transaction',
    v_tx_id,
    pg_catalog.jsonb_build_object(
      'transaction_number', v_tx_number,
      'transaction_type', p_transaction_type,
      'location_id', v_location_id,
      'reason_code', p_reason_code,
      'item_count', v_item_idx
    )
  );

  RETURN private.build_transaction_result(v_tx_id, false);
END;
$$;

-- Preserve existing grants on M2 inventory transaction RPC (Owner Correction B.7)
REVOKE ALL ON FUNCTION public.rpc_create_and_post_inventory_transaction(TEXT, UUID, JSONB, UUID, UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_create_and_post_inventory_transaction(TEXT, UUID, JSONB, UUID, UUID, TEXT, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_create_and_post_inventory_transaction(TEXT, UUID, JSONB, UUID, UUID, TEXT, TEXT, TEXT) TO service_role;

-- -----------------------------------------------------------------------------
-- 5. Public Import Lifecycle RPCs
--    Global Lock Ordering:
--      Level 1: Maintenance Gate -> Level 2: Feature Flag (FOR SHARE) ->
--      Level 3: Import Job (FOR UPDATE / idem lock) -> Level 4: Staging Rows
--    Grants: authenticated ONLY (NO PUBLIC, NO anon, NO service_role; B.1)
-- -----------------------------------------------------------------------------

-- 5.1 Create import job & reserve immutable random storage path
CREATE OR REPLACE FUNCTION public.rpc_create_import_job(
  p_import_type       TEXT,
  p_file_format       TEXT,
  p_original_filename TEXT,
  p_file_size_bytes   BIGINT,
  p_duplicate_policy  TEXT DEFAULT 'reject',
  p_idempotency_key   UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id      UUID;
  v_filename      TEXT;
  v_request_hash  TEXT;
  v_existing      public.import_jobs%ROWTYPE;
  v_job_id        UUID;
  v_storage_path  TEXT;
  v_created       public.import_jobs%ROWTYPE;
BEGIN
  v_actor_id := private.require_owner();
  SET LOCAL lock_timeout = '3s';

  -- Level 1: Maintenance Gate -> Level 2: Feature Flag FOR SHARE
  PERFORM private.assert_not_in_maintenance();
  PERFORM private.assert_import_export_enabled_locked();

  IF p_import_type IS NULL OR p_import_type NOT IN ('products', 'opening_stock') THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = pg_catalog.format('Unsupported M4 import_type: %s.', COALESCE(p_import_type, '<null>')),
        DETAIL  = 'stockwise_code=UNSUPPORTED_IMPORT_TYPE';
  END IF;

  IF p_file_format IS NULL OR p_file_format NOT IN ('csv', 'xlsx') THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = pg_catalog.format('Unsupported import file_format: %s.', COALESCE(p_file_format, '<null>')),
        DETAIL  = 'stockwise_code=UNSUPPORTED_FILE_FORMAT';
  END IF;

  v_filename := pg_catalog.btrim(COALESCE(p_original_filename, ''));
  IF pg_catalog.char_length(v_filename) < 1 OR pg_catalog.char_length(v_filename) > 255 THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'original_filename must be between 1 and 255 characters.',
        DETAIL  = 'stockwise_code=INVALID_FILENAME';
  END IF;

  IF p_file_size_bytes IS NULL OR p_file_size_bytes <= 0 OR p_file_size_bytes > 10485760 THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'file_size_bytes must be between 1 and 10485760 bytes (10 MB).',
        DETAIL  = 'stockwise_code=FILE_TOO_LARGE';
  END IF;

  IF p_duplicate_policy IS NULL OR p_duplicate_policy NOT IN ('reject', 'skip') THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'duplicate_policy must be reject or skip.',
        DETAIL  = 'stockwise_code=INVALID_DUPLICATE_POLICY';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'idempotency_key is required.',
        DETAIL  = 'stockwise_code=IDEMPOTENCY_KEY_REQUIRED';
  END IF;

  v_request_hash := private.compute_request_hash(
    pg_catalog.jsonb_build_object(
      'import_type', p_import_type,
      'file_format', p_file_format,
      'original_filename', v_filename,
      'file_size_bytes', p_file_size_bytes,
      'duplicate_policy', p_duplicate_policy
    )
  );

  -- Level 3: Job Idempotency Gate
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('stockwise:import_job:idem:' || p_idempotency_key::text, 0)
  );

  SELECT *
  INTO v_existing
  FROM public.import_jobs AS ij
  WHERE ij.idempotency_key = p_idempotency_key;

  IF FOUND THEN
    IF v_existing.request_hash = v_request_hash THEN
      RETURN pg_catalog.jsonb_build_object(
        'job_id', v_existing.id,
        'import_type', v_existing.import_type,
        'file_format', v_existing.file_format,
        'storage_path', v_existing.storage_path,
        'status', v_existing.status,
        'duplicate_policy', v_existing.duplicate_policy,
        'expires_at', v_existing.expires_at,
        'idempotent_replay', true
      );
    END IF;

    RAISE EXCEPTION
      USING
        ERRCODE = '23505',
        MESSAGE = 'Idempotency key has already been used for a different import job request.',
        DETAIL  = 'stockwise_code=IDEMPOTENCY_CONFLICT';
  END IF;

  v_job_id := pg_catalog.gen_random_uuid();
  v_storage_path := pg_catalog.format(
    'imports/%s/%s.%s',
    v_job_id,
    pg_catalog.gen_random_uuid(),
    p_file_format
  );

  INSERT INTO public.import_jobs (
    id,
    import_type,
    file_format,
    original_filename,
    storage_path,
    file_size_bytes,
    status,
    duplicate_policy,
    idempotency_key,
    request_hash,
    created_by
  )
  VALUES (
    v_job_id,
    p_import_type,
    p_file_format,
    v_filename,
    v_storage_path,
    p_file_size_bytes,
    'uploaded',
    p_duplicate_policy,
    p_idempotency_key,
    v_request_hash,
    v_actor_id
  )
  RETURNING * INTO v_created;

  PERFORM private.write_audit_log(
    v_actor_id,
    'import_job_created',
    'import_job',
    v_created.id,
    pg_catalog.jsonb_build_object(
      'import_type', v_created.import_type,
      'file_format', v_created.file_format,
      'file_size_bytes', v_created.file_size_bytes,
      'duplicate_policy', v_created.duplicate_policy
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'job_id', v_created.id,
    'import_type', v_created.import_type,
    'file_format', v_created.file_format,
    'storage_path', v_created.storage_path,
    'status', v_created.status,
    'duplicate_policy', v_created.duplicate_policy,
    'expires_at', v_created.expires_at,
    'idempotent_replay', false
  );
END;
$$;

-- 5.2 Record authoritative server-side file verification (locks out further uploads/overwrites)
CREATE OR REPLACE FUNCTION public.rpc_mark_import_source_verified(
  p_import_job_id   UUID,
  p_file_size_bytes BIGINT,
  p_file_sha256     TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id UUID;
  v_job      public.import_jobs%ROWTYPE;
  v_sha      TEXT;
BEGIN
  v_actor_id := private.require_owner();
  SET LOCAL lock_timeout = '3s';

  -- Level 1 -> Level 2 -> Level 3
  PERFORM private.assert_not_in_maintenance();
  PERFORM private.assert_import_export_enabled_locked();

  IF p_import_job_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'import_job_id is required.', DETAIL = 'stockwise_code=IMPORT_JOB_NOT_FOUND';
  END IF;

  IF p_file_size_bytes IS NULL OR p_file_size_bytes <= 0 OR p_file_size_bytes > 10485760 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Verified file_size_bytes exceeds 10 MB limit.', DETAIL = 'stockwise_code=FILE_TOO_LARGE';
  END IF;

  v_sha := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_file_sha256, '')));
  IF v_sha !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'A valid 64-character lowercase SHA-256 hex digest is required.', DETAIL = 'stockwise_code=INVALID_FILE_SHA256';
  END IF;

  SELECT *
  INTO v_job
  FROM public.import_jobs AS ij
  WHERE ij.id = p_import_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Import job not found.', DETAIL = 'stockwise_code=IMPORT_JOB_NOT_FOUND';
  END IF;

  IF v_job.source_verified_at IS NOT NULL THEN
    IF v_job.file_sha256 = v_sha AND v_job.file_size_bytes = p_file_size_bytes THEN
      RETURN pg_catalog.jsonb_build_object(
        'job_id', v_job.id,
        'status', v_job.status,
        'file_size_bytes', v_job.file_size_bytes,
        'file_sha256', v_job.file_sha256,
        'source_verified_at', v_job.source_verified_at,
        'idempotent_replay', true
      );
    END IF;

    RAISE EXCEPTION
      USING
        ERRCODE = '23505',
        MESSAGE = 'Import source file was already verified with a different SHA-256 digest or size.',
        DETAIL  = 'stockwise_code=IMPORT_SOURCE_MISMATCH';
  END IF;

  IF v_job.status <> 'uploaded' THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = pg_catalog.format('Import job in status %s cannot verify source.', v_job.status),
        DETAIL  = 'stockwise_code=IMPORT_INVALID_STATE';
  END IF;

  IF v_job.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'Import job has expired before source verification.',
        DETAIL  = 'stockwise_code=IMPORT_JOB_EXPIRED';
  END IF;

  UPDATE public.import_jobs
  SET
    file_size_bytes    = p_file_size_bytes,
    file_sha256        = v_sha,
    source_verified_at = pg_catalog.now()
  WHERE id = v_job.id
  RETURNING * INTO v_job;

  PERFORM private.write_audit_log(
    v_actor_id,
    'import_source_verified',
    'import_job',
    v_job.id,
    pg_catalog.jsonb_build_object(
      'file_size_bytes', v_job.file_size_bytes,
      'file_sha256', v_job.file_sha256
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'job_id', v_job.id,
    'status', v_job.status,
    'file_size_bytes', v_job.file_size_bytes,
    'file_sha256', v_job.file_sha256,
    'source_verified_at', v_job.source_verified_at,
    'idempotent_replay', false
  );
END;
$$;

-- 5.3 Record authoritative source verification rejection (closes upload path)
CREATE OR REPLACE FUNCTION public.rpc_fail_import_source_verification(
  p_import_job_id UUID,
  p_error_code    TEXT,
  p_error_details JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id UUID;
  v_job      public.import_jobs%ROWTYPE;
  v_code     TEXT;
BEGIN
  v_actor_id := private.require_owner();
  SET LOCAL lock_timeout = '3s';

  -- Level 1 -> Level 2 -> Level 3
  PERFORM private.assert_not_in_maintenance();
  PERFORM private.assert_import_export_enabled_locked();

  v_code := pg_catalog.btrim(COALESCE(p_error_code, ''));
  IF pg_catalog.char_length(v_code) < 1 OR pg_catalog.char_length(v_code) > 80 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'error_code is required.', DETAIL = 'stockwise_code=INVALID_ERROR_CODE';
  END IF;

  IF p_error_details IS NOT NULL AND pg_catalog.jsonb_typeof(p_error_details) <> 'object' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'error_details must be a JSON object.', DETAIL = 'stockwise_code=INVALID_ERROR_DETAILS';
  END IF;

  SELECT *
  INTO v_job
  FROM public.import_jobs AS ij
  WHERE ij.id = p_import_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Import job not found.', DETAIL = 'stockwise_code=IMPORT_JOB_NOT_FOUND';
  END IF;

  IF v_job.status <> 'uploaded' OR v_job.source_verified_at IS NOT NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = pg_catalog.format('Import job in status %s cannot fail source verification.', v_job.status),
        DETAIL  = 'stockwise_code=IMPORT_INVALID_STATE';
  END IF;

  UPDATE public.import_jobs
  SET
    status             = 'failed',
    last_error_code    = v_code,
    last_error_details = COALESCE(p_error_details, '{}'::jsonb),
    error_summary      = pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object('code', v_code, 'count', 1)
    ),
    completed_at       = pg_catalog.now()
  WHERE id = v_job.id
  RETURNING * INTO v_job;

  PERFORM private.write_audit_log(
    v_actor_id,
    'import_source_rejected',
    'import_job',
    v_job.id,
    pg_catalog.jsonb_build_object('error_code', v_code)
  );

  RETURN pg_catalog.jsonb_build_object(
    'job_id', v_job.id,
    'status', v_job.status,
    'last_error_code', v_job.last_error_code,
    'completed_at', v_job.completed_at
  );
END;
$$;

-- 5.4 Stage bounded chunks of raw rows into private.import_job_rows (idempotent)
CREATE OR REPLACE FUNCTION public.rpc_stage_import_rows(
  p_import_job_id UUID,
  p_rows          JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id      UUID;
  v_job           public.import_jobs%ROWTYPE;
  v_chunk_len     INTEGER;
  v_elem          JSONB;
  v_row_num       INTEGER;
  v_raw_payload   JSONB;
  v_existing_raw  JSONB;
  v_inserted      INTEGER := 0;
  v_replayed      INTEGER := 0;
  v_total_rows    INTEGER;
BEGIN
  v_actor_id := private.require_owner();
  SET LOCAL lock_timeout = '3s';

  -- Level 1 -> Level 2 -> Level 3
  PERFORM private.assert_not_in_maintenance();
  PERFORM private.assert_import_export_enabled_locked();

  IF p_rows IS NULL OR pg_catalog.jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'rows must be a JSON array.', DETAIL = 'stockwise_code=INVALID_STAGING_PAYLOAD';
  END IF;

  IF pg_catalog.octet_length(p_rows::text) > 1048576 THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'Staging chunk serialized JSON exceeds the 1 MB (1048576 bytes) per-call limit.',
        DETAIL  = 'stockwise_code=IMPORT_CHUNK_TOO_LARGE';
  END IF;

  v_chunk_len := pg_catalog.jsonb_array_length(p_rows);
  IF v_chunk_len = 0 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'rows array must not be empty.', DETAIL = 'stockwise_code=EMPTY_STAGING_CHUNK';
  END IF;

  IF v_chunk_len > 500 THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = pg_catalog.format('Staging chunk contains %s rows; maximum is 500 rows per RPC call.', v_chunk_len),
        DETAIL  = 'stockwise_code=IMPORT_CHUNK_TOO_LARGE';
  END IF;

  SELECT *
  INTO v_job
  FROM public.import_jobs AS ij
  WHERE ij.id = p_import_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Import job not found.', DETAIL = 'stockwise_code=IMPORT_JOB_NOT_FOUND';
  END IF;

  IF v_job.source_verified_at IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'Import source file must be verified before staging rows.',
        DETAIL  = 'stockwise_code=SOURCE_NOT_VERIFIED';
  END IF;

  IF v_job.validated_at IS NOT NULL OR v_job.status NOT IN ('uploaded', 'staging') THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = pg_catalog.format('Import job in status %s cannot accept additional staged rows.', v_job.status),
        DETAIL  = 'stockwise_code=IMPORT_INVALID_STATE';
  END IF;

  IF v_job.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Import job has expired.', DETAIL = 'stockwise_code=IMPORT_JOB_EXPIRED';
  END IF;

  -- Level 4: Insert / idempotently replay each row inside the locked job
  FOR v_elem IN
    SELECT elem FROM pg_catalog.jsonb_array_elements(p_rows) AS elem
  LOOP
    IF pg_catalog.jsonb_typeof(v_elem) <> 'object'
       OR NOT (v_elem ? 'row_number')
       OR NOT (v_elem ? 'raw_payload')
       OR pg_catalog.jsonb_typeof(v_elem->'raw_payload') <> 'object' THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '22023',
          MESSAGE = 'Each staged row must be an object containing integer row_number and JSON object raw_payload.',
          DETAIL  = 'stockwise_code=INVALID_STAGING_ROW';
    END IF;

    BEGIN
      v_row_num := (v_elem->>'row_number')::integer;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'row_number must be a positive integer.', DETAIL = 'stockwise_code=INVALID_ROW_NUMBER';
    END;

    IF v_row_num IS NULL OR v_row_num < 1 OR v_row_num > 10000 THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '22023',
          MESSAGE = 'row_number must be between 1 and 10000.',
          DETAIL  = 'stockwise_code=IMPORT_ROW_LIMIT_EXCEEDED';
    END IF;

    v_raw_payload := v_elem->'raw_payload';

    SELECT r.raw_payload
    INTO v_existing_raw
    FROM private.import_job_rows AS r
    WHERE r.import_job_id = v_job.id
      AND r.row_number = v_row_num
    FOR UPDATE;

    IF FOUND THEN
      IF v_existing_raw = v_raw_payload THEN
        v_replayed := v_replayed + 1;
        CONTINUE;
      END IF;

      RAISE EXCEPTION
        USING
          ERRCODE = '23505',
          MESSAGE = pg_catalog.format('Row #%s was already staged with a different payload.', v_row_num),
          DETAIL  = 'stockwise_code=IMPORT_ROW_CONFLICT';
    END IF;

    INSERT INTO private.import_job_rows (
      import_job_id,
      row_number,
      raw_payload,
      validation_status,
      error_messages
    )
    VALUES (
      v_job.id,
      v_row_num,
      v_raw_payload,
      'pending',
      '[]'::jsonb
    );

    v_inserted := v_inserted + 1;
  END LOOP;

  SELECT pg_catalog.count(*)::integer
  INTO v_total_rows
  FROM private.import_job_rows AS r
  WHERE r.import_job_id = v_job.id;

  IF v_total_rows > 10000 THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'Import job exceeds the 10,000-row hard limit.',
        DETAIL  = 'stockwise_code=IMPORT_ROW_LIMIT_EXCEEDED';
  END IF;

  UPDATE public.import_jobs
  SET
    status     = 'staging',
    total_rows = v_total_rows
  WHERE id = v_job.id;

  RETURN pg_catalog.jsonb_build_object(
    'job_id', v_job.id,
    'status', 'staging',
    'inserted_rows', v_inserted,
    'replayed_rows', v_replayed,
    'total_rows', v_total_rows
  );
END;
$$;

-- 5.5 Finalize validation dispatcher — FAIL CLOSED in Phase 4B (workers land in 4C/4D)
CREATE OR REPLACE FUNCTION public.rpc_finalize_import_validation(
  p_import_job_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.import_jobs%ROWTYPE;
BEGIN
  PERFORM private.require_owner();
  SET LOCAL lock_timeout = '3s';

  -- Level 1 -> Level 2 -> Level 3
  PERFORM private.assert_not_in_maintenance();
  PERFORM private.assert_import_export_enabled_locked();

  SELECT *
  INTO v_job
  FROM public.import_jobs AS ij
  WHERE ij.id = p_import_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Import job not found.', DETAIL = 'stockwise_code=IMPORT_JOB_NOT_FOUND';
  END IF;

  IF v_job.status <> 'staging' THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = pg_catalog.format('Import job in status %s cannot be finalized for validation.', v_job.status),
        DETAIL  = 'stockwise_code=IMPORT_INVALID_STATE';
  END IF;

  -- Fail closed: Phase 4C (products) and Phase 4D (opening_stock) attach their workers here.
  -- Unvalidated data is NEVER marked validated.
  RAISE EXCEPTION
    USING
      ERRCODE = '0A000',
      MESSAGE = pg_catalog.format(
        'Validation worker for import_type=%s is not ready in Phase 4B.',
        v_job.import_type
      ),
      DETAIL  = 'stockwise_code=IMPORT_WORKER_NOT_READY';
END;
$$;

-- 5.6 Start processing or recover an expired processing lease
CREATE OR REPLACE FUNCTION public.rpc_start_import_processing(
  p_import_job_id UUID,
  p_lease_seconds INTEGER DEFAULT 120
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id       UUID;
  v_job            public.import_jobs%ROWTYPE;
  v_lease_token    UUID;
  v_lease_expires  TIMESTAMPTZ;
  v_resumed        BOOLEAN := FALSE;
  v_remaining      INTEGER;
BEGIN
  v_actor_id := private.require_owner();
  SET LOCAL lock_timeout = '3s';

  -- Level 1 -> Level 2 -> Level 3
  PERFORM private.assert_not_in_maintenance();
  PERFORM private.assert_import_export_enabled_locked();

  IF p_lease_seconds IS NULL OR p_lease_seconds < 30 OR p_lease_seconds > 300 THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'lease_seconds must be between 30 and 300 seconds.',
        DETAIL  = 'stockwise_code=INVALID_LEASE_DURATION';
  END IF;

  SELECT *
  INTO v_job
  FROM public.import_jobs AS ij
  WHERE ij.id = p_import_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Import job not found.', DETAIL = 'stockwise_code=IMPORT_JOB_NOT_FOUND';
  END IF;

  IF v_job.validated_at IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'Import job must be validated before processing can start.',
        DETAIL  = 'stockwise_code=IMPORT_NOT_VALIDATED';
  END IF;

  IF v_job.status = 'validated' THEN
    IF v_job.expires_at <= pg_catalog.now() THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Import job has expired.', DETAIL = 'stockwise_code=IMPORT_JOB_EXPIRED';
    END IF;
    v_resumed := FALSE;
  ELSIF v_job.status = 'processing' THEN
    IF v_job.processing_lease_expires_at IS NOT NULL
       AND v_job.processing_lease_expires_at > pg_catalog.now() THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '55P03',
          MESSAGE = 'Another active processing lease is currently held for this import job.',
          DETAIL  = 'stockwise_code=IMPORT_LEASE_ACTIVE';
    END IF;
    -- Stale or legacy unleased processing takeover: safe recovery preserving committed rows/groups
    v_resumed := TRUE;
  ELSE
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = pg_catalog.format('Import job in status %s cannot start or resume processing.', v_job.status),
        DETAIL  = 'stockwise_code=IMPORT_INVALID_STATE';
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_remaining
  FROM private.import_job_rows AS r
  WHERE r.import_job_id = v_job.id
    AND r.validation_status = 'valid';

  v_lease_token   := pg_catalog.gen_random_uuid();
  v_lease_expires := pg_catalog.now() + pg_catalog.make_interval(secs => p_lease_seconds);

  UPDATE public.import_jobs
  SET
    status                      = 'processing',
    started_at                  = COALESCE(started_at, pg_catalog.now()),
    processing_lease_token      = v_lease_token,
    processing_lease_expires_at = v_lease_expires,
    processing_heartbeat_at     = pg_catalog.now(),
    expires_at                  = GREATEST(expires_at, pg_catalog.now() + INTERVAL '24 hours')
  WHERE id = v_job.id
  RETURNING * INTO v_job;

  PERFORM private.write_audit_log(
    v_actor_id,
    CASE WHEN v_resumed THEN 'import_processing_resumed' ELSE 'import_processing_started' END,
    'import_job',
    v_job.id,
    pg_catalog.jsonb_build_object(
      'resumed', v_resumed,
      'remaining_valid_rows', v_remaining,
      'processed_rows', v_job.processed_rows
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'job_id', v_job.id,
    'status', v_job.status,
    'lease_token', v_job.processing_lease_token,
    'lease_expires_at', v_job.processing_lease_expires_at,
    'resumed', v_resumed,
    'remaining_valid_rows', v_remaining
  );
END;
$$;

-- 5.7 Extend an active processing lease
CREATE OR REPLACE FUNCTION public.rpc_heartbeat_import_lease(
  p_import_job_id UUID,
  p_lease_token   UUID,
  p_lease_seconds INTEGER DEFAULT 120
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job           public.import_jobs%ROWTYPE;
  v_lease_expires TIMESTAMPTZ;
BEGIN
  PERFORM private.require_owner();
  SET LOCAL lock_timeout = '3s';

  -- Level 1 -> Level 2 -> Level 3
  PERFORM private.assert_not_in_maintenance();
  PERFORM private.assert_import_export_enabled_locked();

  IF p_lease_seconds IS NULL OR p_lease_seconds < 30 OR p_lease_seconds > 300 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'lease_seconds must be between 30 and 300 seconds.', DETAIL = 'stockwise_code=INVALID_LEASE_DURATION';
  END IF;

  SELECT *
  INTO v_job
  FROM public.import_jobs AS ij
  WHERE ij.id = p_import_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Import job not found.', DETAIL = 'stockwise_code=IMPORT_JOB_NOT_FOUND';
  END IF;

  IF v_job.status <> 'processing'
     OR v_job.processing_lease_token IS NULL
     OR v_job.processing_lease_token IS DISTINCT FROM p_lease_token
     OR v_job.processing_lease_expires_at IS NULL
     OR v_job.processing_lease_expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'Processing lease token is invalid or has expired.',
        DETAIL  = 'stockwise_code=IMPORT_LEASE_INVALID';
  END IF;

  v_lease_expires := pg_catalog.now() + pg_catalog.make_interval(secs => p_lease_seconds);

  UPDATE public.import_jobs
  SET
    processing_lease_expires_at = v_lease_expires,
    processing_heartbeat_at     = pg_catalog.now()
  WHERE id = v_job.id;

  RETURN pg_catalog.jsonb_build_object(
    'job_id', v_job.id,
    'status', v_job.status,
    'lease_expires_at', v_lease_expires
  );
END;
$$;

-- 5.8 Commit chunk dispatcher — FAIL CLOSED in Phase 4B (workers land in 4C/4D)
CREATE OR REPLACE FUNCTION public.rpc_commit_import_chunk(
  p_import_job_id UUID,
  p_lease_token   UUID,
  p_max_groups    INTEGER DEFAULT 25,
  p_max_rows      INTEGER DEFAULT 100
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.import_jobs%ROWTYPE;
BEGIN
  PERFORM private.require_owner();
  SET LOCAL lock_timeout = '3s';

  -- Level 1 -> Level 2 -> Level 3
  PERFORM private.assert_not_in_maintenance();
  PERFORM private.assert_import_export_enabled_locked();

  IF p_max_groups IS NULL OR p_max_groups < 1 OR p_max_groups > 100 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'p_max_groups must be between 1 and 100.', DETAIL = 'stockwise_code=INVALID_CHUNK_BOUNDS';
  END IF;

  IF p_max_rows IS NULL OR p_max_rows < 1 OR p_max_rows > 500 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'p_max_rows must be between 1 and 500.', DETAIL = 'stockwise_code=INVALID_CHUNK_BOUNDS';
  END IF;

  SELECT *
  INTO v_job
  FROM public.import_jobs AS ij
  WHERE ij.id = p_import_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Import job not found.', DETAIL = 'stockwise_code=IMPORT_JOB_NOT_FOUND';
  END IF;

  IF v_job.status <> 'processing'
     OR v_job.processing_lease_token IS NULL
     OR v_job.processing_lease_token IS DISTINCT FROM p_lease_token
     OR v_job.processing_lease_expires_at IS NULL
     OR v_job.processing_lease_expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'Processing lease token is invalid or has expired.',
        DETAIL  = 'stockwise_code=IMPORT_LEASE_INVALID';
  END IF;

  -- Fail closed: Phase 4C (products) and Phase 4D (opening_stock) attach their workers here.
  RAISE EXCEPTION
    USING
      ERRCODE = '0A000',
      MESSAGE = pg_catalog.format(
        'Commit worker for import_type=%s is not ready in Phase 4B.',
        v_job.import_type
      ),
      DETAIL  = 'stockwise_code=IMPORT_WORKER_NOT_READY';
END;
$$;

-- 5.9 Cancel unprocessed job OR safely finalize a partially committed job
CREATE OR REPLACE FUNCTION public.rpc_cancel_or_finalize_import_job(
  p_import_job_id UUID,
  p_reason        TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id       UUID;
  v_job            public.import_jobs%ROWTYPE;
  v_remaining_fail INTEGER := 0;
  v_next_status    TEXT;
  v_cancel_error   JSONB;
  v_summary        JSONB;
BEGIN
  v_actor_id := private.require_owner();
  SET LOCAL lock_timeout = '3s';

  -- Level 1 -> Level 2 -> Level 3
  PERFORM private.assert_not_in_maintenance();
  PERFORM private.assert_import_export_enabled_locked();

  SELECT *
  INTO v_job
  FROM public.import_jobs AS ij
  WHERE ij.id = p_import_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Import job not found.', DETAIL = 'stockwise_code=IMPORT_JOB_NOT_FOUND';
  END IF;

  IF v_job.status IN ('completed', 'completed_with_errors', 'failed', 'cancelled', 'expired') THEN
    RETURN pg_catalog.jsonb_build_object(
      'job_id', v_job.id,
      'status', v_job.status,
      'processed_rows', v_job.processed_rows,
      'succeeded_rows', v_job.succeeded_rows,
      'skipped_rows', v_job.skipped_rows,
      'failed_rows', v_job.failed_rows,
      'idempotent_replay', true
    );
  END IF;

  IF v_job.processed_rows = 0 THEN
    -- No live business records were committed: safe cancellation
    v_next_status := 'cancelled';
    UPDATE public.import_jobs
    SET
      status                      = v_next_status,
      processing_lease_token      = NULL,
      processing_lease_expires_at = NULL,
      processing_heartbeat_at     = NULL,
      last_error_code             = 'IMPORT_CANCELLED_BY_OWNER',
      last_error_details          = CASE
        WHEN p_reason IS NOT NULL AND pg_catalog.btrim(p_reason) <> ''
          THEN pg_catalog.jsonb_build_object('reason', pg_catalog.left(pg_catalog.btrim(p_reason), 200))
        ELSE '{}'::jsonb
      END,
      completed_at                = pg_catalog.now()
    WHERE id = v_job.id
    RETURNING * INTO v_job;
  ELSE
    -- Partially committed job: NEVER undo committed products or transactions!
    -- Mark only remaining unexecuted 'valid' rows as 'failed' and finalize as completed_with_errors.
    v_cancel_error := private.make_import_error(
      'IMPORT_CANCELLED_BY_OWNER',
      'importExport.rowErrors.importCancelledByOwner',
      NULL,
      '{}'::jsonb,
      'system'
    );

    -- Level 4: lock remaining valid rows in deterministic row_number order
    WITH target_rows AS (
      SELECT r.id
      FROM private.import_job_rows AS r
      WHERE r.import_job_id = v_job.id
        AND r.validation_status = 'valid'
      ORDER BY r.row_number ASC
      FOR UPDATE
    )
    UPDATE private.import_job_rows AS r
    SET
      validation_status = 'failed',
      error_messages    = r.error_messages || pg_catalog.jsonb_build_array(v_cancel_error),
      processed_at      = pg_catalog.now()
    FROM target_rows AS tr
    WHERE r.id = tr.id;

    GET DIAGNOSTICS v_remaining_fail = ROW_COUNT;

    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object('code', s.code, 'count', s.cnt)
        ORDER BY s.cnt DESC, s.code ASC
      ),
      '[]'::jsonb
    )
    INTO v_summary
    FROM (
      SELECT elem->>'code' AS code, pg_catalog.count(*)::integer AS cnt
      FROM private.import_job_rows AS r,
           LATERAL pg_catalog.jsonb_array_elements(r.error_messages) AS elem
      WHERE r.import_job_id = v_job.id
      GROUP BY elem->>'code'
      LIMIT 20
    ) AS s;

    v_next_status := 'completed_with_errors';

    UPDATE public.import_jobs
    SET
      status                      = v_next_status,
      failed_rows                 = v_job.failed_rows + v_remaining_fail,
      processed_rows              = v_job.succeeded_rows + v_job.skipped_rows + v_job.failed_rows + v_remaining_fail,
      error_summary               = v_summary,
      processing_lease_token      = NULL,
      processing_lease_expires_at = NULL,
      processing_heartbeat_at     = NULL,
      last_error_code             = 'IMPORT_CANCELLED_BY_OWNER',
      completed_at                = pg_catalog.now()
    WHERE id = v_job.id
    RETURNING * INTO v_job;
  END IF;

  PERFORM private.write_audit_log(
    v_actor_id,
    CASE WHEN v_next_status = 'cancelled' THEN 'import_job_cancelled' ELSE 'import_job_completed_with_errors' END,
    'import_job',
    v_job.id,
    pg_catalog.jsonb_build_object(
      'status', v_job.status,
      'succeeded_rows', v_job.succeeded_rows,
      'skipped_rows', v_job.skipped_rows,
      'failed_rows', v_job.failed_rows,
      'aborted_remaining_rows', v_remaining_fail
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'job_id', v_job.id,
    'status', v_job.status,
    'processed_rows', v_job.processed_rows,
    'succeeded_rows', v_job.succeeded_rows,
    'skipped_rows', v_job.skipped_rows,
    'failed_rows', v_job.failed_rows,
    'aborted_remaining_rows', v_remaining_fail,
    'idempotent_replay', false
  );
END;
$$;

-- 5.10 Expire stale unprocessed jobs & safely finalize expired partially committed jobs
--      Respects Maintenance Gate (Level 1) while remaining operable when import_export = false (B.2 / E).
CREATE OR REPLACE FUNCTION public.rpc_expire_stale_import_jobs(
  p_limit INTEGER DEFAULT 50
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id        UUID;
  v_job             public.import_jobs%ROWTYPE;
  v_expired_count   INTEGER := 0;
  v_partial_count   INTEGER := 0;
  v_remaining_fail  INTEGER;
  v_exp_error       JSONB;
  v_summary         JSONB;
  v_cleanup_paths   JSONB := '[]'::jsonb;
BEGIN
  v_actor_id := private.require_owner();
  SET LOCAL lock_timeout = '3s';

  -- Level 1: Maintenance Gate (intentionally does NOT require import_export = true)
  PERFORM private.assert_not_in_maintenance();

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 200 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'p_limit must be between 1 and 200.', DETAIL = 'stockwise_code=INVALID_LIMIT';
  END IF;

  v_exp_error := private.make_import_error(
    'IMPORT_EXPIRED_BEFORE_COMPLETION',
    'importExport.rowErrors.importExpiredBeforeCompletion',
    NULL,
    '{}'::jsonb,
    'system'
  );

  -- Level 3: Deterministic order with SKIP LOCKED to avoid blocking active work
  FOR v_job IN
    SELECT *
    FROM public.import_jobs AS ij
    WHERE ij.expires_at <= pg_catalog.now()
      AND (
        ij.status IN ('uploaded', 'staging', 'validated')
        OR (
          ij.status = 'processing'
          AND (ij.processing_lease_expires_at IS NULL OR ij.processing_lease_expires_at <= pg_catalog.now())
        )
      )
    ORDER BY ij.id ASC
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  LOOP
    IF v_job.processed_rows = 0 THEN
      -- Safe to mark expired and release unprocessed staging rows
      UPDATE public.import_jobs
      SET
        status                      = 'expired',
        processing_lease_token      = NULL,
        processing_lease_expires_at = NULL,
        processing_heartbeat_at     = NULL,
        last_error_code             = 'IMPORT_JOB_EXPIRED',
        completed_at                = pg_catalog.now()
      WHERE id = v_job.id;

      PERFORM pg_catalog.set_config('stockwise.allow_unprocessed_import_cleanup', 'on', true);
      DELETE FROM private.import_job_rows AS r
      WHERE r.import_job_id = v_job.id;
      PERFORM pg_catalog.set_config('stockwise.allow_unprocessed_import_cleanup', 'off', true);

      v_expired_count := v_expired_count + 1;

      PERFORM private.write_audit_log(
        v_actor_id,
        'import_job_expired',
        'import_job',
        v_job.id,
        pg_catalog.jsonb_build_object('previous_status', v_job.status)
      );
    ELSE
      -- Partially committed job: preserve ALL committed products/transactions & history!
      WITH target_rows AS (
        SELECT r.id
        FROM private.import_job_rows AS r
        WHERE r.import_job_id = v_job.id
          AND r.validation_status = 'valid'
        ORDER BY r.row_number ASC
        FOR UPDATE
      )
      UPDATE private.import_job_rows AS r
      SET
        validation_status = 'failed',
        error_messages    = r.error_messages || pg_catalog.jsonb_build_array(v_exp_error),
        processed_at      = pg_catalog.now()
      FROM target_rows AS tr
      WHERE r.id = tr.id;

      GET DIAGNOSTICS v_remaining_fail = ROW_COUNT;

      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object('code', s.code, 'count', s.cnt)
          ORDER BY s.cnt DESC, s.code ASC
        ),
        '[]'::jsonb
      )
      INTO v_summary
      FROM (
        SELECT elem->>'code' AS code, pg_catalog.count(*)::integer AS cnt
        FROM private.import_job_rows AS r,
             LATERAL pg_catalog.jsonb_array_elements(r.error_messages) AS elem
        WHERE r.import_job_id = v_job.id
        GROUP BY elem->>'code'
        LIMIT 20
      ) AS s;

      UPDATE public.import_jobs
      SET
        status                      = 'completed_with_errors',
        failed_rows                 = v_job.failed_rows + v_remaining_fail,
        processed_rows              = v_job.succeeded_rows + v_job.skipped_rows + v_job.failed_rows + v_remaining_fail,
        error_summary               = v_summary,
        processing_lease_token      = NULL,
        processing_lease_expires_at = NULL,
        processing_heartbeat_at     = NULL,
        last_error_code             = 'IMPORT_EXPIRED_BEFORE_COMPLETION',
        completed_at                = pg_catalog.now()
      WHERE id = v_job.id;

      v_partial_count := v_partial_count + 1;

      PERFORM private.write_audit_log(
        v_actor_id,
        'import_job_completed_with_errors',
        'import_job',
        v_job.id,
        pg_catalog.jsonb_build_object(
          'reason', 'expired_after_partial_commit',
          'succeeded_rows', v_job.succeeded_rows,
          'expired_remaining_rows', v_remaining_fail
        )
      );
    END IF;
  END LOOP;

  -- Return terminal jobs whose temporary storage file can safely be removed
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object('job_id', c.id, 'storage_path', c.storage_path)
      ORDER BY c.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_cleanup_paths
  FROM (
    SELECT ij.id, ij.storage_path
    FROM public.import_jobs AS ij
    WHERE ij.storage_cleaned_at IS NULL
      AND ij.status IN ('completed', 'completed_with_errors', 'failed', 'cancelled', 'expired')
    ORDER BY ij.id ASC
    LIMIT p_limit
  ) AS c;

  RETURN pg_catalog.jsonb_build_object(
    'expired_count', v_expired_count,
    'finalized_partial_count', v_partial_count,
    'storage_cleanup_candidates', v_cleanup_paths
  );
END;
$$;

-- 5.11 Record completed storage cleanup (respects Maintenance Gate; operable when import_export = false)
CREATE OR REPLACE FUNCTION public.rpc_mark_import_storage_cleaned(
  p_import_job_ids UUID[]
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_updated INTEGER := 0;
BEGIN
  PERFORM private.require_owner();
  SET LOCAL lock_timeout = '3s';

  -- Level 1: Maintenance Gate (intentionally does NOT require import_export = true)
  PERFORM private.assert_not_in_maintenance();

  IF p_import_job_ids IS NULL OR pg_catalog.cardinality(p_import_job_ids) = 0 THEN
    RETURN 0;
  END IF;

  WITH locked_jobs AS (
    SELECT ij.id
    FROM public.import_jobs AS ij
    WHERE ij.id = ANY(p_import_job_ids)
      AND ij.storage_cleaned_at IS NULL
      AND ij.status IN ('completed', 'completed_with_errors', 'failed', 'cancelled', 'expired')
    ORDER BY ij.id ASC
    FOR UPDATE
  )
  UPDATE public.import_jobs AS ij
  SET storage_cleaned_at = pg_catalog.now()
  FROM locked_jobs AS lj
  WHERE ij.id = lj.id;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated;
END;
$$;

-- 5.12 Read-only Owner error & traceability history (keyset pagination on row_number)
--      ONLY exception to Maintenance & Feature Gates (Owner-only; B.1 & B.2).
CREATE OR REPLACE FUNCTION public.rpc_get_import_job_errors(
  p_import_job_id    UUID,
  p_after_row_number INTEGER DEFAULT 0,
  p_limit            INTEGER DEFAULT 100,
  p_status_filter    TEXT[] DEFAULT ARRAY['invalid', 'failed', 'skipped']::text[]
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job             public.import_jobs%ROWTYPE;
  v_effective_limit INTEGER;
  v_after           INTEGER;
  v_filter          TEXT[];
  v_rows            JSONB := '[]'::jsonb;
  v_total_matching  INTEGER := 0;
  v_last_row_num    INTEGER := NULL;
  v_has_more        BOOLEAN := FALSE;
  v_fetched_count   INTEGER := 0;
BEGIN
  -- Owner-only read access: intentionally permitted during maintenance AND when import_export = false
  PERFORM private.require_owner();

  IF p_import_job_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'import_job_id is required.', DETAIL = 'stockwise_code=IMPORT_JOB_NOT_FOUND';
  END IF;

  v_after := GREATEST(COALESCE(p_after_row_number, 0), 0);
  v_effective_limit := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
  v_filter := COALESCE(p_status_filter, ARRAY['invalid', 'failed', 'skipped']::text[]);

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.unnest(v_filter) AS s(val)
    WHERE s.val NOT IN ('pending', 'valid', 'invalid', 'processed', 'skipped', 'failed')
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid validation_status filter.', DETAIL = 'stockwise_code=INVALID_STATUS_FILTER';
  END IF;

  SELECT *
  INTO v_job
  FROM public.import_jobs AS ij
  WHERE ij.id = p_import_job_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Import job not found.', DETAIL = 'stockwise_code=IMPORT_JOB_NOT_FOUND';
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_total_matching
  FROM private.import_job_rows AS r
  WHERE r.import_job_id = v_job.id
    AND (pg_catalog.cardinality(v_filter) = 0 OR r.validation_status = ANY(v_filter));

  -- Keyset fetch (limit + 1 to detect has_more deterministically without OFFSET drift)
  WITH page_plus_one AS (
    SELECT
      r.id,
      r.row_number,
      r.group_key,
      r.validation_status,
      r.error_messages,
      r.raw_payload,
      r.target_product_id,
      r.created_product_id,
      r.created_transaction_id,
      r.processed_at
    FROM private.import_job_rows AS r
    WHERE r.import_job_id = v_job.id
      AND r.row_number > v_after
      AND (pg_catalog.cardinality(v_filter) = 0 OR r.validation_status = ANY(v_filter))
    ORDER BY r.row_number ASC
    LIMIT v_effective_limit + 1
  ),
  trimmed AS (
    SELECT *
    FROM page_plus_one
    ORDER BY row_number ASC
    LIMIT v_effective_limit
  )
  SELECT
    (SELECT pg_catalog.count(*)::integer FROM page_plus_one) > v_effective_limit,
    (SELECT pg_catalog.count(*)::integer FROM trimmed),
    (SELECT pg_catalog.max(t.row_number) FROM trimmed AS t),
    COALESCE(
      (
        SELECT pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', t.id,
            'row_number', t.row_number,
            'group_key', t.group_key,
            'validation_status', t.validation_status,
            'errors', t.error_messages,
            'raw_payload', t.raw_payload,
            'target_product_id', t.target_product_id,
            'created_product_id', t.created_product_id,
            'created_transaction_id', t.created_transaction_id,
            'processed_at', t.processed_at
          )
          ORDER BY t.row_number ASC
        )
        FROM trimmed AS t
      ),
      '[]'::jsonb
    )
  INTO v_has_more, v_fetched_count, v_last_row_num, v_rows;

  RETURN pg_catalog.jsonb_build_object(
    'job', pg_catalog.jsonb_build_object(
      'id', v_job.id,
      'import_type', v_job.import_type,
      'file_format', v_job.file_format,
      'original_filename', v_job.original_filename,
      'status', v_job.status,
      'duplicate_policy', v_job.duplicate_policy,
      'total_rows', v_job.total_rows,
      'valid_rows', v_job.valid_rows,
      'invalid_rows', v_job.invalid_rows,
      'processed_rows', v_job.processed_rows,
      'succeeded_rows', v_job.succeeded_rows,
      'skipped_rows', v_job.skipped_rows,
      'failed_rows', v_job.failed_rows,
      'error_summary', v_job.error_summary,
      'last_error_code', v_job.last_error_code,
      'created_at', v_job.created_at,
      'validated_at', v_job.validated_at,
      'completed_at', v_job.completed_at,
      'expires_at', v_job.expires_at
    ),
    'total_matching', v_total_matching,
    'returned_count', v_fetched_count,
    'has_more', v_has_more,
    'next_after_row_number', CASE WHEN v_has_more THEN v_last_row_num ELSE NULL END,
    'rows', v_rows
  );
END;
$$;

-- Strict least-privilege grants for all new public import RPCs:
-- authenticated ONLY (NO PUBLIC, NO anon, NO service_role; Owner Correction B.1)
REVOKE ALL ON FUNCTION public.rpc_create_import_job(TEXT, TEXT, TEXT, BIGINT, TEXT, UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_create_import_job(TEXT, TEXT, TEXT, BIGINT, TEXT, UUID) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_mark_import_source_verified(UUID, BIGINT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_mark_import_source_verified(UUID, BIGINT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_fail_import_source_verification(UUID, TEXT, JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_fail_import_source_verification(UUID, TEXT, JSONB) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_stage_import_rows(UUID, JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_stage_import_rows(UUID, JSONB) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_finalize_import_validation(UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_finalize_import_validation(UUID) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_start_import_processing(UUID, INTEGER) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_start_import_processing(UUID, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_heartbeat_import_lease(UUID, UUID, INTEGER) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_heartbeat_import_lease(UUID, UUID, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_commit_import_chunk(UUID, UUID, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_commit_import_chunk(UUID, UUID, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_cancel_or_finalize_import_job(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_cancel_or_finalize_import_job(UUID, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_expire_stale_import_jobs(INTEGER) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_expire_stale_import_jobs(INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_mark_import_storage_cleaned(UUID[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_mark_import_storage_cleaned(UUID[]) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_get_import_job_errors(UUID, INTEGER, INTEGER, TEXT[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_get_import_job_errors(UUID, INTEGER, INTEGER, TEXT[]) TO authenticated;

-- -----------------------------------------------------------------------------
-- 6. Narrowly Scoped Storage RLS for stockwise-temp (Imports + TUS + Backup Compat)
--    - imports/*: requires Owner + NOT maintenance + import_export enabled +
--                 matching reserved job in status='uploaded', source_verified_at IS NULL,
--                 and expires_at > now(). Allows BOTH standard upload (INSERT) and
--                 TUS resumable POST/PATCH (INSERT + UPDATE) strictly prior to verification.
--                 After rpc_mark_import_source_verified sets source_verified_at,
--                 further uploads/overwrites are denied by RLS.
--    - backups/*, restores/*, and other non-imports/* paths: unchanged Owner-only
--      access (remains writable during maintenance for Backup/Restore).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.can_write_import_storage(p_object_name TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    private.is_owner()
    AND NOT private.is_maintenance_active()
    AND private.is_feature_enabled('import_export')
    AND EXISTS (
      SELECT 1
      FROM public.import_jobs AS ij
      WHERE ij.storage_path = p_object_name
        AND ij.status = 'uploaded'
        AND ij.source_verified_at IS NULL
        AND ij.expires_at > pg_catalog.now()
    );
$$;

REVOKE ALL ON FUNCTION private.can_write_import_storage(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.can_write_import_storage(TEXT) TO authenticated;

DROP POLICY IF EXISTS stockwise_temp_owner_insert ON storage.objects;
CREATE POLICY stockwise_temp_owner_insert
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'stockwise-temp'
    AND (
      (
        (storage.foldername(name))[1] = 'imports'
        AND private.can_write_import_storage(name)
      )
      OR (
        COALESCE((storage.foldername(name))[1], '') <> 'imports'
        AND private.is_owner()
      )
    )
  );

DROP POLICY IF EXISTS stockwise_temp_owner_update ON storage.objects;
CREATE POLICY stockwise_temp_owner_update
  ON storage.objects FOR UPDATE TO authenticated
  USING (
    bucket_id = 'stockwise-temp'
    AND (
      (
        (storage.foldername(name))[1] = 'imports'
        AND private.can_write_import_storage(name)
      )
      OR (
        COALESCE((storage.foldername(name))[1], '') <> 'imports'
        AND private.is_owner()
      )
    )
  )
  WITH CHECK (
    bucket_id = 'stockwise-temp'
    AND (
      (
        (storage.foldername(name))[1] = 'imports'
        AND private.can_write_import_storage(name)
      )
      OR (
        COALESCE((storage.foldername(name))[1], '') <> 'imports'
        AND private.is_owner()
      )
    )
  );
