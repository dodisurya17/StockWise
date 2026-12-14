-- =============================================================================
-- Migration 20261214000120: Opening Stock Import Validation & Atomic Commit Workers
-- StockWise Milestone 4 — Phase 4D
--
-- Forward-only migration (does NOT modify any M1-M3 or M4 Phase 0-4C migration).
--
-- Delivers:
--   1. Deterministic Level-2 feature-flag lock helper locking (`expiry_tracking`,
--      `import_export`) in lexicographical ORDER BY feature_key ASC FOR SHARE.
--   2. Strict positive NUMERIC(18,4) and strict ISO YYYY-MM-DD calendar date
--      parsers plus machine-readable inventory engine error mapper (zero free-text
--      SQL MESSAGE parsing).
--   3. `private.validate_opening_stock_import_job`: resolves existing active
--      products by case-insensitive SKU, validates unit & product conversion,
--      enforces `allows_decimal`, validates positive qty & non-negative cost,
--      enforces `tracks_expiry` & `expiry_tracking` rules, detects duplicate
--      `(sku, batch_number)` and conflicting expiry dates within the file,
--      enforces the 100-row hard maximum per product group, enforces group-level
--      atomicity during validation, and records `target_product_id` + deterministic
--      RFC 4122 UUIDv5 group idempotency key.
--   4. `private.commit_opening_stock_import_chunk`: commits complete product groups
--      atomically (never splitting a group across transactions or chunks) strictly
--      through `public.rpc_create_and_post_inventory_transaction('opening_stock', ...)`
--      under per-group savepoints, recording the identical `created_transaction_id`
--      on every source batch row belonging to the group.
--   5. Wires `import_type = 'opening_stock'` into `public.rpc_finalize_import_validation`
--      and `public.rpc_commit_import_chunk` while preserving Products Import (4C),
--      least-privilege `authenticated`-only grants, SECURITY DEFINER, empty
--      search_path, and global lock ordering:
--        Maintenance Gate -> Feature Flags -> Import Job -> Staging Rows -> Domain.
--   6. Enriches `public.rpc_get_import_job_errors` with optional resolved
--      `target_product_sku`, `target_product_name`, and `created_transaction_number`
--      while preserving all Phase 4B/4C fields and read-only exception rules.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Pure / internal helpers in private schema
-- -----------------------------------------------------------------------------

-- Deterministic Level-2 lock helper: locks feature_flags rows in ascending key order
-- ('expiry_tracking' then 'import_export') FOR SHARE after Level-1 maintenance gate.
-- Eliminates TOCTOU races and deadlock cycles against rpc_set_feature_enabled().
CREATE OR REPLACE FUNCTION private.assert_import_feature_flags_locked()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_rec            RECORD;
  v_import_enabled BOOLEAN := FALSE;
  v_expiry_enabled BOOLEAN := FALSE;
BEGIN
  FOR v_rec IN
    SELECT ff.feature_key, ff.enabled
    FROM public.feature_flags AS ff
    WHERE ff.feature_key IN ('expiry_tracking', 'import_export')
    ORDER BY ff.feature_key ASC
    FOR SHARE
  LOOP
    IF v_rec.feature_key = 'import_export' THEN
      v_import_enabled := COALESCE(v_rec.enabled, FALSE);
    ELSIF v_rec.feature_key = 'expiry_tracking' THEN
      v_expiry_enabled := COALESCE(v_rec.enabled, FALSE);
    END IF;
  END LOOP;

  IF NOT v_import_enabled THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'Feature import_export must be enabled to run import operations.',
        DETAIL  = 'stockwise_code=IMPORT_EXPORT_DISABLED';
  END IF;

  RETURN v_expiry_enabled;
END;
$$;

-- Parses a strict positive NUMERIC(18,4) string (no scientific notation, no commas,
-- max 14 integer digits + up to 4 fractional digits, strictly > 0).
CREATE OR REPLACE FUNCTION private.parse_import_positive_numeric(
  p_raw TEXT
)
RETURNS TABLE (
  ok  BOOLEAN,
  val NUMERIC(18,4)
)
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_trim TEXT;
  v_num  NUMERIC(18,4);
BEGIN
  v_trim := pg_catalog.btrim(COALESCE(p_raw, ''));
  IF v_trim = '' THEN
    RETURN QUERY SELECT FALSE, NULL::NUMERIC(18,4);
    RETURN;
  END IF;

  IF v_trim !~ '^[0-9]{1,14}(\.[0-9]{1,4})?$' THEN
    RETURN QUERY SELECT FALSE, NULL::NUMERIC(18,4);
    RETURN;
  END IF;

  BEGIN
    v_num := v_trim::NUMERIC(18,4);
  EXCEPTION WHEN OTHERS THEN
    RETURN QUERY SELECT FALSE, NULL::NUMERIC(18,4);
    RETURN;
  END;

  IF v_num <= 0 THEN
    RETURN QUERY SELECT FALSE, NULL::NUMERIC(18,4);
    RETURN;
  END IF;

  RETURN QUERY SELECT TRUE, v_num;
END;
$$;

-- Parses a strict ISO-8601 calendar date YYYY-MM-DD (rejects impossible dates like 2026-02-30).
CREATE OR REPLACE FUNCTION private.parse_import_strict_iso_date(
  p_raw TEXT
)
RETURNS TABLE (
  ok  BOOLEAN,
  val DATE
)
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_trim  TEXT;
  v_year  INTEGER;
  v_month INTEGER;
  v_day   INTEGER;
  v_date  DATE;
BEGIN
  v_trim := pg_catalog.btrim(COALESCE(p_raw, ''));
  IF v_trim = '' OR v_trim !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
    RETURN QUERY SELECT FALSE, NULL::DATE;
    RETURN;
  END IF;

  v_year  := pg_catalog.substr(v_trim, 1, 4)::integer;
  v_month := pg_catalog.substr(v_trim, 6, 2)::integer;
  v_day   := pg_catalog.substr(v_trim, 9, 2)::integer;

  IF v_year < 1900 OR v_year > 2200 THEN
    RETURN QUERY SELECT FALSE, NULL::DATE;
    RETURN;
  END IF;

  BEGIN
    v_date := pg_catalog.make_date(v_year, v_month, v_day);
  EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN
    RETURN QUERY SELECT FALSE, NULL::DATE;
    RETURN;
  END;

  RETURN QUERY SELECT TRUE, v_date;
END;
$$;

