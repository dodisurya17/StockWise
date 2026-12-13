-- =============================================================================
-- Migration 000500: Import, Backup, Audit & Internal Tables (Tables 20-26)
-- Public tables:  import_jobs, backup_history, audit_logs
-- Private tables: private.import_job_rows, private.restore_sessions,
--                 private.restore_staging_records, private.system_operations
-- Helpers:        maintenance lock guards & internal audit writer
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 20. public.import_jobs — Import job metadata and lifecycle status
-- -----------------------------------------------------------------------------
CREATE TABLE public.import_jobs (
  id                UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  import_type       TEXT NOT NULL CHECK (import_type IN ('products', 'opening_stock', 'categories')),
  file_format       TEXT NOT NULL CHECK (file_format IN ('csv', 'xlsx')),
  original_filename TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(original_filename)) BETWEEN 1 AND 255),
  storage_path      TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(storage_path)) BETWEEN 1 AND 512),
  status            TEXT NOT NULL DEFAULT 'uploaded' CHECK (
    status IN (
      'uploaded',
      'staging',
      'validated',
      'processing',
      'completed',
      'completed_with_errors',
      'failed',
      'cancelled',
      'expired'
    )
  ),
  duplicate_policy  TEXT NOT NULL DEFAULT 'reject' CHECK (duplicate_policy IN ('reject', 'skip')),
  total_rows        INTEGER NOT NULL DEFAULT 0 CHECK (total_rows >= 0),
  valid_rows        INTEGER NOT NULL DEFAULT 0 CHECK (valid_rows >= 0),
  invalid_rows      INTEGER NOT NULL DEFAULT 0 CHECK (invalid_rows >= 0),
  processed_rows    INTEGER NOT NULL DEFAULT 0 CHECK (processed_rows >= 0),
  succeeded_rows    INTEGER NOT NULL DEFAULT 0 CHECK (succeeded_rows >= 0),
  failed_rows       INTEGER NOT NULL DEFAULT 0 CHECK (failed_rows >= 0),
  error_summary     JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (pg_catalog.jsonb_typeof(error_summary) = 'array'),
  idempotency_key   UUID NOT NULL UNIQUE,
  created_by        UUID NOT NULL REFERENCES public.profiles(user_id) ON DELETE RESTRICT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  completed_at      TIMESTAMPTZ,
  expires_at        TIMESTAMPTZ NOT NULL DEFAULT (pg_catalog.now() + INTERVAL '24 hours')
);

CREATE INDEX idx_import_jobs_status_created
  ON public.import_jobs (status, created_at DESC);

CREATE INDEX idx_import_jobs_expires_at
  ON public.import_jobs (expires_at);

CREATE INDEX idx_import_jobs_created_by
  ON public.import_jobs (created_by);

CREATE TRIGGER trg_import_jobs_touch_updated_at
  BEFORE UPDATE ON public.import_jobs
  FOR EACH ROW
  EXECUTE FUNCTION private.touch_updated_at();

-- -----------------------------------------------------------------------------
-- 21. private.import_job_rows — Internal per-row import staging (non-exposed)
-- -----------------------------------------------------------------------------
CREATE TABLE private.import_job_rows (
  id                 UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  import_job_id      UUID NOT NULL REFERENCES public.import_jobs(id) ON DELETE CASCADE,
  row_number         INTEGER NOT NULL CHECK (row_number >= 1),
  raw_payload        JSONB NOT NULL,
  normalized_payload JSONB,
  validation_status  TEXT NOT NULL DEFAULT 'pending' CHECK (
    validation_status IN ('pending', 'valid', 'invalid', 'processed', 'skipped', 'failed')
  ),
  error_messages     JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (pg_catalog.jsonb_typeof(error_messages) = 'array'),
  created_product_id UUID REFERENCES public.products(id) ON DELETE SET NULL,
  processed_at       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT uq_import_job_rows_job_row UNIQUE (import_job_id, row_number)
);

CREATE INDEX idx_import_job_rows_job_status
  ON private.import_job_rows (import_job_id, validation_status, row_number);

CREATE INDEX idx_import_job_rows_created_product_id
  ON private.import_job_rows (created_product_id)
  WHERE created_product_id IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 22. public.backup_history — Application backup/restore metadata only
-- -----------------------------------------------------------------------------
CREATE TABLE public.backup_history (
  id              UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  action_type     TEXT NOT NULL CHECK (action_type IN ('backup', 'restore')),
  filename        TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(filename)) BETWEEN 1 AND 255),
  backup_version  TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(backup_version)) BETWEEN 1 AND 32),
  schema_version  TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(schema_version)) BETWEEN 1 AND 64),
  file_format     TEXT NOT NULL DEFAULT 'zip' CHECK (file_format IN ('zip')),
  checksum_sha256 TEXT CHECK (checksum_sha256 IS NULL OR checksum_sha256 ~ '^[0-9a-f]{64}$'),
  record_counts   JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(record_counts) = 'object'),
  file_size_bytes BIGINT CHECK (file_size_bytes IS NULL OR file_size_bytes >= 0),
  storage_path    TEXT CHECK (storage_path IS NULL OR pg_catalog.char_length(storage_path) <= 512),
  status          TEXT NOT NULL DEFAULT 'in_progress' CHECK (
    status IN ('in_progress', 'completed', 'failed', 'expired')
  ),
  created_by      UUID NOT NULL REFERENCES public.profiles(user_id) ON DELETE RESTRICT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  completed_at    TIMESTAMPTZ,
  expires_at      TIMESTAMPTZ,
  error_message   TEXT CHECK (error_message IS NULL OR pg_catalog.char_length(error_message) <= 2000)
);