-- Deterministic mapping from machine-readable inventory engine stockwise_code
-- to structured import error objects. Never parses human-readable SQL messages.
CREATE OR REPLACE FUNCTION private.map_opening_stock_engine_error(
  p_stockwise_code TEXT,
  p_sku            TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_code   TEXT := COALESCE(NULLIF(pg_catalog.btrim(p_stockwise_code), ''), 'OPENING_STOCK_COMMIT_FAILED');
  v_params JSONB := CASE WHEN p_sku IS NOT NULL THEN pg_catalog.jsonb_build_object('sku', p_sku) ELSE '{}'::jsonb END;
BEGIN
  CASE v_code
    WHEN 'OPENING_STOCK_ALREADY_EXISTS' THEN
      RETURN private.make_import_error(v_code, 'importExport.rowErrors.openingStockAlreadyExists', 'sku', v_params, 'engine');
    WHEN 'PRODUCT_NOT_FOUND' THEN
      RETURN private.make_import_error(v_code, 'importExport.rowErrors.productNotFound', 'sku', v_params, 'engine');
    WHEN 'PRODUCT_ARCHIVED' THEN
      RETURN private.make_import_error(v_code, 'importExport.rowErrors.productArchived', 'sku', v_params, 'engine');
    WHEN 'EXPIRY_TRACKING_DISABLED' THEN
      RETURN private.make_import_error(v_code, 'importExport.rowErrors.expiryTrackingDisabled', 'batch_number', v_params, 'engine');
    WHEN 'INTEGER_UNIT_REQUIRED' THEN
      RETURN private.make_import_error(v_code, 'importExport.rowErrors.integerUnitRequired', 'quantity', v_params, 'engine');
    WHEN 'UNIT_NOT_FOUND' THEN
      RETURN private.make_import_error(v_code, 'importExport.rowErrors.unitNotFound', 'unit', v_params, 'engine');
    WHEN 'UNIT_CONVERSION_NOT_FOUND' THEN
      RETURN private.make_import_error(v_code, 'importExport.rowErrors.unitConversionNotFound', 'unit', v_params, 'engine');
    WHEN 'INVALID_QUANTITY' THEN
      RETURN private.make_import_error(v_code, 'importExport.rowErrors.invalidQuantity', 'quantity', v_params, 'engine');
    WHEN 'INVALID_UNIT_COST' THEN
      RETURN private.make_import_error(v_code, 'importExport.rowErrors.invalidUnitCost', 'unit_cost', v_params, 'engine');
    WHEN 'BATCH_NUMBER_REQUIRED' THEN
      RETURN private.make_import_error(v_code, 'importExport.rowErrors.batchNumberRequired', 'batch_number', v_params, 'engine');
    WHEN 'EXPIRY_DATE_REQUIRED' THEN
      RETURN private.make_import_error(v_code, 'importExport.rowErrors.expiryDateRequired', 'expiry_date', v_params, 'engine');
    WHEN 'BATCH_EXPIRY_MISMATCH' THEN
      RETURN private.make_import_error(v_code, 'importExport.rowErrors.batchExpiryMismatch', 'expiry_date', v_params, 'engine');
    WHEN 'BATCH_NOT_ALLOWED_FOR_NON_EXPIRY' THEN
      RETURN private.make_import_error(v_code, 'importExport.rowErrors.batchNotAllowedForNonExpiry', 'batch_number', v_params, 'engine');
    WHEN 'IDEMPOTENCY_CONFLICT' THEN
      RETURN private.make_import_error(v_code, 'errors.idempotencyConflict', NULL, v_params, 'engine');
    ELSE
      RETURN private.make_import_error('OPENING_STOCK_COMMIT_FAILED', 'importExport.rowErrors.openingStockCommitFailed', NULL, v_params, 'engine');
  END CASE;
END;
$$;

-- -----------------------------------------------------------------------------
-- 2. Opening Stock Validation Worker (called inside rpc_finalize_import_validation)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.validate_opening_stock_import_job(
  p_actor_id       UUID,
  p_job            public.import_jobs,
  p_expiry_enabled BOOLEAN
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_location_id         UUID;
  v_row                 RECORD;
  v_raw                 JSONB;
  v_sku_raw             TEXT;
  v_sku                 TEXT;
  v_qty_raw             TEXT;
  v_unit_raw            TEXT;
  v_unit_code_raw       TEXT;
  v_unit_name_raw       TEXT;
  v_cost_raw            TEXT;
  v_batch_raw           TEXT;
  v_expiry_raw          TEXT;
  v_mfg_raw             TEXT;
  v_notes_raw           TEXT;
  v_product             RECORD;
  v_product_found       BOOLEAN;
  v_has_existing_os     BOOLEAN;
  v_unit_id             UUID;
  v_unit_code           TEXT;
  v_unit_name           TEXT;
  v_unit_err            TEXT;
  v_unit_allows_decimal BOOLEAN;
  v_conv_factor         NUMERIC(18,6);
  v_qty_ok              BOOLEAN;
  v_qty_val             NUMERIC(18,4);
  v_cost_val            NUMERIC(18,4);
  v_date_ok             BOOLEAN;
  v_date_val            DATE;
  v_batch_num           TEXT;
  v_expiry_date         DATE;
  v_mfg_date            DATE;
  v_notes               TEXT;
  v_existing_batch_exp  DATE;
  v_errors              JSONB;
  v_has_hard_error      BOOLEAN;
  v_total_rows          INTEGER := 0;
  v_valid_rows          INTEGER := 0;
  v_creatable_rows      INTEGER := 0;
  v_dup_skip_rows       INTEGER := 0;
  v_invalid_rows        INTEGER := 0;
  v_total_groups        INTEGER := 0;
  v_valid_groups        INTEGER := 0;
  v_dup_skip_groups     INTEGER := 0;
  v_invalid_groups      INTEGER := 0;
  v_grp                 RECORD;
  v_batch_grp           RECORD;
  v_dup_row             RECORD;
  v_invalid_row_nums    INTEGER[];
  v_group_idem_key      UUID;
  v_summary             JSONB;
  v_updated_job         public.import_jobs%ROWTYPE;
BEGIN
  -- Lock all staged rows for this job in deterministic row_number order (Level 4)
  PERFORM 1
  FROM private.import_job_rows AS r
  WHERE r.import_job_id = p_job.id
  ORDER BY r.row_number ASC
  FOR UPDATE;

  SELECT pg_catalog.count(*)::integer
  INTO v_total_rows
  FROM private.import_job_rows AS r
  WHERE r.import_job_id = p_job.id;

  IF v_total_rows = 0 THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'Import job has no staged rows to validate.',
        DETAIL  = 'stockwise_code=EMPTY_IMPORT_JOB';
  END IF;

  -- Resolve authoritative single active location
  v_location_id := private.resolve_active_location(NULL);

  -- Transaction-scoped working table for deterministic multi-pass group validation
  CREATE TEMP TABLE IF NOT EXISTS _sw_4d_rows (
    row_id               UUID PRIMARY KEY,
    row_number           INTEGER NOT NULL,
    raw_sku              TEXT,
    target_product_id    UUID,
    product_sku          TEXT,
    product_name         TEXT,
    tracks_expiry        BOOLEAN,
    entered_quantity     NUMERIC(18,4),
    entered_unit_id      UUID,
    entered_unit_code    TEXT,
    unit_cost            NUMERIC(18,4),
    batch_number         TEXT,
    expiry_date          DATE,
    manufactured_date    DATE,
    notes                TEXT,
    has_hard_error       BOOLEAN NOT NULL DEFAULT FALSE,
    has_existing_os      BOOLEAN NOT NULL DEFAULT FALSE,
    errors               JSONB NOT NULL DEFAULT '[]'::jsonb
  ) ON COMMIT DROP;

  TRUNCATE TABLE _sw_4d_rows;

  -- ---------------------------------------------------------------------------
  -- Pass 1: Per-row authoritative validation (strictly deterministic row order)
  -- ---------------------------------------------------------------------------
  FOR v_row IN
    SELECT r.id, r.row_number, r.raw_payload
    FROM private.import_job_rows AS r
    WHERE r.import_job_id = p_job.id
    ORDER BY r.row_number ASC
  LOOP
    v_raw             := COALESCE(v_row.raw_payload, '{}'::jsonb);
    v_errors          := '[]'::jsonb;
    v_has_hard_error  := FALSE;
    v_product_found   := FALSE;
    v_has_existing_os := FALSE;
    v_unit_id         := NULL;
    v_unit_code       := NULL;
    v_unit_name       := NULL;
    v_unit_err        := NULL;
    v_unit_allows_decimal := FALSE;
    v_conv_factor     := NULL;
    v_qty_ok          := FALSE;
    v_qty_val         := NULL;
    v_cost_val        := NULL;
    v_date_ok         := FALSE;
    v_date_val        := NULL;
    v_batch_num       := NULL;
    v_expiry_date     := NULL;
    v_mfg_date        := NULL;
    v_notes           := NULL;

    v_sku_raw       := v_raw->>'sku';
    v_qty_raw       := v_raw->>'quantity';
    v_unit_raw      := v_raw->>'unit';
    v_unit_code_raw := v_raw->>'unit_code';
    v_unit_name_raw := v_raw->>'unit_name';
    v_cost_raw      := v_raw->>'unit_cost';
    v_batch_raw     := v_raw->>'batch_number';
    v_expiry_raw    := v_raw->>'expiry_date';
    v_mfg_raw       := v_raw->>'manufactured_date';
    v_notes_raw     := v_raw->>'notes';

    -- 1. Product resolution by case-insensitive trimmed SKU (NEVER creates products)
    IF private.is_disallowed_import_cell(v_sku_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_CELL_VALUE', 'importExport.rowErrors.invalidCellValue', 'sku', '{}'::jsonb, 'validation')
      );
      v_sku := '';
    ELSE
      v_sku := pg_catalog.btrim(COALESCE(v_sku_raw, ''));
      IF v_sku = '' THEN
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error('SKU_REQUIRED', 'importExport.rowErrors.skuRequired', 'sku', '{}'::jsonb, 'validation')
        );
      ELSE
        SELECT p.id, p.sku, p.name, p.base_unit_id, p.tracks_expiry, p.is_active
        INTO v_product
        FROM public.products AS p
        WHERE pg_catalog.lower(pg_catalog.btrim(p.sku)) = pg_catalog.lower(v_sku);

        IF NOT FOUND THEN
          v_has_hard_error := TRUE;
          v_errors := v_errors || pg_catalog.jsonb_build_array(
            private.make_import_error(
              'PRODUCT_NOT_FOUND',
              'importExport.rowErrors.productNotFound',
              'sku',
              pg_catalog.jsonb_build_object('sku', v_sku),
              'validation'
            )
          );
        ELSIF NOT v_product.is_active THEN
          v_has_hard_error := TRUE;
          v_errors := v_errors || pg_catalog.jsonb_build_array(
            private.make_import_error(
              'PRODUCT_ARCHIVED',
              'importExport.rowErrors.productArchived',
              'sku',
              pg_catalog.jsonb_build_object('sku', v_product.sku),
              'validation'
            )
          );
        ELSE
          v_product_found := TRUE;

          -- Check if an active (non-reversed) opening_stock transaction already exists
          SELECT EXISTS (
            SELECT 1
            FROM public.inventory_transaction_items AS iti
            JOIN public.inventory_transactions AS it ON it.id = iti.transaction_id
            WHERE it.transaction_type = 'opening_stock'
              AND iti.product_id = v_product.id
              AND iti.location_id = v_location_id
              AND NOT EXISTS (
                SELECT 1
                FROM public.inventory_transactions AS rev
                WHERE rev.reversal_of_transaction_id = it.id
              )
          )
          INTO v_has_existing_os;
        END IF;
      END IF;
    END IF;

    -- 2. Unit resolution (independent code vs name) + product unit conversion check
    IF private.is_disallowed_import_cell(v_unit_raw)
       OR private.is_disallowed_import_cell(v_unit_code_raw)
       OR private.is_disallowed_import_cell(v_unit_name_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_CELL_VALUE', 'importExport.rowErrors.invalidCellValue', 'unit', '{}'::jsonb, 'validation')
      );
    ELSE
      SELECT r.unit_id, r.unit_code, r.unit_name, r.error_code
      INTO v_unit_id, v_unit_code, v_unit_name, v_unit_err
      FROM private.resolve_product_import_unit(v_unit_raw, v_unit_code_raw, v_unit_name_raw) AS r;

      IF v_unit_err IS NOT NULL THEN
        v_unit_id := NULL;
        v_unit_code := NULL;
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error(
            v_unit_err,
            CASE v_unit_err
              WHEN 'UNIT_REQUIRED' THEN 'importExport.rowErrors.unitRequired'
              WHEN 'UNIT_INACTIVE' THEN 'importExport.rowErrors.unitInactive'
              WHEN 'AMBIGUOUS_UNIT_REFERENCE' THEN 'importExport.rowErrors.ambiguousUnitReference'
              ELSE 'importExport.rowErrors.unitNotFound'
            END,
            'unit',
            pg_catalog.jsonb_build_object(
              'value',
              COALESCE(NULLIF(pg_catalog.btrim(v_unit_raw), ''), NULLIF(pg_catalog.btrim(v_unit_code_raw), ''), pg_catalog.btrim(COALESCE(v_unit_name_raw, '')))
            ),
            'validation'
          )
        );
      ELSE
        SELECT u.allows_decimal
        INTO v_unit_allows_decimal
        FROM public.units AS u
        WHERE u.id = v_unit_id;

        IF v_product_found THEN
          IF v_unit_id = v_product.base_unit_id THEN
            v_conv_factor := 1.000000;
          ELSE
            SELECT puc.conversion_factor
            INTO v_conv_factor
            FROM public.product_unit_conversions AS puc
            WHERE puc.product_id = v_product.id
              AND puc.from_unit_id = v_unit_id;

            IF v_conv_factor IS NULL THEN
              v_has_hard_error := TRUE;
              v_errors := v_errors || pg_catalog.jsonb_build_array(
                private.make_import_error(
                  'UNIT_CONVERSION_NOT_FOUND',
                  'importExport.rowErrors.unitConversionNotFound',
                  'unit',
                  pg_catalog.jsonb_build_object('sku', v_product.sku, 'value', v_unit_code),
                  'validation'
                )
              );
            END IF;
          END IF;
        END IF;
      END IF;
    END IF;

    -- 3. Quantity (strictly positive NUMERIC(18,4) + unit allows_decimal enforcement)
    IF private.is_disallowed_import_cell(v_qty_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_CELL_VALUE', 'importExport.rowErrors.invalidCellValue', 'quantity', '{}'::jsonb, 'validation')
      );
    ELSE
      SELECT p.ok, p.val
      INTO v_qty_ok, v_qty_val
      FROM private.parse_import_positive_numeric(v_qty_raw) AS p;

      IF NOT COALESCE(v_qty_ok, FALSE) THEN
        v_qty_val := NULL;
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error(
            'INVALID_QUANTITY',
            'importExport.rowErrors.invalidQuantity',
            'quantity',
            pg_catalog.jsonb_build_object('value', pg_catalog.btrim(COALESCE(v_qty_raw, ''))),
            'validation'
          )
        );
      ELSE
        IF v_unit_id IS NOT NULL THEN
          IF NOT COALESCE(v_unit_allows_decimal, FALSE)
             AND v_qty_val <> pg_catalog.trunc(v_qty_val) THEN
            v_has_hard_error := TRUE;
            v_errors := v_errors || pg_catalog.jsonb_build_array(
              private.make_import_error(
                'INTEGER_UNIT_REQUIRED',
                'importExport.rowErrors.integerUnitRequired',
                'quantity',
                pg_catalog.jsonb_build_object('value', v_unit_code),
                'validation'
              )
            );
          END IF;

          IF v_conv_factor IS NOT NULL AND pg_catalog.round(v_qty_val * v_conv_factor, 4) <= 0 THEN
            v_has_hard_error := TRUE;
            v_errors := v_errors || pg_catalog.jsonb_build_array(
              private.make_import_error(
                'INVALID_QUANTITY',
                'importExport.rowErrors.invalidQuantity',
                'quantity',
                pg_catalog.jsonb_build_object('value', pg_catalog.btrim(COALESCE(v_qty_raw, ''))),
                'validation'
              )
            );
          END IF;
        END IF;
      END IF;
    END IF;

    -- 4. Unit cost (required, non-negative NUMERIC(18,4))
    IF private.is_disallowed_import_cell(v_cost_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_CELL_VALUE', 'importExport.rowErrors.invalidCellValue', 'unit_cost', '{}'::jsonb, 'validation')
      );
    ELSE
      v_cost_val := private.parse_import_non_negative_numeric(v_cost_raw);

      IF v_cost_val IS NULL THEN
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error(
            'INVALID_UNIT_COST',
            'importExport.rowErrors.invalidUnitCost',
            'unit_cost',
            pg_catalog.jsonb_build_object('value', pg_catalog.btrim(COALESCE(v_cost_raw, ''))),
            'validation'
          )
        );
      END IF;
    END IF;

    -- 5. Optional item notes (max 1000 chars matching inventory_transaction_items.notes)
    IF private.is_disallowed_import_cell(v_notes_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_CELL_VALUE', 'importExport.rowErrors.invalidCellValue', 'notes', '{}'::jsonb, 'validation')
      );
    ELSE
      v_notes := NULLIF(pg_catalog.btrim(COALESCE(v_notes_raw, '')), '');
      IF v_notes IS NOT NULL AND pg_catalog.char_length(v_notes) > 1000 THEN
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error(
            'NOTES_TOO_LONG',
            'importExport.rowErrors.notesTooLong',
            'notes',
            pg_catalog.jsonb_build_object('max', 1000),
            'validation'
          )
        );
      END IF;
    END IF;

    -- 6. Batch & expiry metadata (strictly obeys product.tracks_expiry & expiry_tracking)
    IF private.is_disallowed_import_cell(v_batch_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_CELL_VALUE', 'importExport.rowErrors.invalidCellValue', 'batch_number', '{}'::jsonb, 'validation')
      );
    END IF;
    IF private.is_disallowed_import_cell(v_expiry_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_CELL_VALUE', 'importExport.rowErrors.invalidCellValue', 'expiry_date', '{}'::jsonb, 'validation')
      );
    END IF;
    IF private.is_disallowed_import_cell(v_mfg_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_CELL_VALUE', 'importExport.rowErrors.invalidCellValue', 'manufactured_date', '{}'::jsonb, 'validation')
      );
    END IF;

    IF v_product_found AND NOT private.is_disallowed_import_cell(v_batch_raw)
       AND NOT private.is_disallowed_import_cell(v_expiry_raw)
       AND NOT private.is_disallowed_import_cell(v_mfg_raw) THEN
      v_batch_num := NULLIF(pg_catalog.btrim(COALESCE(v_batch_raw, '')), '');

      IF v_product.tracks_expiry THEN
        IF NOT COALESCE(p_expiry_enabled, FALSE) THEN
          v_has_hard_error := TRUE;
          v_errors := v_errors || pg_catalog.jsonb_build_array(
            private.make_import_error(
              'EXPIRY_TRACKING_DISABLED',
              'importExport.rowErrors.expiryTrackingDisabled',
              'batch_number',
              pg_catalog.jsonb_build_object('sku', v_product.sku),
              'validation'
            )
          );
        END IF;

        IF v_batch_num IS NULL THEN
          v_has_hard_error := TRUE;
          v_errors := v_errors || pg_catalog.jsonb_build_array(
            private.make_import_error(
              'BATCH_NUMBER_REQUIRED',
              'importExport.rowErrors.batchNumberRequired',
              'batch_number',
              pg_catalog.jsonb_build_object('sku', v_product.sku),
              'validation'
            )
          );
        ELSIF pg_catalog.char_length(v_batch_num) > 100 THEN
          v_has_hard_error := TRUE;
          v_errors := v_errors || pg_catalog.jsonb_build_array(
            private.make_import_error(
              'BATCH_NUMBER_TOO_LONG',
              'importExport.rowErrors.batchNumberTooLong',
              'batch_number',
              pg_catalog.jsonb_build_object('max', 100),
              'validation'
            )
          );
        END IF;

        IF pg_catalog.btrim(COALESCE(v_expiry_raw, '')) = '' THEN
          v_has_hard_error := TRUE;
          v_errors := v_errors || pg_catalog.jsonb_build_array(
            private.make_import_error(
              'EXPIRY_DATE_REQUIRED',
              'importExport.rowErrors.expiryDateRequired',
              'expiry_date',
              pg_catalog.jsonb_build_object('sku', v_product.sku),
              'validation'
            )
          );
        ELSE
          SELECT d.ok, d.val INTO v_date_ok, v_date_val FROM private.parse_import_strict_iso_date(v_expiry_raw) AS d;
          IF NOT COALESCE(v_date_ok, FALSE) THEN
            v_has_hard_error := TRUE;
            v_errors := v_errors || pg_catalog.jsonb_build_array(
              private.make_import_error(
                'INVALID_EXPIRY_DATE',
                'importExport.rowErrors.invalidExpiryDate',
                'expiry_date',
                pg_catalog.jsonb_build_object('value', pg_catalog.btrim(v_expiry_raw)),
                'validation'
              )
            );
          ELSE
            v_expiry_date := v_date_val;
          END IF;
        END IF;

        IF pg_catalog.btrim(COALESCE(v_mfg_raw, '')) <> '' THEN
          SELECT d.ok, d.val INTO v_date_ok, v_date_val FROM private.parse_import_strict_iso_date(v_mfg_raw) AS d;
          IF NOT COALESCE(v_date_ok, FALSE) THEN
            v_has_hard_error := TRUE;
            v_errors := v_errors || pg_catalog.jsonb_build_array(
              private.make_import_error(
                'INVALID_MANUFACTURED_DATE',
                'importExport.rowErrors.invalidManufacturedDate',
                'manufactured_date',
                pg_catalog.jsonb_build_object('value', pg_catalog.btrim(v_mfg_raw)),
                'validation'
              )
            );
          ELSE
            v_mfg_date := v_date_val;
          END IF;
        END IF;

        IF v_expiry_date IS NOT NULL AND v_mfg_date IS NOT NULL AND v_expiry_date < v_mfg_date THEN
          v_has_hard_error := TRUE;
          v_errors := v_errors || pg_catalog.jsonb_build_array(
            private.make_import_error(
              'EXPIRY_BEFORE_MANUFACTURED_DATE',
              'importExport.rowErrors.expiryBeforeManufacturedDate',
              'expiry_date',
              pg_catalog.jsonb_build_object('value', v_expiry_date::text),
              'validation'
            )
          );
        END IF;

        -- Check existing DB batch metadata for conflicting expiry_date
        IF v_batch_num IS NOT NULL AND v_expiry_date IS NOT NULL THEN
          SELECT sb.expiry_date
          INTO v_existing_batch_exp
          FROM public.stock_batches AS sb
          WHERE sb.product_id = v_product.id
            AND sb.batch_number = v_batch_num;

          IF FOUND AND v_existing_batch_exp IS DISTINCT FROM v_expiry_date THEN
            v_has_hard_error := TRUE;
            v_errors := v_errors || pg_catalog.jsonb_build_array(
              private.make_import_error(
                'BATCH_EXPIRY_MISMATCH',
                'importExport.rowErrors.batchExpiryMismatch',
                'expiry_date',
                pg_catalog.jsonb_build_object(
                  'sku', v_product.sku,
                  'batchNumber', v_batch_num,
                  'value', v_existing_batch_exp::text
                ),
                'validation'
              )
            );
          END IF;
        END IF;
      ELSE
        -- Non-expiry product: reject any supplied batch_number, expiry_date, or manufactured_date
        IF v_batch_num IS NOT NULL
           OR pg_catalog.btrim(COALESCE(v_expiry_raw, '')) <> ''
           OR pg_catalog.btrim(COALESCE(v_mfg_raw, '')) <> '' THEN
          v_has_hard_error := TRUE;
          v_errors := v_errors || pg_catalog.jsonb_build_array(
            private.make_import_error(
              'BATCH_NOT_ALLOWED_FOR_NON_EXPIRY',
              'importExport.rowErrors.batchNotAllowedForNonExpiry',
              'batch_number',
              pg_catalog.jsonb_build_object('sku', v_product.sku),
              'validation'
            )
          );
        END IF;
      END IF;
    END IF;

    INSERT INTO _sw_4d_rows (
      row_id,
      row_number,
      raw_sku,
      target_product_id,
      product_sku,
      product_name,
      tracks_expiry,
      entered_quantity,
      entered_unit_id,
      entered_unit_code,
      unit_cost,
      batch_number,
      expiry_date,
      manufactured_date,
      notes,
      has_hard_error,
      has_existing_os,
      errors
    )
    VALUES (
      v_row.id,
      v_row.row_number,
      v_sku,
      CASE WHEN v_product_found THEN v_product.id ELSE NULL END,
      CASE WHEN v_product_found THEN v_product.sku ELSE NULL END,
      CASE WHEN v_product_found THEN v_product.name ELSE NULL END,
      CASE WHEN v_product_found THEN v_product.tracks_expiry ELSE NULL END,
      v_qty_val,
      v_unit_id,
      v_unit_code,
      v_cost_val,
      v_batch_num,
      v_expiry_date,
      v_mfg_date,
      v_notes,
      v_has_hard_error,
      v_has_existing_os,
      v_errors
    );
  END LOOP;

  -- ---------------------------------------------------------------------------
  -- Pass 2: Product-group invariants (100-row hard cap, duplicate batches,
  --         conflicting expiry dates, duplicate non-expiry SKU, group atomicity)
  -- ---------------------------------------------------------------------------
  FOR v_grp IN
    SELECT
      w.target_product_id,
      pg_catalog.min(w.product_sku) AS product_sku,
      bool_or(w.tracks_expiry) AS tracks_expiry,
      pg_catalog.count(*)::integer AS group_count
    FROM _sw_4d_rows AS w
    WHERE w.target_product_id IS NOT NULL
    GROUP BY w.target_product_id
    ORDER BY pg_catalog.min(w.row_number) ASC, w.target_product_id ASC
  LOOP
    -- 2a. Hard maximum: 100 source rows per product group (never split a group!)
    IF v_grp.group_count > 100 THEN
      UPDATE _sw_4d_rows
      SET
        has_hard_error = TRUE,
        errors = errors || pg_catalog.jsonb_build_array(
          private.make_import_error(
            'OPENING_STOCK_GROUP_TOO_LARGE',
            'importExport.rowErrors.openingStockGroupTooLarge',
            'sku',
            pg_catalog.jsonb_build_object(
              'sku', v_grp.product_sku,
              'value', v_grp.group_count::text,
              'max', 100
            ),
            'validation'
          )
        )
      WHERE target_product_id = v_grp.target_product_id;
    END IF;

    -- 2b. Non-expiry product cannot appear on multiple rows in the same Opening Stock file
    IF NOT COALESCE(v_grp.tracks_expiry, FALSE) AND v_grp.group_count > 1 THEN
      DECLARE
        v_first_non_exp_row INTEGER;
      BEGIN
        SELECT pg_catalog.min(w.row_number)
        INTO v_first_non_exp_row
        FROM _sw_4d_rows AS w
        WHERE w.target_product_id = v_grp.target_product_id;

        UPDATE _sw_4d_rows
        SET
          has_hard_error = TRUE,
          errors = errors || pg_catalog.jsonb_build_array(
            private.make_import_error(
              'DUPLICATE_OPENING_STOCK_PRODUCT_IN_FILE',
              'importExport.rowErrors.duplicateOpeningStockProductInFile',
              'sku',
              pg_catalog.jsonb_build_object('sku', v_grp.product_sku, 'firstRow', v_first_non_exp_row),
              'validation'
            )
          )
        WHERE target_product_id = v_grp.target_product_id
          AND row_number > v_first_non_exp_row;
      END;
    END IF;

    -- 2c. Expiry-tracked product: detect duplicate (product_id, batch_number) & conflicting expiry
    IF COALESCE(v_grp.tracks_expiry, FALSE) THEN
      FOR v_batch_grp IN
        SELECT
          w.batch_number,
          pg_catalog.min(w.row_number) AS first_row,
          pg_catalog.count(*)::integer AS dup_count
        FROM _sw_4d_rows AS w
        WHERE w.target_product_id = v_grp.target_product_id
          AND w.batch_number IS NOT NULL
        GROUP BY w.batch_number
        HAVING pg_catalog.count(*) > 1
        ORDER BY pg_catalog.min(w.row_number) ASC
      LOOP
        DECLARE
          v_first_expiry DATE;
        BEGIN
          SELECT w.expiry_date
          INTO v_first_expiry
          FROM _sw_4d_rows AS w
          WHERE w.target_product_id = v_grp.target_product_id
            AND w.row_number = v_batch_grp.first_row;

          FOR v_dup_row IN
            SELECT w.row_id, w.row_number, w.expiry_date
            FROM _sw_4d_rows AS w
            WHERE w.target_product_id = v_grp.target_product_id
              AND w.batch_number = v_batch_grp.batch_number
              AND w.row_number > v_batch_grp.first_row
            ORDER BY w.row_number ASC
          LOOP
            IF v_first_expiry IS NOT NULL
               AND v_dup_row.expiry_date IS NOT NULL
               AND v_dup_row.expiry_date <> v_first_expiry THEN
              UPDATE _sw_4d_rows
              SET
                has_hard_error = TRUE,
                errors = errors || pg_catalog.jsonb_build_array(
                  private.make_import_error(
                    'CONFLICTING_BATCH_EXPIRY_IN_FILE',
                    'importExport.rowErrors.conflictingBatchExpiryInFile',
                    'expiry_date',
                    pg_catalog.jsonb_build_object(
                      'sku', v_grp.product_sku,
                      'batchNumber', v_batch_grp.batch_number,
                      'firstRow', v_batch_grp.first_row,
                      'value', v_first_expiry::text
                    ),
                    'validation'
                  )
                )
              WHERE row_id = v_dup_row.row_id;
            END IF;

            UPDATE _sw_4d_rows
            SET
              has_hard_error = TRUE,
              errors = errors || pg_catalog.jsonb_build_array(
                private.make_import_error(
                  'DUPLICATE_BATCH_IN_FILE',
                  'importExport.rowErrors.duplicateBatchInFile',
                  'batch_number',
                  pg_catalog.jsonb_build_object(
                    'sku', v_grp.product_sku,
                    'batchNumber', v_batch_grp.batch_number,
                    'firstRow', v_batch_grp.first_row
                  ),
                  'validation'
                )
              )
            WHERE row_id = v_dup_row.row_id;
          END LOOP;
        END;
      END LOOP;
    END IF;

    -- 2d. Atomic group propagation: if ANY row in this product group has a hard error,
    --     ALL sibling rows in the same product group become invalid (zero partial group posting!)
    SELECT pg_catalog.array_agg(w.row_number ORDER BY w.row_number ASC)
    INTO v_invalid_row_nums
    FROM _sw_4d_rows AS w
    WHERE w.target_product_id = v_grp.target_product_id
      AND w.has_hard_error;

    IF v_invalid_row_nums IS NOT NULL AND pg_catalog.cardinality(v_invalid_row_nums) > 0 THEN
      UPDATE _sw_4d_rows
      SET
        has_hard_error = TRUE,
        errors = errors || pg_catalog.jsonb_build_array(
          private.make_import_error(
            'GROUP_HAS_INVALID_ROWS',
            'importExport.rowErrors.groupHasInvalidRows',
            'sku',
            pg_catalog.jsonb_build_object(
              'sku', v_grp.product_sku,
              'firstRow', v_invalid_row_nums[1]
            ),
            'validation'
          )
        )
      WHERE target_product_id = v_grp.target_product_id
        AND NOT has_hard_error;
    END IF;
  END LOOP;

  -- ---------------------------------------------------------------------------
  -- Pass 3: Persist validated rows & immutable group_key / normalized_payload
  -- ---------------------------------------------------------------------------
  FOR v_row IN
    SELECT *
    FROM _sw_4d_rows
    ORDER BY row_number ASC
  LOOP
    IF v_row.has_hard_error THEN
      v_invalid_rows := v_invalid_rows + 1;
      UPDATE private.import_job_rows
      SET
        group_key          = CASE WHEN v_row.target_product_id IS NOT NULL THEN v_row.target_product_id::text ELSE NULL END,
        target_product_id  = v_row.target_product_id,
        normalized_payload = NULL,
        validation_status  = 'invalid',
        error_messages     = v_row.errors
      WHERE id = v_row.row_id;
    ELSIF v_row.has_existing_os THEN
      IF p_job.duplicate_policy = 'skip' THEN
        v_valid_rows := v_valid_rows + 1;
        v_dup_skip_rows := v_dup_skip_rows + 1;
        v_group_idem_key := private.opening_stock_group_idempotency_key(p_job.id, v_row.target_product_id);

        UPDATE private.import_job_rows
        SET
          group_key         = v_row.target_product_id::text,
          target_product_id = v_row.target_product_id,
          normalized_payload = pg_catalog.jsonb_build_object(
            '_action', 'skip_duplicate',
            'product_id', v_row.target_product_id,
            'product_sku', v_row.product_sku,
            'product_name', v_row.product_name,
            'tracks_expiry', v_row.tracks_expiry,
            'group_idempotency_key', v_group_idem_key
          ),
          validation_status = 'valid',
          error_messages    = pg_catalog.jsonb_build_array(
            private.make_import_error(
              'OPENING_STOCK_ALREADY_EXISTS',
              'importExport.rowErrors.openingStockAlreadyExists',
              'sku',
              pg_catalog.jsonb_build_object('sku', v_row.product_sku),
              'validation'
            )
          )
        WHERE id = v_row.row_id;
      ELSE
        v_invalid_rows := v_invalid_rows + 1;
        UPDATE private.import_job_rows
        SET
          group_key          = v_row.target_product_id::text,
          target_product_id  = v_row.target_product_id,
          normalized_payload = NULL,
          validation_status  = 'invalid',
          error_messages     = pg_catalog.jsonb_build_array(
            private.make_import_error(
              'OPENING_STOCK_ALREADY_EXISTS',
              'importExport.rowErrors.openingStockAlreadyExists',
              'sku',
              pg_catalog.jsonb_build_object('sku', v_row.product_sku),
              'validation'
            )
          )
        WHERE id = v_row.row_id;
      END IF;
    ELSE
      v_valid_rows := v_valid_rows + 1;
      v_creatable_rows := v_creatable_rows + 1;
      v_group_idem_key := private.opening_stock_group_idempotency_key(p_job.id, v_row.target_product_id);

      UPDATE private.import_job_rows
      SET
        group_key         = v_row.target_product_id::text,
        target_product_id = v_row.target_product_id,
        normalized_payload = pg_catalog.jsonb_build_object(
          '_action', 'post_opening_stock',
          'product_id', v_row.target_product_id,
          'product_sku', v_row.product_sku,
          'product_name', v_row.product_name,
          'tracks_expiry', v_row.tracks_expiry,
          'group_idempotency_key', v_group_idem_key,
          'entered_quantity', v_row.entered_quantity::text,
          'entered_unit_id', v_row.entered_unit_id,
          'entered_unit_code', v_row.entered_unit_code,
          'unit_cost', v_row.unit_cost::text,
          'batch_number', v_row.batch_number,
          'expiry_date', CASE WHEN v_row.expiry_date IS NOT NULL THEN v_row.expiry_date::text ELSE NULL END,
          'manufactured_date', CASE WHEN v_row.manufactured_date IS NOT NULL THEN v_row.manufactured_date::text ELSE NULL END,
          'notes', v_row.notes
        ),
        validation_status = 'valid',
        error_messages    = '[]'::jsonb
      WHERE id = v_row.row_id;
    END IF;
  END LOOP;

  -- Compute group-level preview counts (1 transaction per valid product group)
  SELECT
    pg_catalog.count(DISTINCT r.target_product_id)::integer,
    pg_catalog.count(DISTINCT r.target_product_id) FILTER (
      WHERE r.validation_status = 'valid' AND COALESCE(r.normalized_payload->>'_action', '') = 'post_opening_stock'
    )::integer,
    pg_catalog.count(DISTINCT r.target_product_id) FILTER (
      WHERE r.validation_status = 'valid' AND COALESCE(r.normalized_payload->>'_action', '') = 'skip_duplicate'
    )::integer,
    pg_catalog.count(DISTINCT r.target_product_id) FILTER (
      WHERE r.validation_status = 'invalid'
    )::integer
  INTO v_total_groups, v_valid_groups, v_dup_skip_groups, v_invalid_groups
  FROM private.import_job_rows AS r
  WHERE r.import_job_id = p_job.id
    AND r.target_product_id IS NOT NULL;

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
    WHERE r.import_job_id = p_job.id
    GROUP BY elem->>'code'
    LIMIT 20
  ) AS s;

  UPDATE public.import_jobs
  SET
    status        = 'validated',
    total_rows    = v_total_rows,
    valid_rows    = v_valid_rows,
    invalid_rows  = v_invalid_rows,
    error_summary = v_summary,
    validated_at  = pg_catalog.now()
  WHERE id = p_job.id
  RETURNING * INTO v_updated_job;

  PERFORM private.write_audit_log(
    p_actor_id,
    'import_job_validated',
    'import_job',
    v_updated_job.id,
    pg_catalog.jsonb_build_object(
      'import_type', v_updated_job.import_type,
      'total_rows', v_total_rows,
      'valid_rows', v_valid_rows,
      'creatable_rows', v_creatable_rows,
      'duplicate_skip_rows', v_dup_skip_rows,
      'invalid_rows', v_invalid_rows,
      'total_groups', v_total_groups,
      'valid_groups', v_valid_groups,
      'duplicate_skip_groups', v_dup_skip_groups,
      'invalid_groups', v_invalid_groups
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'job_id', v_updated_job.id,
    'status', v_updated_job.status,
    'total_rows', v_total_rows,
    'valid_rows', v_valid_rows,
    'creatable_rows', v_creatable_rows,
    'duplicate_skip_rows', v_dup_skip_rows,
    'invalid_rows', v_invalid_rows,
    'total_groups', v_total_groups,
    'valid_groups', v_valid_groups,
    'duplicate_skip_groups', v_dup_skip_groups,
    'invalid_groups', v_invalid_groups,
    'error_summary', v_updated_job.error_summary,
    'validated_at', v_updated_job.validated_at,
    'idempotent_replay', false
  );
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. Opening Stock Atomic Commit Worker (called inside rpc_commit_import_chunk)
--    Posts strictly through public.rpc_create_and_post_inventory_transaction.
--    NEVER writes inventory_balances, stock_movements, or stock_batches directly.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.commit_opening_stock_import_chunk(
  p_actor_id   UUID,
  p_job        public.import_jobs,
  p_max_groups INTEGER,
  p_max_rows   INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_candidate          RECORD;
  v_selected_products  UUID[] := ARRAY[]::uuid[];
  v_selected_groups    INTEGER := 0;
  v_selected_rows      INTEGER := 0;
  v_product_id         UUID;
  v_group_action       TEXT;
  v_group_sku          TEXT;
  v_group_name         TEXT;
  v_group_row_count    INTEGER;
  v_items              JSONB;
  v_item_obj           JSONB;
  v_row                RECORD;
  v_group_idem_key     UUID;
  v_tx_result          JSONB;
  v_tx_id              UUID;
  v_tx_number          TEXT;
  v_is_replay          BOOLEAN;
  v_err_sqlstate       TEXT;
  v_err_detail         TEXT;
  v_sw_code            TEXT;
  v_structured_err     JSONB;
  v_chunk_processed    INTEGER := 0;
  v_chunk_succeeded    INTEGER := 0;
  v_chunk_skipped      INTEGER := 0;
  v_chunk_failed       INTEGER := 0;
  v_chunk_grp_proc     INTEGER := 0;
  v_chunk_grp_ok       INTEGER := 0;
  v_chunk_grp_skip     INTEGER := 0;
  v_chunk_grp_fail     INTEGER := 0;
  v_chunk_txs          JSONB := '[]'::jsonb;
  v_remaining_rows     INTEGER;
  v_remaining_groups   INTEGER;
  v_total_tx_created   INTEGER;
  v_new_processed      INTEGER;
  v_new_succeeded      INTEGER;
  v_new_skipped        INTEGER;
  v_new_failed         INTEGER;
  v_summary            JSONB;
  v_terminal_status    TEXT;
  v_updated_job        public.import_jobs%ROWTYPE;
BEGIN
  -- 1. Select complete product groups bounded by BOTH p_max_groups and p_max_rows
  --    (whichever is reached first). NEVER split a product group across chunks.
  FOR v_candidate IN
    SELECT
      r.target_product_id,
      pg_catalog.min(r.row_number) AS first_row,
      pg_catalog.count(*)::integer AS row_cnt
    FROM private.import_job_rows AS r
    WHERE r.import_job_id = p_job.id
      AND r.validation_status = 'valid'
      AND r.target_product_id IS NOT NULL
    GROUP BY r.target_product_id
    ORDER BY pg_catalog.min(r.row_number) ASC, r.target_product_id ASC
  LOOP
    IF v_selected_groups > 0
       AND (v_selected_groups >= p_max_groups OR v_selected_rows + v_candidate.row_cnt > p_max_rows) THEN
      EXIT;
    END IF;

    v_selected_products := pg_catalog.array_append(v_selected_products, v_candidate.target_product_id);
    v_selected_groups   := v_selected_groups + 1;
    v_selected_rows     := v_selected_rows + v_candidate.row_cnt;
  END LOOP;

  -- 2. Lock all staging rows for the selected product groups in deterministic order (Level 4)
  IF pg_catalog.cardinality(v_selected_products) > 0 THEN
    PERFORM 1
    FROM private.import_job_rows AS r
    WHERE r.import_job_id = p_job.id
      AND r.target_product_id = ANY(v_selected_products)
      AND r.validation_status = 'valid'
    ORDER BY r.row_number ASC
    FOR UPDATE;
  END IF;

  -- 3. Process each product group atomically through the authoritative M2 inventory engine
  FOREACH v_product_id IN ARRAY v_selected_products
  LOOP
    v_items           := '[]'::jsonb;
    v_group_action    := NULL;
    v_group_sku       := NULL;
    v_group_name      := NULL;
    v_group_row_count := 0;

    FOR v_row IN
      SELECT r.id, r.row_number, r.normalized_payload
      FROM private.import_job_rows AS r
      WHERE r.import_job_id = p_job.id
        AND r.target_product_id = v_product_id
        AND r.validation_status = 'valid'
      ORDER BY r.row_number ASC
    LOOP
      v_group_row_count := v_group_row_count + 1;
      v_group_action    := COALESCE(v_group_action, v_row.normalized_payload->>'_action', 'post_opening_stock');
      v_group_sku       := COALESCE(v_group_sku, v_row.normalized_payload->>'product_sku');
      v_group_name      := COALESCE(v_group_name, v_row.normalized_payload->>'product_name');

      IF v_group_action = 'post_opening_stock' THEN
        v_item_obj := pg_catalog.jsonb_build_object(
          'product_id', v_product_id::text,
          'entered_quantity', v_row.normalized_payload->>'entered_quantity',
          'entered_unit_id', v_row.normalized_payload->>'entered_unit_id',
          'unit_cost', v_row.normalized_payload->>'unit_cost'
        );

        IF COALESCE((v_row.normalized_payload->>'tracks_expiry')::boolean, FALSE) THEN
          v_item_obj := v_item_obj || pg_catalog.jsonb_build_object(
            'batch_number', v_row.normalized_payload->>'batch_number',
            'expiry_date', v_row.normalized_payload->>'expiry_date'
          );
          IF NULLIF(v_row.normalized_payload->>'manufactured_date', '') IS NOT NULL THEN
            v_item_obj := v_item_obj || pg_catalog.jsonb_build_object(
              'manufactured_date', v_row.normalized_payload->>'manufactured_date'
            );
          END IF;
        END IF;

        IF NULLIF(v_row.normalized_payload->>'notes', '') IS NOT NULL THEN
          v_item_obj := v_item_obj || pg_catalog.jsonb_build_object(
            'notes', v_row.normalized_payload->>'notes'
          );
        END IF;

        v_items := v_items || pg_catalog.jsonb_build_array(v_item_obj);
      END IF;
    END LOOP;

    IF v_group_row_count = 0 THEN
      CONTINUE;
    END IF;

    v_chunk_grp_proc := v_chunk_grp_proc + 1;

    -- Case A: Duplicate-to-skip product group (zero inventory mutation)
    IF v_group_action = 'skip_duplicate' THEN
      UPDATE private.import_job_rows
      SET
        validation_status = 'skipped',
        processed_at      = pg_catalog.now()
      WHERE import_job_id = p_job.id
        AND target_product_id = v_product_id
        AND validation_status = 'valid';

      v_chunk_processed := v_chunk_processed + v_group_row_count;
      v_chunk_skipped   := v_chunk_skipped + v_group_row_count;
      v_chunk_grp_skip  := v_chunk_grp_skip + 1;
      CONTINUE;
    END IF;

    -- Case B: Authoritative atomic posting via M2 rpc_create_and_post_inventory_transaction
    v_group_idem_key := private.opening_stock_group_idempotency_key(p_job.id, v_product_id);

    BEGIN
      v_tx_result := public.rpc_create_and_post_inventory_transaction(
        p_transaction_type => 'opening_stock',
        p_idempotency_key  => v_group_idem_key,
        p_items            => v_items,
        p_location_id      => NULL,
        p_supplier_id      => NULL,
        p_reference_number => 'IMP-' || pg_catalog.left(p_job.id::text, 8),
        p_reason_code      => NULL,
        p_notes            => 'Opening stock import: ' || pg_catalog.left(p_job.original_filename, 200)
      );

      v_tx_id     := (v_tx_result->>'transaction_id')::uuid;
      v_tx_number := v_tx_result->>'transaction_number';
      v_is_replay := COALESCE((v_tx_result->>'idempotent_replay')::boolean, FALSE);

      -- Link the exact same created_transaction_id to ALL rows in this product group
      UPDATE private.import_job_rows
      SET
        validation_status      = 'processed',
        created_transaction_id = v_tx_id,
        processed_at           = pg_catalog.now()
      WHERE import_job_id = p_job.id
        AND target_product_id = v_product_id
        AND validation_status = 'valid';

      v_chunk_processed := v_chunk_processed + v_group_row_count;
      v_chunk_succeeded := v_chunk_succeeded + v_group_row_count;
      v_chunk_grp_ok    := v_chunk_grp_ok + 1;
      v_chunk_txs       := v_chunk_txs || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'product_id', v_product_id,
          'product_sku', v_group_sku,
          'product_name', v_group_name,
          'transaction_id', v_tx_id,
          'transaction_number', v_tx_number,
          'row_count', v_group_row_count,
          'idempotent_replay', v_is_replay
        )
      );
    EXCEPTION WHEN OTHERS THEN
      -- Per-group savepoint automatically rolls back ALL inventory/batch/movement mutations
      -- for THIS product group while preserving previously committed independent groups.
      GET STACKED DIAGNOSTICS
        v_err_sqlstate = RETURNED_SQLSTATE,
        v_err_detail   = PG_EXCEPTION_DETAIL;

      -- Re-raise transient/system gates so the Owner can safely retry later
      IF v_err_sqlstate IN ('55P03', '57014', '40P01') THEN
        RAISE;
      END IF;

      v_sw_code := COALESCE(
        private.extract_stockwise_error_code(v_err_detail),
        'OPENING_STOCK_COMMIT_FAILED'
      );
      v_structured_err := private.map_opening_stock_engine_error(v_sw_code, v_group_sku);

      IF v_sw_code = 'OPENING_STOCK_ALREADY_EXISTS' AND p_job.duplicate_policy = 'skip' THEN
        UPDATE private.import_job_rows
        SET
          validation_status = 'skipped',
          error_messages    = error_messages || pg_catalog.jsonb_build_array(v_structured_err),
          processed_at      = pg_catalog.now()
        WHERE import_job_id = p_job.id
          AND target_product_id = v_product_id
          AND validation_status = 'valid';

        v_chunk_processed := v_chunk_processed + v_group_row_count;
        v_chunk_skipped   := v_chunk_skipped + v_group_row_count;
        v_chunk_grp_skip  := v_chunk_grp_skip + 1;
      ELSE
        UPDATE private.import_job_rows
        SET
          validation_status = 'failed',
          error_messages    = error_messages || pg_catalog.jsonb_build_array(v_structured_err),
          processed_at      = pg_catalog.now()
        WHERE import_job_id = p_job.id
          AND target_product_id = v_product_id
          AND validation_status = 'valid';

        v_chunk_processed := v_chunk_processed + v_group_row_count;
        v_chunk_failed    := v_chunk_failed + v_group_row_count;
        v_chunk_grp_fail  := v_chunk_grp_fail + 1;
      END IF;
    END;
  END LOOP;

  -- 4. Recompute authoritative counters from staging rows
  SELECT
    pg_catalog.count(*) FILTER (WHERE r.validation_status = 'valid')::integer,
    pg_catalog.count(DISTINCT r.target_product_id) FILTER (WHERE r.validation_status = 'valid')::integer,
    pg_catalog.count(*) FILTER (WHERE r.validation_status = 'processed')::integer,
    pg_catalog.count(*) FILTER (WHERE r.validation_status = 'skipped')::integer,
    pg_catalog.count(*) FILTER (WHERE r.validation_status = 'failed')::integer,
    pg_catalog.count(DISTINCT r.created_transaction_id)::integer
  INTO
    v_remaining_rows,
    v_remaining_groups,
    v_new_succeeded,
    v_new_skipped,
    v_new_failed,
    v_total_tx_created
  FROM private.import_job_rows AS r
  WHERE r.import_job_id = p_job.id;

  v_new_processed := v_new_succeeded + v_new_skipped + v_new_failed;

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
    WHERE r.import_job_id = p_job.id
    GROUP BY elem->>'code'
    LIMIT 20
  ) AS s;

  IF v_remaining_rows = 0 THEN
    IF p_job.invalid_rows = 0 AND v_new_failed = 0 THEN
      v_terminal_status := 'completed';
    ELSIF v_new_succeeded = 0 AND v_new_skipped = 0 THEN
      v_terminal_status := 'failed';
    ELSE
      v_terminal_status := 'completed_with_errors';
    END IF;

    UPDATE public.import_jobs
    SET
      status                      = v_terminal_status,
      processed_rows              = v_new_processed,
      succeeded_rows              = v_new_succeeded,
      skipped_rows                = v_new_skipped,
      failed_rows                 = v_new_failed,
      error_summary               = v_summary,
      processing_lease_token      = NULL,
      processing_lease_expires_at = NULL,
      processing_heartbeat_at     = NULL,
      completed_at                = pg_catalog.now()
    WHERE id = p_job.id
    RETURNING * INTO v_updated_job;

    PERFORM private.write_audit_log(
      p_actor_id,
      CASE v_terminal_status
        WHEN 'completed' THEN 'import_job_completed'
        WHEN 'failed' THEN 'import_job_failed'
        ELSE 'import_job_completed_with_errors'
      END,
      'import_job',
      v_updated_job.id,
      pg_catalog.jsonb_build_object(
        'import_type', v_updated_job.import_type,
        'total_rows', v_updated_job.total_rows,
        'succeeded_rows', v_updated_job.succeeded_rows,
        'skipped_rows', v_updated_job.skipped_rows,
        'failed_rows', v_updated_job.failed_rows,
        'invalid_rows', v_updated_job.invalid_rows,
        'transactions_created', v_total_tx_created
      )
    );
  ELSE
    UPDATE public.import_jobs
    SET
      processed_rows          = v_new_processed,
      succeeded_rows          = v_new_succeeded,
      skipped_rows            = v_new_skipped,
      failed_rows             = v_new_failed,
      error_summary           = v_summary,
      processing_heartbeat_at = pg_catalog.now()
    WHERE id = p_job.id
    RETURNING * INTO v_updated_job;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'job_id', v_updated_job.id,
    'status', v_updated_job.status,
    'chunk_processed', v_chunk_processed,
    'chunk_succeeded', v_chunk_succeeded,
    'chunk_skipped', v_chunk_skipped,
    'chunk_failed', v_chunk_failed,
    'chunk_groups_processed', v_chunk_grp_proc,
    'chunk_groups_succeeded', v_chunk_grp_ok,
    'chunk_groups_skipped', v_chunk_grp_skip,
    'chunk_groups_failed', v_chunk_grp_fail,
    'chunk_transactions', v_chunk_txs,
    'transactions_created', v_total_tx_created,
    'remaining_valid_rows', v_remaining_rows,
    'remaining_valid_groups', v_remaining_groups,
    'total_rows', v_updated_job.total_rows,
    'valid_rows', v_updated_job.valid_rows,
    'invalid_rows', v_updated_job.invalid_rows,
    'processed_rows', v_updated_job.processed_rows,
    'succeeded_rows', v_updated_job.succeeded_rows,
    'skipped_rows', v_updated_job.skipped_rows,
    'failed_rows', v_updated_job.failed_rows,
    'error_summary', v_updated_job.error_summary,
    'done', (v_remaining_rows = 0)
  );