CREATE INDEX idx_backup_history_action_created
  ON public.backup_history (action_type, created_at DESC);

CREATE INDEX idx_backup_history_status
  ON public.backup_history (status);

CREATE INDEX idx_backup_history_expires_at
  ON public.backup_history (expires_at)
  WHERE expires_at IS NOT NULL;

CREATE INDEX idx_backup_history_created_by
  ON public.backup_history (created_by);

-- -----------------------------------------------------------------------------
-- 23. public.audit_logs — Append-only security & business audit trail
-- -----------------------------------------------------------------------------
CREATE TABLE public.audit_logs (
  id          UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  actor_id    UUID REFERENCES public.profiles(user_id) ON DELETE RESTRICT,
  action      TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(action)) BETWEEN 1 AND 120),
  entity_type TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(entity_type)) BETWEEN 1 AND 80),
  entity_id   UUID,
  details     JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(details) = 'object'),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

COMMENT ON TABLE public.audit_logs IS
  'Append-only audit trail. Must never store passwords, tokens, secret keys, or raw credentials.';

CREATE INDEX idx_audit_logs_created_at
  ON public.audit_logs (created_at DESC, id);

CREATE INDEX idx_audit_logs_entity
  ON public.audit_logs (entity_type, entity_id)
  WHERE entity_id IS NOT NULL;

CREATE INDEX idx_audit_logs_actor_id
  ON public.audit_logs (actor_id)
  WHERE actor_id IS NOT NULL;

CREATE INDEX idx_audit_logs_action
  ON public.audit_logs (action, created_at DESC);

CREATE TRIGGER trg_audit_logs_append_only
  BEFORE UPDATE OR DELETE ON public.audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_mutation();

-- -----------------------------------------------------------------------------
-- 24. private.restore_sessions — Internal restore session tracking (non-exposed)
-- -----------------------------------------------------------------------------
CREATE TABLE private.restore_sessions (
  id                      UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  source_owner_id         UUID,
  source_owner_metadata   JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(source_owner_metadata) = 'object'),
  backup_format_version   TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(backup_format_version)) BETWEEN 1 AND 32),
  schema_version          TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(schema_version)) BETWEEN 1 AND 64),
  app_version             TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(app_version)) BETWEEN 1 AND 32),
  archive_storage_path    TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(archive_storage_path)) BETWEEN 1 AND 512),
  archive_checksum_sha256 TEXT NOT NULL CHECK (archive_checksum_sha256 ~ '^[0-9a-f]{64}$'),
  status                  TEXT NOT NULL DEFAULT 'created' CHECK (
    status IN ('created', 'staging', 'validated', 'committing', 'completed', 'failed', 'cancelled', 'expired')
  ),
  validation_summary      JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(validation_summary) = 'object'),
  operation_token         UUID NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  created_by              UUID NOT NULL REFERENCES public.profiles(user_id) ON DELETE RESTRICT,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  completed_at            TIMESTAMPTZ,
  expires_at              TIMESTAMPTZ NOT NULL DEFAULT (pg_catalog.now() + INTERVAL '2 hours')
);

CREATE INDEX idx_restore_sessions_status
  ON private.restore_sessions (status, created_at DESC);

CREATE INDEX idx_restore_sessions_expires_at
  ON private.restore_sessions (expires_at);

CREATE INDEX idx_restore_sessions_created_by
  ON private.restore_sessions (created_by);

CREATE TRIGGER trg_restore_sessions_touch_updated_at
  BEFORE UPDATE ON private.restore_sessions
  FOR EACH ROW
  EXECUTE FUNCTION private.touch_updated_at();

-- -----------------------------------------------------------------------------
-- 25. private.restore_staging_records — Internal restore staging (non-exposed)
-- -----------------------------------------------------------------------------
CREATE TABLE private.restore_staging_records (
  id                 UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  restore_session_id UUID NOT NULL REFERENCES private.restore_sessions(id) ON DELETE CASCADE,
  source_table       TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(source_table)) BETWEEN 1 AND 80),
  source_record_key  TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(source_record_key)) BETWEEN 1 AND 255),
  payload            JSONB NOT NULL,
  validation_status  TEXT NOT NULL DEFAULT 'pending' CHECK (validation_status IN ('pending', 'valid', 'invalid')),
  error_messages     JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (pg_catalog.jsonb_typeof(error_messages) = 'array'),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT uq_restore_staging_session_table_key UNIQUE (restore_session_id, source_table, source_record_key)
);