END;
$$;

REVOKE ALL ON FUNCTION private.assert_import_feature_flags_locked() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.parse_import_positive_numeric(TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.parse_import_strict_iso_date(TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.map_opening_stock_engine_error(TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.validate_opening_stock_import_job(UUID, public.import_jobs, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.commit_opening_stock_import_chunk(UUID, public.import_jobs, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 4. Wire Opening Stock workers into Phase 4B/4C public dispatchers
--    Preserves exact signatures, Products Import behavior, global lock ordering,
--    and strict authenticated-only grants.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_finalize_import_validation(
  p_import_job_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id        UUID;
  v_expiry_enabled  BOOLEAN;
  v_job             public.import_jobs%ROWTYPE;
  v_creatable       INTEGER;
  v_dup_skip        INTEGER;
  v_total_groups    INTEGER;
  v_valid_groups    INTEGER;
  v_dup_skip_groups INTEGER;
  v_invalid_groups  INTEGER;
BEGIN
  v_actor_id := private.require_owner();
  SET LOCAL lock_timeout = '3s';

  -- Level 1 (Maintenance Gate) -> Level 2 (Feature Flags in deterministic ASC order) -> Level 3 (Import Job)
  PERFORM private.assert_not_in_maintenance();
  v_expiry_enabled := private.assert_import_feature_flags_locked();

  SELECT *
  INTO v_job
  FROM public.import_jobs AS ij
  WHERE ij.id = p_import_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Import job not found.', DETAIL = 'stockwise_code=IMPORT_JOB_NOT_FOUND';
  END IF;

  -- Idempotent replay if already validated (staging rows are immutable after validated_at)
  IF v_job.validated_at IS NOT NULL THEN
    SELECT
      pg_catalog.count(*) FILTER (
        WHERE r.validation_status = 'valid'
          AND COALESCE(r.normalized_payload->>'_action', 'create') IN ('create', 'post_opening_stock')
      )::integer,
      pg_catalog.count(*) FILTER (
        WHERE r.validation_status = 'valid'
          AND COALESCE(r.normalized_payload->>'_action', 'create') = 'skip_duplicate'
      )::integer,
      pg_catalog.count(DISTINCT r.target_product_id) FILTER (WHERE r.target_product_id IS NOT NULL)::integer,
      pg_catalog.count(DISTINCT r.target_product_id) FILTER (
        WHERE r.target_product_id IS NOT NULL
          AND r.validation_status = 'valid'
          AND COALESCE(r.normalized_payload->>'_action', '') = 'post_opening_stock'
      )::integer,
      pg_catalog.count(DISTINCT r.target_product_id) FILTER (
        WHERE r.target_product_id IS NOT NULL
          AND r.validation_status = 'valid'
          AND COALESCE(r.normalized_payload->>'_action', '') = 'skip_duplicate'
      )::integer,
      pg_catalog.count(DISTINCT r.target_product_id) FILTER (
        WHERE r.target_product_id IS NOT NULL
          AND r.validation_status = 'invalid'
      )::integer
    INTO v_creatable, v_dup_skip, v_total_groups, v_valid_groups, v_dup_skip_groups, v_invalid_groups
    FROM private.import_job_rows AS r
    WHERE r.import_job_id = v_job.id;

    RETURN pg_catalog.jsonb_build_object(
      'job_id', v_job.id,
      'status', v_job.status,
      'total_rows', v_job.total_rows,
      'valid_rows', v_job.valid_rows,
      'creatable_rows', v_creatable,
      'duplicate_skip_rows', v_dup_skip,
      'invalid_rows', v_job.invalid_rows,
      'total_groups', v_total_groups,
      'valid_groups', v_valid_groups,
      'duplicate_skip_groups', v_dup_skip_groups,
      'invalid_groups', v_invalid_groups,
      'error_summary', v_job.error_summary,
      'validated_at', v_job.validated_at,
      'idempotent_replay', true
    );
  END IF;

  IF v_job.status <> 'staging' THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = pg_catalog.format('Import job in status %s cannot be finalized for validation.', v_job.status),
        DETAIL  = 'stockwise_code=IMPORT_INVALID_STATE';
  END IF;

  IF v_job.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'Import job has expired before validation.',
        DETAIL  = 'stockwise_code=IMPORT_JOB_EXPIRED';
  END IF;

  IF v_job.import_type = 'products' THEN
    RETURN private.validate_products_import_job(v_actor_id, v_job);
  ELSIF v_job.import_type = 'opening_stock' THEN
    RETURN private.validate_opening_stock_import_job(v_actor_id, v_job, v_expiry_enabled);
  END IF;

  RAISE EXCEPTION
    USING
      ERRCODE = '0A000',
      MESSAGE = pg_catalog.format(
        'Validation worker for import_type=%s is not supported.',
        v_job.import_type
      ),
      DETAIL  = 'stockwise_code=IMPORT_WORKER_NOT_READY';
END;
$$;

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
  v_actor_id UUID;
  v_job      public.import_jobs%ROWTYPE;
BEGIN
  v_actor_id := private.require_owner();
  SET LOCAL lock_timeout = '3s';

  -- Level 1 (Maintenance Gate) -> Level 2 (Feature Flags in deterministic ASC order) -> Level 3 (Import Job)
  PERFORM private.assert_not_in_maintenance();
  PERFORM private.assert_import_feature_flags_locked();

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

  IF v_job.import_type = 'products' THEN
    RETURN private.commit_products_import_chunk(v_actor_id, v_job, p_max_groups, p_max_rows);
  ELSIF v_job.import_type = 'opening_stock' THEN
    RETURN private.commit_opening_stock_import_chunk(v_actor_id, v_job, p_max_groups, p_max_rows);
  END IF;

  RAISE EXCEPTION
    USING
      ERRCODE = '0A000',
      MESSAGE = pg_catalog.format(
        'Commit worker for import_type=%s is not supported.',
        v_job.import_type
      ),
      DETAIL  = 'stockwise_code=IMPORT_WORKER_NOT_READY';
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. Enrich rpc_get_import_job_errors with resolved product & transaction labels
--    Preserves exact signature, keyset pagination, Owner-only access, and the
--    Phase 4B read-only exception during maintenance & disabled import_export.
-- -----------------------------------------------------------------------------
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
      p.sku AS target_product_sku,
      p.name AS target_product_name,
      r.created_product_id,
      r.created_transaction_id,
      it.transaction_number AS created_transaction_number,
      r.processed_at
    FROM private.import_job_rows AS r
    LEFT JOIN public.products AS p ON p.id = r.target_product_id
    LEFT JOIN public.inventory_transactions AS it ON it.id = r.created_transaction_id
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
            'target_product_sku', t.target_product_sku,
            'target_product_name', t.target_product_name,
            'created_product_id', t.created_product_id,
            'created_transaction_id', t.created_transaction_id,
            'created_transaction_number', t.created_transaction_number,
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

-- Re-affirm strict least-privilege grants (authenticated ONLY; NO PUBLIC, anon, service_role)
REVOKE ALL ON FUNCTION public.rpc_finalize_import_validation(UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_finalize_import_validation(UUID) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_commit_import_chunk(UUID, UUID, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_commit_import_chunk(UUID, UUID, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_get_import_job_errors(UUID, INTEGER, INTEGER, TEXT[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_get_import_job_errors(UUID, INTEGER, INTEGER, TEXT[]) TO authenticated;