CREATE INDEX idx_restore_staging_session_table_status
  ON private.restore_staging_records (restore_session_id, source_table, validation_status);

-- -----------------------------------------------------------------------------
-- 26. private.system_operations — Persistent maintenance/fencing guard singleton
-- -----------------------------------------------------------------------------
CREATE TABLE private.system_operations (
  id                SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  operation_id      UUID,
  operation_type    TEXT CHECK (operation_type IS NULL OR operation_type IN ('backup', 'restore', 'maintenance')),
  state             TEXT NOT NULL DEFAULT 'idle' CHECK (state IN ('idle', 'active', 'recovery_required')),
  owner_id          UUID REFERENCES public.profiles(user_id) ON DELETE RESTRICT,
  fencing_token     BIGINT NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  lease_expires_at  TIMESTAMPTZ,
  heartbeat_at      TIMESTAMPTZ,
  started_at        TIMESTAMPTZ,
  recovery_metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(recovery_metadata) = 'object'),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT chk_system_operations_state_consistency CHECK (
    (state = 'idle' AND operation_id IS NULL AND operation_type IS NULL)
    OR (
      state IN ('active', 'recovery_required')
      AND operation_id IS NOT NULL
      AND operation_type IS NOT NULL
      AND started_at IS NOT NULL
    )
  )
);

CREATE TRIGGER trg_system_operations_touch_updated_at
  BEFORE UPDATE ON private.system_operations
  FOR EACH ROW
  EXECUTE FUNCTION private.touch_updated_at();

-- Structural singleton invariant row
INSERT INTO private.system_operations (id, state, fencing_token)
VALUES (1, 'idle', 0)
ON CONFLICT (id) DO NOTHING;

-- -----------------------------------------------------------------------------
-- Maintenance Guard & Audit Helpers (Master Spec E9 & D3)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.is_maintenance_active()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM private.system_operations AS so
    WHERE so.id = 1
      AND so.state <> 'idle'
  );
$$;

CREATE OR REPLACE FUNCTION private.assert_not_in_maintenance()
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_state TEXT;
BEGIN
  -- Acquire shared transaction advisory lock so maintenance transitions
  -- using pg_advisory_xact_lock() drain in-flight writers cleanly (Master Spec E9).
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtext('stockwise:maintenance_gate')
  );

  SELECT so.state
  INTO v_state
  FROM private.system_operations AS so
  WHERE so.id = 1;

  IF v_state IS NOT NULL AND v_state <> 'idle' THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '55P03',
        MESSAGE = pg_catalog.format(
          'Business writes are blocked while system maintenance state is %s.',
          v_state
        );
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION private.trg_block_during_maintenance()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM private.assert_not_in_maintenance();

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.write_audit_log(
  p_actor_id    UUID,
  p_action      TEXT,
  p_entity_type TEXT,
  p_entity_id   UUID DEFAULT NULL,
  p_details     JSONB DEFAULT '{}'::jsonb
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_id UUID;
BEGIN
  INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES (p_actor_id, p_action, p_entity_type, p_entity_id, COALESCE(p_details, '{}'::jsonb))
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

-- Enforce maintenance lock on direct profile, master-data, and opname writes (Master Spec E9, H4, H5).
-- public.profiles is included because application backup manifests capture source Owner metadata
-- while reads (auth session / private.is_owner()) remain permitted during maintenance.
CREATE TRIGGER trg_profiles_maintenance_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION private.trg_block_during_maintenance();

CREATE TRIGGER trg_business_settings_maintenance_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.business_settings
  FOR EACH ROW EXECUTE FUNCTION private.trg_block_during_maintenance();

CREATE TRIGGER trg_categories_maintenance_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.categories
  FOR EACH ROW EXECUTE FUNCTION private.trg_block_during_maintenance();

CREATE TRIGGER trg_units_maintenance_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.units
  FOR EACH ROW EXECUTE FUNCTION private.trg_block_during_maintenance();

CREATE TRIGGER trg_products_maintenance_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.products
  FOR EACH ROW EXECUTE FUNCTION private.trg_block_during_maintenance();

CREATE TRIGGER trg_product_barcodes_maintenance_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.product_barcodes
  FOR EACH ROW EXECUTE FUNCTION private.trg_block_during_maintenance();

CREATE TRIGGER trg_product_unit_conversions_maintenance_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.product_unit_conversions
  FOR EACH ROW EXECUTE FUNCTION private.trg_block_during_maintenance();

CREATE TRIGGER trg_suppliers_maintenance_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.suppliers
  FOR EACH ROW EXECUTE FUNCTION private.trg_block_during_maintenance();

CREATE TRIGGER trg_locations_maintenance_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.locations
  FOR EACH ROW EXECUTE FUNCTION private.trg_block_during_maintenance();

CREATE TRIGGER trg_stock_counts_maintenance_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.stock_counts
  FOR EACH ROW EXECUTE FUNCTION private.trg_block_during_maintenance();

CREATE TRIGGER trg_stock_count_items_maintenance_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.stock_count_items
  FOR EACH ROW EXECUTE FUNCTION private.trg_block_during_maintenance();
