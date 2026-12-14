-- =============================================================================
-- Migration 20261214000110: Products Import Validation & Commit Workers (Phase 4C)
-- StockWise Milestone 4 — Phase 4C
--
-- Forward-only migration (does NOT modify any historical M1-M3 or M4 0-4B migration).
--
-- Delivers:
--   1. Strict server-side Products Import validation worker inside
--      `public.rpc_finalize_import_validation` (`import_type = 'products'`):
--        - Product name trimmed 1..180 chars (matches UI productFormSchema)
--        - SKU trimmed 1..64 chars, case-insensitive unique across DB & file
--        - Active category lookup (case-insensitive trimmed; never creates)
--        - Strict independent unit code/name resolution (never creates; rejects
--          ambiguous matches, inactive units, or conflicting code vs name)
--        - Authoritative PostgreSQL NUMERIC(18,4) parsing (zero JS float)
--        - Strict boolean parsing for tracks_expiry
--        - Phase 3 barcode canonical identity & legacy-alias guard via existing
--          `private.compute_barcode_canonical_key` & `private.barcode_legacy_aliases`
--          (blank symbology -> UNKNOWN; never inferred; primary + optional secondary)
--        - Deterministic duplicate handling (`reject` vs `skip`) in `row_number ASC`
--          order without overwriting existing products or mutating balances
--   2. Atomic bounded-chunk Products Import commit worker inside
--      `public.rpc_commit_import_chunk` (`import_type = 'products'`):
--        - Enforces global lock ordering (Maintenance -> Feature Flag FOR SHARE ->
--          Import Job FOR UPDATE + lease token -> Staging Rows FOR UPDATE -> Domain)
--        - Per-row savepoint isolation: a single product's commit conflict never
--          aborts unrelated valid rows and never leaves orphaned products without barcodes
--        - Populates `created_product_id` provenance on every created row
--        - Never updates existing products, never writes stock_movements/inventory_balances
--        - Transitions terminal job status cleanly (`completed` / `completed_with_errors` / `failed`)
--   3. `import_type = 'opening_stock'` continues to FAIL CLOSED (`0A000`,
--      `stockwise_code=IMPORT_WORKER_NOT_READY`) until Phase 4D.
--   4. Least-privilege grants preserved: authenticated ONLY (NO PUBLIC, anon, service_role).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Pure & internal private helpers for Products Import
-- -----------------------------------------------------------------------------

-- Rejects ASCII control characters, leading spreadsheet formulas (`=`), and
-- Excel formula error literals (#REF!, #NAME?, #VALUE!, #DIV/0!, #N/A, #NUM!, #NULL!).
CREATE OR REPLACE FUNCTION private.is_disallowed_import_cell(p_val TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_trimmed TEXT;
  v_upper   TEXT;
BEGIN
  IF p_val IS NULL THEN
    RETURN FALSE;
  END IF;

  IF p_val ~ '[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]' THEN
    RETURN TRUE;
  END IF;

  v_trimmed := pg_catalog.btrim(p_val);
  IF v_trimmed = '' THEN
    RETURN FALSE;
  END IF;

  IF pg_catalog.left(v_trimmed, 1) = '=' THEN
    RETURN TRUE;
  END IF;

  v_upper := pg_catalog.upper(v_trimmed);
  IF v_upper IN ('#REF!', '#NAME?', '#VALUE!', '#DIV/0!', '#N/A', '#NUM!', '#NULL!') THEN
    RETURN TRUE;
  END IF;

  RETURN FALSE;
END;
$$;

CREATE OR REPLACE FUNCTION private.parse_import_boolean(p_raw TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_norm TEXT;
BEGIN
  IF p_raw IS NULL THEN
    RETURN NULL;
  END IF;

  v_norm := pg_catalog.lower(pg_catalog.btrim(p_raw));
  IF v_norm IN ('true', '1', 'yes', 'ya') THEN
    RETURN TRUE;
  ELSIF v_norm IN ('false', '0', 'no', 'tidak') THEN
    RETURN FALSE;
  END IF;

  RETURN NULL;
END;
$$;

-- Strict non-negative NUMERIC(18,4) parser. Rejects formulas, signs, scientific notation,
-- and values with > 4 fractional digits or exceeding NUMERIC(18,4) bounds.
CREATE OR REPLACE FUNCTION private.parse_import_non_negative_numeric(p_raw TEXT)
RETURNS NUMERIC(18,4)
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_trimmed TEXT;
  v_num     NUMERIC(18,4);
BEGIN
  IF p_raw IS NULL THEN
    RETURN NULL;
  END IF;

  v_trimmed := pg_catalog.btrim(p_raw);
  IF v_trimmed = '' THEN
    RETURN NULL;
  END IF;

  IF v_trimmed !~ '^[0-9]{1,14}(\.[0-9]{1,4})?$' THEN
    RETURN NULL;
  END IF;

  BEGIN
    v_num := v_trimmed::numeric(18,4);
  EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
  END;

  IF v_num < 0 THEN
    RETURN NULL;
  END IF;

  RETURN v_num;
END;
$$;

-- Resolves unit references from `base_unit` and/or optional explicit `base_unit_code`
-- and `base_unit_name` independently. Rejects any mismatch between supplied code and name.
CREATE OR REPLACE FUNCTION private.resolve_product_import_unit(
  p_base_unit      TEXT,
  p_base_unit_code TEXT DEFAULT NULL,
  p_base_unit_name TEXT DEFAULT NULL
)
RETURNS TABLE (
  unit_id    UUID,
  unit_code  TEXT,
  unit_name  TEXT,
  error_code TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_base        TEXT := pg_catalog.btrim(COALESCE(p_base_unit, ''));
  v_code_in     TEXT := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_base_unit_code, '')));
  v_name_in     TEXT := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_base_unit_name, '')));
  v_res_base    RECORD;
  v_code_id     UUID := NULL;
  v_code_code   TEXT := NULL;
  v_code_name   TEXT := NULL;
  v_code_active BOOLEAN := FALSE;
  v_name_id     UUID := NULL;
  v_name_code   TEXT := NULL;
  v_name_name   TEXT := NULL;
  v_name_active BOOLEAN := FALSE;
  v_chosen_id   UUID := NULL;
  v_chosen_c    TEXT := NULL;
  v_chosen_n    TEXT := NULL;
BEGIN
  IF v_base = '' AND v_code_in = '' AND v_name_in = '' THEN
    RETURN QUERY SELECT NULL::uuid, NULL::text, NULL::text, 'UNIT_REQUIRED'::text;
    RETURN;
  END IF;

  -- Resolve optional explicit code column independently
  IF v_code_in <> '' THEN
    SELECT u.id, u.code, u.name, u.is_active
    INTO v_code_id, v_code_code, v_code_name, v_code_active
    FROM public.units AS u
    WHERE pg_catalog.lower(pg_catalog.btrim(u.code)) = v_code_in;
    IF NOT FOUND THEN
      RETURN QUERY SELECT NULL::uuid, NULL::text, NULL::text, 'UNIT_NOT_FOUND'::text;
      RETURN;
    END IF;
    IF NOT v_code_active THEN
      RETURN QUERY SELECT v_code_id, v_code_code, v_code_name, 'UNIT_INACTIVE'::text;
      RETURN;
    END IF;
  END IF;

  -- Resolve optional explicit name column independently
  IF v_name_in <> '' THEN
    SELECT u.id, u.code, u.name, u.is_active
    INTO v_name_id, v_name_code, v_name_name, v_name_active
    FROM public.units AS u
    WHERE pg_catalog.lower(pg_catalog.btrim(u.name)) = v_name_in;
    IF NOT FOUND THEN
      RETURN QUERY SELECT NULL::uuid, NULL::text, NULL::text, 'UNIT_NOT_FOUND'::text;
      RETURN;
    END IF;
    IF NOT v_name_active THEN
      RETURN QUERY SELECT v_name_id, v_name_code, v_name_name, 'UNIT_INACTIVE'::text;
      RETURN;
    END IF;
  END IF;

  -- If both code and name were supplied, they MUST identify the exact same unit
  IF v_code_id IS NOT NULL AND v_name_id IS NOT NULL AND v_code_id <> v_name_id THEN
    RETURN QUERY SELECT NULL::uuid, NULL::text, NULL::text, 'AMBIGUOUS_UNIT_REFERENCE'::text;
    RETURN;
  END IF;

  IF v_code_id IS NOT NULL THEN
    v_chosen_id := v_code_id;
    v_chosen_c  := v_code_code;
    v_chosen_n  := v_code_name;
  ELSIF v_name_id IS NOT NULL THEN
    v_chosen_id := v_name_id;
    v_chosen_c  := v_name_code;
    v_chosen_n  := v_name_name;
  END IF;

  -- Resolve primary `base_unit` column strictly (independent code vs name check)
  IF v_base <> '' THEN
    SELECT r.unit_id, r.unit_code, r.unit_name, r.error_code
    INTO v_res_base
    FROM private.resolve_active_unit_strict(v_base) AS r;

    IF v_res_base.error_code IS NOT NULL THEN
      RETURN QUERY SELECT v_res_base.unit_id, v_res_base.unit_code, v_res_base.unit_name, v_res_base.error_code;
      RETURN;
    END IF;

    IF v_chosen_id IS NOT NULL AND v_chosen_id <> v_res_base.unit_id THEN
      RETURN QUERY SELECT NULL::uuid, NULL::text, NULL::text, 'AMBIGUOUS_UNIT_REFERENCE'::text;
      RETURN;
    END IF;

    v_chosen_id := v_res_base.unit_id;
    v_chosen_c  := v_res_base.unit_code;
    v_chosen_n  := v_res_base.unit_name;
  END IF;

  RETURN QUERY SELECT v_chosen_id, v_chosen_c, v_chosen_n, NULL::text;
END;
$$;

-- -----------------------------------------------------------------------------
-- 2. Products Import Validation Worker (called inside rpc_finalize_import_validation)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.validate_products_import_job(
  p_actor_id UUID,
  p_job      public.import_jobs
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row                   RECORD;
  v_payload               JSONB;
  v_name_raw              TEXT;
  v_name                  TEXT;
  v_sku_raw               TEXT;
  v_sku                   TEXT;
  v_sku_ci                TEXT;
  v_desc_raw              TEXT;
  v_desc                  TEXT;
  v_cat_raw               TEXT;
  v_cat_ci                TEXT;
  v_cat_rec               RECORD;
  v_category_id           UUID;
  v_base_unit_raw         TEXT;
  v_base_unit_code_raw    TEXT;
  v_base_unit_name_raw    TEXT;
  v_unit_res              RECORD;
  v_min_stock_raw         TEXT;
  v_min_stock             NUMERIC(18,4);
  v_purchase_raw          TEXT;
  v_purchase              NUMERIC(18,4);
  v_selling_raw           TEXT;
  v_selling               NUMERIC(18,4);
  v_tracks_expiry_raw     TEXT;
  v_tracks_expiry         BOOLEAN;
  v_barcode_raw           TEXT;
  v_barcode               TEXT;
  v_symbology_raw         TEXT;
  v_symbology             TEXT;
  v_secondary_raw         TEXT;
  v_sec_token             TEXT;
  v_sec_prefix            TEXT;
  v_sec_val               TEXT;
  v_sec_sym               TEXT;
  v_bc_entry              RECORD;
  v_canonical_key         TEXT;
  v_aliases               TEXT[];
  v_row_barcodes          JSONB;
  v_row_bc_keys           TEXT[];
  v_errors                JSONB;
  v_has_hard_error        BOOLEAN;
  v_has_dup_error         BOOLEAN;
  v_first_row             INTEGER;
  v_total_rows            INTEGER := 0;
  v_valid_rows            INTEGER := 0;
  v_invalid_rows          INTEGER := 0;
  v_creatable_rows        INTEGER := 0;
  v_duplicate_skip_rows   INTEGER := 0;
  v_summary               JSONB;
  v_updated_job           public.import_jobs%ROWTYPE;
BEGIN
  -- Temp tables scoped to this transaction for deterministic O(1) intra-file duplicate checks
  CREATE TEMP TABLE IF NOT EXISTS _sw_4c_seen_skus (
    sku_ci     TEXT PRIMARY KEY,
    row_number INTEGER NOT NULL
  ) ON COMMIT DROP;
  TRUNCATE TABLE _sw_4c_seen_skus;

  CREATE TEMP TABLE IF NOT EXISTS _sw_4c_seen_barcodes (
    canonical_key TEXT PRIMARY KEY,
    row_number    INTEGER NOT NULL
  ) ON COMMIT DROP;
  TRUNCATE TABLE _sw_4c_seen_barcodes;

  CREATE TEMP TABLE IF NOT EXISTS _sw_4c_seen_bc_raw (
    raw_barcode TEXT NOT NULL,
    symbology   TEXT NOT NULL,
    row_number  INTEGER NOT NULL
  ) ON COMMIT DROP;
  TRUNCATE TABLE _sw_4c_seen_bc_raw;

  -- Level 4: Lock all staged rows for this job in deterministic source row_number order
  FOR v_row IN
    SELECT r.id, r.row_number, r.raw_payload
    FROM private.import_job_rows AS r
    WHERE r.import_job_id = p_job.id
    ORDER BY r.row_number ASC
    FOR UPDATE
  LOOP
    v_total_rows     := v_total_rows + 1;
    v_payload        := COALESCE(v_row.raw_payload, '{}'::jsonb);
    v_errors         := '[]'::jsonb;
    v_has_hard_error := FALSE;
    v_has_dup_error  := FALSE;
    v_category_id    := NULL;
    v_row_barcodes   := '[]'::jsonb;
    v_row_bc_keys    := ARRAY[]::text[];

    -- Extract raw fields strictly as text
    v_name_raw           := v_payload->>'product_name';
    v_sku_raw            := v_payload->>'sku';
    v_desc_raw           := v_payload->>'description';
    v_cat_raw            := v_payload->>'category';
    v_base_unit_raw      := v_payload->>'base_unit';
    v_base_unit_code_raw := v_payload->>'base_unit_code';
    v_base_unit_name_raw := v_payload->>'base_unit_name';
    v_min_stock_raw      := v_payload->>'minimum_stock';
    v_purchase_raw       := v_payload->>'purchase_price';
    v_selling_raw        := v_payload->>'selling_price';
    v_tracks_expiry_raw  := v_payload->>'tracks_expiry';
    v_barcode_raw        := v_payload->>'barcode';
    v_symbology_raw      := v_payload->>'barcode_symbology';
    v_secondary_raw      := v_payload->>'secondary_barcodes';

    -- 1. product_name (required, 1..180 chars — Owner Decision A.5)
    IF private.is_disallowed_import_cell(v_name_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_CELL_VALUE', 'importExport.rowErrors.invalidCellValue', 'product_name', '{}'::jsonb, 'validation')
      );
      v_name := '';
    ELSE
      v_name := pg_catalog.btrim(COALESCE(v_name_raw, ''));
      IF pg_catalog.char_length(v_name) = 0 THEN
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error('PRODUCT_NAME_REQUIRED', 'importExport.rowErrors.productNameRequired', 'product_name', '{}'::jsonb, 'validation')
        );
      ELSIF pg_catalog.char_length(v_name) > 180 THEN
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error('PRODUCT_NAME_TOO_LONG', 'importExport.rowErrors.productNameTooLong', 'product_name', pg_catalog.jsonb_build_object('max', 180), 'validation')
        );
      END IF;
    END IF;

    -- 2. sku (required, trimmed 1..64 chars, unique case-insensitively)
    IF private.is_disallowed_import_cell(v_sku_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_CELL_VALUE', 'importExport.rowErrors.invalidCellValue', 'sku', '{}'::jsonb, 'validation')
      );
      v_sku := '';
      v_sku_ci := '';
    ELSE
      v_sku := pg_catalog.btrim(COALESCE(v_sku_raw, ''));
      v_sku_ci := pg_catalog.lower(v_sku);
      IF pg_catalog.char_length(v_sku) = 0 THEN
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error('SKU_REQUIRED', 'importExport.rowErrors.skuRequired', 'sku', '{}'::jsonb, 'validation')
        );
      ELSIF pg_catalog.char_length(v_sku) > 64 THEN
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error('SKU_TOO_LONG', 'importExport.rowErrors.skuTooLong', 'sku', pg_catalog.jsonb_build_object('max', 64), 'validation')
        );
      ELSE
        -- Check existing DB product SKU (never overwrites!)
        IF EXISTS (
          SELECT 1
          FROM public.products AS p
          WHERE pg_catalog.lower(p.sku) = v_sku_ci
        ) THEN
          v_has_dup_error := TRUE;
          v_errors := v_errors || pg_catalog.jsonb_build_array(
            private.make_import_error(
              'DUPLICATE_SKU_EXISTING',
              'importExport.rowErrors.duplicateSkuExisting',
              'sku',
              pg_catalog.jsonb_build_object('sku', v_sku),
              'validation'
            )
          );
        ELSE
          -- Check earlier creatable row in the same file
          SELECT s.row_number
          INTO v_first_row
          FROM _sw_4c_seen_skus AS s
          WHERE s.sku_ci = v_sku_ci;

          IF FOUND THEN
            v_has_dup_error := TRUE;
            v_errors := v_errors || pg_catalog.jsonb_build_array(
              private.make_import_error(
                'DUPLICATE_SKU_IN_FILE',
                'importExport.rowErrors.duplicateSkuInFile',
                'sku',
                pg_catalog.jsonb_build_object('sku', v_sku, 'firstRow', v_first_row),
                'validation'
              )
            );
          END IF;
        END IF;
      END IF;
    END IF;

    -- 3. description (optional, max 2000 chars)
    IF private.is_disallowed_import_cell(v_desc_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_CELL_VALUE', 'importExport.rowErrors.invalidCellValue', 'description', '{}'::jsonb, 'validation')
      );
      v_desc := NULL;
    ELSE
      v_desc := NULLIF(pg_catalog.btrim(COALESCE(v_desc_raw, '')), '');
      IF v_desc IS NOT NULL AND pg_catalog.char_length(v_desc) > 2000 THEN
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error('DESCRIPTION_TOO_LONG', 'importExport.rowErrors.descriptionTooLong', 'description', pg_catalog.jsonb_build_object('max', 2000), 'validation')
        );
      END IF;
    END IF;

    -- 4. category (optional; must resolve to an existing active category; never creates)
    IF private.is_disallowed_import_cell(v_cat_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_CELL_VALUE', 'importExport.rowErrors.invalidCellValue', 'category', '{}'::jsonb, 'validation')
      );
    ELSE
      v_cat_ci := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_cat_raw, '')));
      IF v_cat_ci <> '' THEN
        SELECT c.id, c.is_active
        INTO v_cat_rec
        FROM public.categories AS c
        WHERE pg_catalog.lower(pg_catalog.btrim(c.name)) = v_cat_ci;

        IF NOT FOUND THEN
          v_has_hard_error := TRUE;
          v_errors := v_errors || pg_catalog.jsonb_build_array(
            private.make_import_error(
              'CATEGORY_NOT_FOUND',
              'importExport.rowErrors.categoryNotFound',
              'category',
              pg_catalog.jsonb_build_object('value', pg_catalog.btrim(v_cat_raw)),
              'validation'
            )
          );
        ELSIF NOT v_cat_rec.is_active THEN
          v_has_hard_error := TRUE;
          v_errors := v_errors || pg_catalog.jsonb_build_array(
            private.make_import_error(
              'CATEGORY_INACTIVE',
              'importExport.rowErrors.categoryInactive',
              'category',
              pg_catalog.jsonb_build_object('value', pg_catalog.btrim(v_cat_raw)),
              'validation'
            )
          );
        ELSE
          v_category_id := v_cat_rec.id;
        END IF;
      END IF;
    END IF;

    -- 5. base_unit (required; independent code vs name resolution; active only)
    IF private.is_disallowed_import_cell(v_base_unit_raw)
       OR private.is_disallowed_import_cell(v_base_unit_code_raw)
       OR private.is_disallowed_import_cell(v_base_unit_name_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_CELL_VALUE', 'importExport.rowErrors.invalidCellValue', 'base_unit', '{}'::jsonb, 'validation')
      );
      v_unit_res := NULL;
    ELSE
      SELECT u.unit_id, u.unit_code, u.unit_name, u.error_code
      INTO v_unit_res
      FROM private.resolve_product_import_unit(v_base_unit_raw, v_base_unit_code_raw, v_base_unit_name_raw) AS u;

      IF v_unit_res.error_code IS NOT NULL THEN
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error(
            v_unit_res.error_code,
            CASE v_unit_res.error_code
              WHEN 'UNIT_REQUIRED' THEN 'importExport.rowErrors.unitRequired'
              WHEN 'AMBIGUOUS_UNIT_REFERENCE' THEN 'importExport.rowErrors.ambiguousUnitReference'
              WHEN 'UNIT_INACTIVE' THEN 'importExport.rowErrors.unitInactive'
              ELSE 'importExport.rowErrors.unitNotFound'
            END,
            'base_unit',
            pg_catalog.jsonb_build_object('value', COALESCE(NULLIF(pg_catalog.btrim(COALESCE(v_base_unit_raw, '')), ''), COALESCE(v_base_unit_code_raw, v_base_unit_name_raw, ''))),
            'validation'
          )
        );
      END IF;
    END IF;

    -- 6. minimum_stock (required, strict NUMERIC(18,4) >= 0)
    IF private.is_disallowed_import_cell(v_min_stock_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_MINIMUM_STOCK', 'importExport.rowErrors.invalidMinimumStock', 'minimum_stock', '{}'::jsonb, 'validation')
      );
      v_min_stock := NULL;
    ELSE
      v_min_stock := private.parse_import_non_negative_numeric(v_min_stock_raw);
      IF v_min_stock IS NULL THEN
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error('INVALID_MINIMUM_STOCK', 'importExport.rowErrors.invalidMinimumStock', 'minimum_stock', '{}'::jsonb, 'validation')
        );
      END IF;
    END IF;

    -- 7. purchase_price (optional, defaults to 0, strict NUMERIC(18,4) >= 0)
    IF v_purchase_raw IS NULL OR pg_catalog.btrim(v_purchase_raw) = '' THEN
      v_purchase := 0;
    ELSIF private.is_disallowed_import_cell(v_purchase_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_PURCHASE_PRICE', 'importExport.rowErrors.invalidPurchasePrice', 'purchase_price', '{}'::jsonb, 'validation')
      );
      v_purchase := NULL;
    ELSE
      v_purchase := private.parse_import_non_negative_numeric(v_purchase_raw);
      IF v_purchase IS NULL THEN
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error('INVALID_PURCHASE_PRICE', 'importExport.rowErrors.invalidPurchasePrice', 'purchase_price', '{}'::jsonb, 'validation')
        );
      END IF;
    END IF;

    -- 8. selling_price (optional, defaults to 0, strict NUMERIC(18,4) >= 0)
    IF v_selling_raw IS NULL OR pg_catalog.btrim(v_selling_raw) = '' THEN
      v_selling := 0;
    ELSIF private.is_disallowed_import_cell(v_selling_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_SELLING_PRICE', 'importExport.rowErrors.invalidSellingPrice', 'selling_price', '{}'::jsonb, 'validation')
      );
      v_selling := NULL;
    ELSE
      v_selling := private.parse_import_non_negative_numeric(v_selling_raw);
      IF v_selling IS NULL THEN
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error('INVALID_SELLING_PRICE', 'importExport.rowErrors.invalidSellingPrice', 'selling_price', '{}'::jsonb, 'validation')
        );
      END IF;
    END IF;

    -- 9. tracks_expiry (required strict boolean)
    IF private.is_disallowed_import_cell(v_tracks_expiry_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_TRACKS_EXPIRY', 'importExport.rowErrors.invalidTracksExpiry', 'tracks_expiry', '{}'::jsonb, 'validation')
      );
      v_tracks_expiry := NULL;
    ELSE
      v_tracks_expiry := private.parse_import_boolean(v_tracks_expiry_raw);
      IF v_tracks_expiry IS NULL THEN
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error('INVALID_TRACKS_EXPIRY', 'importExport.rowErrors.invalidTracksExpiry', 'tracks_expiry', '{}'::jsonb, 'validation')
        );
      END IF;
    END IF;

    -- 10. Primary barcode + optional barcode_symbology (Phase 3 canonical identity, NEVER inferred)
    IF private.is_disallowed_import_cell(v_barcode_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_BARCODE', 'importExport.rowErrors.invalidBarcode', 'barcode', '{}'::jsonb, 'validation')
      );
      v_barcode := '';
    ELSE
      v_barcode := pg_catalog.btrim(COALESCE(v_barcode_raw, ''));
    END IF;

    IF private.is_disallowed_import_cell(v_symbology_raw) THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('INVALID_BARCODE_SYMBOLOGY', 'importExport.rowErrors.invalidBarcodeSymbology', 'barcode_symbology', '{}'::jsonb, 'validation')
      );
      v_symbology := '';
    ELSE
      v_symbology := pg_catalog.upper(pg_catalog.btrim(COALESCE(v_symbology_raw, '')));
    END IF;

    IF v_barcode = '' AND v_symbology <> '' THEN
      v_has_hard_error := TRUE;
      v_errors := v_errors || pg_catalog.jsonb_build_array(
        private.make_import_error('BARCODE_REQUIRED_FOR_SYMBOLOGY', 'importExport.rowErrors.barcodeRequiredForSymbology', 'barcode', '{}'::jsonb, 'validation')
      );
    ELSIF v_barcode <> '' THEN
      IF v_symbology = '' THEN
        -- Blank symbology ALWAYS defaults to UNKNOWN (never inferred from digit length)
        v_symbology := 'UNKNOWN';
      END IF;

      IF v_symbology NOT IN ('EAN_13', 'EAN_8', 'UPC_A', 'UPC_E', 'EAN_UPC', 'CODE_128', 'UNKNOWN') THEN
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error(
            'INVALID_BARCODE_SYMBOLOGY',
            'importExport.rowErrors.invalidBarcodeSymbology',
            'barcode_symbology',
            pg_catalog.jsonb_build_object('value', v_symbology),
            'validation'
          )
        );
      ELSE
        BEGIN
          v_canonical_key := private.compute_barcode_canonical_key(v_barcode, v_symbology);
        EXCEPTION WHEN OTHERS THEN
          v_canonical_key := NULL;
          v_has_hard_error := TRUE;
          v_errors := v_errors || pg_catalog.jsonb_build_array(
            private.make_import_error(
              'INVALID_BARCODE',
              'importExport.rowErrors.invalidBarcode',
              'barcode',
              pg_catalog.jsonb_build_object('barcode', v_barcode, 'symbology', v_symbology),
              'validation'
            )
          );
        END;

        IF v_canonical_key IS NOT NULL THEN
          v_aliases := private.barcode_legacy_aliases(v_barcode);

          -- Check existing DB canonical identity uniqueness
          IF EXISTS (
            SELECT 1 FROM public.product_barcodes AS pb WHERE pb.canonical_key = v_canonical_key
          ) THEN
            v_has_dup_error := TRUE;
            v_errors := v_errors || pg_catalog.jsonb_build_array(
              private.make_import_error(
                'DUPLICATE_BARCODE_EXISTING',
                'importExport.rowErrors.duplicateBarcodeExisting',
                'barcode',
                pg_catalog.jsonb_build_object('barcode', v_barcode),
                'validation'
              )
            );
          -- Check Phase 3 legacy untyped alias conflict against existing DB barcodes
          ELSIF (
            (v_symbology = 'UNKNOWN' AND EXISTS (
              SELECT 1 FROM public.product_barcodes AS pb WHERE pb.barcode = ANY(v_aliases)
            ))
            OR (v_symbology <> 'UNKNOWN' AND EXISTS (
              SELECT 1 FROM public.product_barcodes AS pb WHERE pb.symbology = 'UNKNOWN' AND pb.barcode = ANY(v_aliases)
            ))
          ) THEN
            v_has_hard_error := TRUE;
            v_errors := v_errors || pg_catalog.jsonb_build_array(
              private.make_import_error(
                'BARCODE_LEGACY_CONFLICT',
                'importExport.rowErrors.barcodeLegacyConflict',
                'barcode',
                pg_catalog.jsonb_build_object('barcode', v_barcode),
                'validation'
              )
            );
          ELSE
            -- Check intra-file duplicate canonical_key
            SELECT sb.row_number
            INTO v_first_row
            FROM _sw_4c_seen_barcodes AS sb
            WHERE sb.canonical_key = v_canonical_key;

            IF FOUND THEN
              v_has_dup_error := TRUE;
              v_errors := v_errors || pg_catalog.jsonb_build_array(
                private.make_import_error(
                  'DUPLICATE_BARCODE_IN_FILE',
                  'importExport.rowErrors.duplicateBarcodeInFile',
                  'barcode',
                  pg_catalog.jsonb_build_object('barcode', v_barcode, 'firstRow', v_first_row),
                  'validation'
                )
              );
            -- Check intra-file legacy alias conflict
            ELSIF (
              (v_symbology = 'UNKNOWN' AND EXISTS (
                SELECT 1 FROM _sw_4c_seen_bc_raw AS sr WHERE sr.raw_barcode = ANY(v_aliases)
              ))
              OR (v_symbology <> 'UNKNOWN' AND EXISTS (
                SELECT 1 FROM _sw_4c_seen_bc_raw AS sr WHERE sr.symbology = 'UNKNOWN' AND sr.raw_barcode = ANY(v_aliases)
              ))
            ) THEN
              v_has_hard_error := TRUE;
              v_errors := v_errors || pg_catalog.jsonb_build_array(
                private.make_import_error(
                  'BARCODE_LEGACY_CONFLICT',
                  'importExport.rowErrors.barcodeLegacyConflict',
                  'barcode',
                  pg_catalog.jsonb_build_object('barcode', v_barcode),
                  'validation'
                )
              );
            ELSE
              v_row_bc_keys := pg_catalog.array_append(v_row_bc_keys, v_canonical_key);
              v_row_barcodes := v_row_barcodes || pg_catalog.jsonb_build_array(
                pg_catalog.jsonb_build_object(
                  'barcode', v_barcode,
                  'symbology', v_symbology,
                  'canonical_key', v_canonical_key,
                  'is_primary', true
                )
              );
            END IF;
          END IF;
        END IF;
      END IF;
    END IF;

    -- 11. Optional secondary_barcodes (`;`-delimited; `<barcode>` or `<EXPLICIT_SYMBOLOGY>:<barcode>`)
    IF v_secondary_raw IS NOT NULL AND pg_catalog.btrim(v_secondary_raw) <> '' THEN
      IF private.is_disallowed_import_cell(v_secondary_raw) THEN
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error('INVALID_BARCODE', 'importExport.rowErrors.invalidBarcode', 'secondary_barcodes', '{}'::jsonb, 'validation')
        );
      ELSE
        FOR v_sec_token IN
          SELECT pg_catalog.btrim(tok)
          FROM pg_catalog.regexp_split_to_table(v_secondary_raw, ';') AS tok
          WHERE pg_catalog.btrim(tok) <> ''
        LOOP
          IF pg_catalog.strpos(v_sec_token, ':') > 0 THEN
            v_sec_prefix := pg_catalog.upper(pg_catalog.btrim(pg_catalog.split_part(v_sec_token, ':', 1)));
            IF v_sec_prefix IN ('EAN_13', 'EAN_8', 'UPC_A', 'UPC_E', 'EAN_UPC', 'CODE_128', 'UNKNOWN') THEN
              v_sec_sym := v_sec_prefix;
              v_sec_val := pg_catalog.btrim(pg_catalog.substr(v_sec_token, pg_catalog.strpos(v_sec_token, ':') + 1));
            ELSE
              -- Not an explicit symbology prefix -> treat entire token as raw payload with UNKNOWN symbology
              v_sec_sym := 'UNKNOWN';
              v_sec_val := v_sec_token;
            END IF;
          ELSE
            v_sec_sym := 'UNKNOWN';
            v_sec_val := v_sec_token;
          END IF;

          BEGIN
            v_canonical_key := private.compute_barcode_canonical_key(v_sec_val, v_sec_sym);
          EXCEPTION WHEN OTHERS THEN
            v_canonical_key := NULL;
            v_has_hard_error := TRUE;
            v_errors := v_errors || pg_catalog.jsonb_build_array(
              private.make_import_error(
                'INVALID_BARCODE',
                'importExport.rowErrors.invalidBarcode',
                'secondary_barcodes',
                pg_catalog.jsonb_build_object('barcode', v_sec_val, 'symbology', v_sec_sym),
                'validation'
              )
            );
          END;

          IF v_canonical_key IS NOT NULL THEN
            v_aliases := private.barcode_legacy_aliases(v_sec_val);

            IF v_canonical_key = ANY(v_row_bc_keys) THEN
              v_has_hard_error := TRUE;
              v_errors := v_errors || pg_catalog.jsonb_build_array(
                private.make_import_error(
                  'DUPLICATE_BARCODE_IN_ROW',
                  'importExport.rowErrors.duplicateBarcodeInRow',
                  'secondary_barcodes',
                  pg_catalog.jsonb_build_object('barcode', v_sec_val),
                  'validation'
                )
              );
            ELSIF EXISTS (
              SELECT 1 FROM public.product_barcodes AS pb WHERE pb.canonical_key = v_canonical_key
            ) THEN
              v_has_dup_error := TRUE;
              v_errors := v_errors || pg_catalog.jsonb_build_array(
                private.make_import_error(
                  'DUPLICATE_BARCODE_EXISTING',
                  'importExport.rowErrors.duplicateBarcodeExisting',
                  'secondary_barcodes',
                  pg_catalog.jsonb_build_object('barcode', v_sec_val),
                  'validation'
                )
              );
            ELSIF (
              (v_sec_sym = 'UNKNOWN' AND EXISTS (
                SELECT 1 FROM public.product_barcodes AS pb WHERE pb.barcode = ANY(v_aliases)
              ))
              OR (v_sec_sym <> 'UNKNOWN' AND EXISTS (
                SELECT 1 FROM public.product_barcodes AS pb WHERE pb.symbology = 'UNKNOWN' AND pb.barcode = ANY(v_aliases)
              ))
            ) THEN
              v_has_hard_error := TRUE;
              v_errors := v_errors || pg_catalog.jsonb_build_array(
                private.make_import_error(
                  'BARCODE_LEGACY_CONFLICT',
                  'importExport.rowErrors.barcodeLegacyConflict',
                  'secondary_barcodes',
                  pg_catalog.jsonb_build_object('barcode', v_sec_val),
                  'validation'
                )
              );
            ELSE
              SELECT sb.row_number
              INTO v_first_row
              FROM _sw_4c_seen_barcodes AS sb
              WHERE sb.canonical_key = v_canonical_key;

              IF FOUND THEN
                v_has_dup_error := TRUE;
                v_errors := v_errors || pg_catalog.jsonb_build_array(
                  private.make_import_error(
                    'DUPLICATE_BARCODE_IN_FILE',
                    'importExport.rowErrors.duplicateBarcodeInFile',
                    'secondary_barcodes',
                    pg_catalog.jsonb_build_object('barcode', v_sec_val, 'firstRow', v_first_row),
                    'validation'
                  )
                );
              ELSIF (
                (v_sec_sym = 'UNKNOWN' AND EXISTS (
                  SELECT 1 FROM _sw_4c_seen_bc_raw AS sr WHERE sr.raw_barcode = ANY(v_aliases)
                ))
                OR (v_sec_sym <> 'UNKNOWN' AND EXISTS (
                  SELECT 1 FROM _sw_4c_seen_bc_raw AS sr WHERE sr.symbology = 'UNKNOWN' AND sr.raw_barcode = ANY(v_aliases)
                ))
              ) THEN
                v_has_hard_error := TRUE;
                v_errors := v_errors || pg_catalog.jsonb_build_array(
                  private.make_import_error(
                    'BARCODE_LEGACY_CONFLICT',
                    'importExport.rowErrors.barcodeLegacyConflict',
                    'secondary_barcodes',
                    pg_catalog.jsonb_build_object('barcode', v_sec_val),
                    'validation'
                  )
                );
              ELSE
                v_row_bc_keys := pg_catalog.array_append(v_row_bc_keys, v_canonical_key);
                v_row_barcodes := v_row_barcodes || pg_catalog.jsonb_build_array(
                  pg_catalog.jsonb_build_object(
                    'barcode', v_sec_val,
                    'symbology', v_sec_sym,
                    'canonical_key', v_canonical_key,
                    'is_primary', false
                  )
                );
              END IF;
            END IF;
          END IF;
        END LOOP;
      END IF;
    END IF;

    -- 12. Classify row outcome strictly respecting duplicate_policy ('reject' vs 'skip')
    IF v_has_hard_error OR (v_has_dup_error AND p_job.duplicate_policy = 'reject') THEN
      v_invalid_rows := v_invalid_rows + 1;
      UPDATE private.import_job_rows
      SET
        validation_status  = 'invalid',
        normalized_payload = NULL,
        error_messages     = v_errors,
        group_key          = 'row:' || v_row.row_number::text
      WHERE id = v_row.id;

    ELSIF v_has_dup_error AND p_job.duplicate_policy = 'skip' THEN
      -- Marked valid with _action='skip_duplicate' so preview clearly shows duplicates-to-skip
      -- AND processed_rows stays 0 prior to commit (preserving safe cancellation before commit).
      v_valid_rows := v_valid_rows + 1;
      v_duplicate_skip_rows := v_duplicate_skip_rows + 1;
      UPDATE private.import_job_rows
      SET
        validation_status  = 'valid',
        normalized_payload = pg_catalog.jsonb_build_object(
          '_action', 'skip_duplicate',
          'sku', v_sku,
          'name', v_name
        ),
        error_messages     = v_errors,
        group_key          = 'row:' || v_row.row_number::text
      WHERE id = v_row.id;

    ELSE
      -- Valid creatable product: claim SKU and all barcodes deterministically for subsequent rows
      v_valid_rows := v_valid_rows + 1;
      v_creatable_rows := v_creatable_rows + 1;

      INSERT INTO _sw_4c_seen_skus (sku_ci, row_number)
      VALUES (v_sku_ci, v_row.row_number)
      ON CONFLICT DO NOTHING;

      FOR v_bc_entry IN
        SELECT
          elem->>'barcode' AS bc,
          elem->>'symbology' AS sym,
          elem->>'canonical_key' AS ckey
        FROM pg_catalog.jsonb_array_elements(v_row_barcodes) AS elem
      LOOP
        INSERT INTO _sw_4c_seen_barcodes (canonical_key, row_number)
        VALUES (v_bc_entry.ckey, v_row.row_number)
        ON CONFLICT DO NOTHING;

        INSERT INTO _sw_4c_seen_bc_raw (raw_barcode, symbology, row_number)
        VALUES (v_bc_entry.bc, v_bc_entry.sym, v_row.row_number);
      END LOOP;

      UPDATE private.import_job_rows
      SET
        validation_status  = 'valid',
        normalized_payload = pg_catalog.jsonb_build_object(
          '_action', 'create',
          'sku', v_sku,
          'name', v_name,
          'description', v_desc,
          'category_id', v_category_id,
          'base_unit_id', v_unit_res.unit_id,
          'purchase_price', v_purchase::text,
          'selling_price', v_selling::text,
          'min_stock_level', v_min_stock::text,
          'tracks_expiry', v_tracks_expiry,
          'barcodes', v_row_barcodes
        ),
        error_messages     = '[]'::jsonb,
        group_key          = 'row:' || v_row.row_number::text
      WHERE id = v_row.id;
    END IF;
  END LOOP;

  IF v_total_rows = 0 THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'Cannot validate an import job with zero staged rows.',
        DETAIL  = 'stockwise_code=EMPTY_IMPORT_JOB';
  END IF;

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
    'import_validation_completed',
    'import_job',
    v_updated_job.id,
    pg_catalog.jsonb_build_object(
      'import_type', v_updated_job.import_type,
      'total_rows', v_total_rows,
      'valid_rows', v_valid_rows,
      'creatable_rows', v_creatable_rows,
      'duplicate_skip_rows', v_duplicate_skip_rows,
      'invalid_rows', v_invalid_rows
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'job_id', v_updated_job.id,
    'status', v_updated_job.status,
    'total_rows', v_updated_job.total_rows,
    'valid_rows', v_updated_job.valid_rows,
    'creatable_rows', v_creatable_rows,
    'duplicate_skip_rows', v_duplicate_skip_rows,
    'invalid_rows', v_updated_job.invalid_rows,
    'error_summary', v_updated_job.error_summary,
    'validated_at', v_updated_job.validated_at,
    'idempotent_replay', false
  );
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. Products Import Bounded-Chunk Commit Worker (called inside rpc_commit_import_chunk)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.commit_products_import_chunk(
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
  v_limit           INTEGER;
  v_row             RECORD;
  v_norm            JSONB;
  v_action          TEXT;
  v_sku             TEXT;
  v_sku_ci          TEXT;
  v_category_id     UUID;
  v_base_unit_id    UUID;
  v_unit_active     BOOLEAN;
  v_cat_active      BOOLEAN;
  v_product_id      UUID;
  v_bc_elem         JSONB;
  v_chunk_processed INTEGER := 0;
  v_chunk_succeeded INTEGER := 0;
  v_chunk_skipped   INTEGER := 0;
  v_chunk_failed    INTEGER := 0;
  v_remaining       INTEGER := 0;
  v_new_succeeded   INTEGER;
  v_new_skipped     INTEGER;
  v_new_failed      INTEGER;
  v_new_processed   INTEGER;
  v_terminal_status TEXT;
  v_summary         JSONB;
  v_err_state       TEXT;
  v_err_msg         TEXT;
  v_err_code        TEXT;
  v_err_key         TEXT;
  v_err_field       TEXT;
  v_updated_job     public.import_jobs%ROWTYPE;
BEGIN
  v_limit := LEAST(p_max_groups, p_max_rows);

  -- Level 4: Lock the next bounded slice of 'valid' rows in deterministic row_number order
  FOR v_row IN
    SELECT r.id, r.row_number, r.normalized_payload, r.error_messages
    FROM private.import_job_rows AS r
    WHERE r.import_job_id = p_job.id
      AND r.validation_status = 'valid'
    ORDER BY r.row_number ASC
    LIMIT v_limit
    FOR UPDATE
  LOOP
    v_chunk_processed := v_chunk_processed + 1;
    v_norm := COALESCE(v_row.normalized_payload, '{}'::jsonb);
    v_action := COALESCE(v_norm->>'_action', 'create');

    IF v_action = 'skip_duplicate' THEN
      UPDATE private.import_job_rows
      SET
        validation_status = 'skipped',
        processed_at      = pg_catalog.now()
      WHERE id = v_row.id;

      v_chunk_skipped := v_chunk_skipped + 1;
      CONTINUE;
    END IF;

    v_sku          := v_norm->>'sku';
    v_sku_ci       := pg_catalog.lower(v_sku);
    v_base_unit_id := (v_norm->>'base_unit_id')::uuid;
    v_category_id  := CASE
      WHEN v_norm->>'category_id' IS NULL OR v_norm->>'category_id' = '' THEN NULL
      ELSE (v_norm->>'category_id')::uuid
    END;

    -- Per-product atomic savepoint: failure rolls back product + partial barcodes cleanly
    BEGIN
      -- Level 5: Verify domain master references are still active (FOR SHARE)
      SELECT u.is_active
      INTO v_unit_active
      FROM public.units AS u
      WHERE u.id = v_base_unit_id
      FOR SHARE;

      IF NOT FOUND OR NOT COALESCE(v_unit_active, FALSE) THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Referenced base unit is no longer active.', DETAIL = 'stockwise_code=UNIT_INACTIVE';
      END IF;

      IF v_category_id IS NOT NULL THEN
        SELECT c.is_active
        INTO v_cat_active
        FROM public.categories AS c
        WHERE c.id = v_category_id
        FOR SHARE;

        IF NOT FOUND OR NOT COALESCE(v_cat_active, FALSE) THEN
          RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Referenced category is no longer active.', DETAIL = 'stockwise_code=CATEGORY_INACTIVE';
        END IF;
      END IF;

      -- Concurrent SKU duplicate guard (never overwrites existing product!)
      IF EXISTS (
        SELECT 1 FROM public.products AS p WHERE pg_catalog.lower(p.sku) = v_sku_ci
      ) THEN
        IF p_job.duplicate_policy = 'skip' THEN
          UPDATE private.import_job_rows
          SET
            validation_status = 'skipped',
            error_messages    = r.error_messages || pg_catalog.jsonb_build_array(
              private.make_import_error(
                'DUPLICATE_SKU_EXISTING',
                'importExport.rowErrors.duplicateSkuExisting',
                'sku',
                pg_catalog.jsonb_build_object('sku', v_sku),
                'commit'
              )
            ),
            processed_at      = pg_catalog.now()
          FROM private.import_job_rows AS r
          WHERE private.import_job_rows.id = v_row.id AND r.id = v_row.id;

          v_chunk_skipped := v_chunk_skipped + 1;
          CONTINUE;
        END IF;

        RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'Duplicate SKU already exists.', DETAIL = 'stockwise_code=DUPLICATE_SKU_EXISTING';
      END IF;

      -- Insert product (authoritative PostgreSQL NUMERIC(18,4); NEVER touches stock tables)
      INSERT INTO public.products (
        sku,
        name,
        description,
        category_id,
        base_unit_id,
        purchase_price,
        selling_price,
        min_stock_level,
        tracks_expiry,
        is_active
      )
      VALUES (
        v_sku,
        v_norm->>'name',
        NULLIF(v_norm->>'description', ''),
        v_category_id,
        v_base_unit_id,
        (v_norm->>'purchase_price')::numeric(18,4),
        (v_norm->>'selling_price')::numeric(18,4),
        (v_norm->>'min_stock_level')::numeric(18,4),
        (v_norm->>'tracks_expiry')::boolean,
        true
      )
      RETURNING id INTO v_product_id;

      -- Insert primary and optional secondary barcodes via Phase 3 canonical identity trigger
      IF pg_catalog.jsonb_typeof(v_norm->'barcodes') = 'array' THEN
        FOR v_bc_elem IN
          SELECT elem FROM pg_catalog.jsonb_array_elements(v_norm->'barcodes') AS elem
        LOOP
          INSERT INTO public.product_barcodes (
            product_id,
            barcode,
            symbology,
            is_primary
          )
          VALUES (
            v_product_id,
            v_bc_elem->>'barcode',
            v_bc_elem->>'symbology',
            COALESCE((v_bc_elem->>'is_primary')::boolean, false)
          );
        END LOOP;
      END IF;

      UPDATE private.import_job_rows
      SET
        validation_status  = 'processed',
        created_product_id = v_product_id,
        processed_at       = pg_catalog.now()
      WHERE id = v_row.id;

      v_chunk_succeeded := v_chunk_succeeded + 1;

    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS
        v_err_state = RETURNED_SQLSTATE,
        v_err_msg   = MESSAGE_TEXT,
        v_err_code  = PG_EXCEPTION_DETAIL;

      v_err_code := COALESCE(private.extract_stockwise_error_code(v_err_code), '');

      IF v_err_code = 'UNIT_INACTIVE' THEN
        v_err_key   := 'importExport.rowErrors.unitInactive';
        v_err_field := 'base_unit';
      ELSIF v_err_code = 'CATEGORY_INACTIVE' THEN
        v_err_key   := 'importExport.rowErrors.categoryInactive';
        v_err_field := 'category';
      ELSIF v_err_code = 'DUPLICATE_SKU_EXISTING'
            OR (v_err_state = '23505' AND pg_catalog.lower(COALESCE(v_err_msg, '')) LIKE '%uq_products_sku_ci%') THEN
        v_err_code  := 'DUPLICATE_SKU_EXISTING';
        v_err_key   := 'importExport.rowErrors.duplicateSkuExisting';
        v_err_field := 'sku';
        IF p_job.duplicate_policy = 'skip' THEN
          UPDATE private.import_job_rows
          SET
            validation_status = 'skipped',
            error_messages    = error_messages || pg_catalog.jsonb_build_array(
              private.make_import_error(v_err_code, v_err_key, v_err_field, pg_catalog.jsonb_build_object('sku', v_sku), 'commit')
            ),
            processed_at      = pg_catalog.now()
          WHERE id = v_row.id;
          v_chunk_skipped := v_chunk_skipped + 1;
          CONTINUE;
        END IF;
      ELSIF v_err_state = '23505' AND pg_catalog.lower(COALESCE(v_err_msg, '')) LIKE '%legacy untyped%' THEN
        v_err_code  := 'BARCODE_LEGACY_CONFLICT';
        v_err_key   := 'importExport.rowErrors.barcodeLegacyConflict';
        v_err_field := 'barcode';
      ELSIF v_err_state = '23505' AND (
        pg_catalog.lower(COALESCE(v_err_msg, '')) LIKE '%barcode%'
        OR pg_catalog.lower(COALESCE(v_err_msg, '')) LIKE '%canonical_key%'
      ) THEN
        v_err_code  := 'DUPLICATE_BARCODE_EXISTING';
        v_err_key   := 'importExport.rowErrors.duplicateBarcodeExisting';
        v_err_field := 'barcode';
        IF p_job.duplicate_policy = 'skip' THEN
          UPDATE private.import_job_rows
          SET
            validation_status = 'skipped',
            error_messages    = error_messages || pg_catalog.jsonb_build_array(
              private.make_import_error(v_err_code, v_err_key, v_err_field, '{}'::jsonb, 'commit')
            ),
            processed_at      = pg_catalog.now()
          WHERE id = v_row.id;
          v_chunk_skipped := v_chunk_skipped + 1;
          CONTINUE;
        END IF;
      ELSE
        v_err_code  := 'PRODUCT_COMMIT_FAILED';
        v_err_key   := 'importExport.rowErrors.productCommitFailed';
        v_err_field := NULL;
      END IF;

      UPDATE private.import_job_rows
      SET
        validation_status = 'failed',
        error_messages    = error_messages || pg_catalog.jsonb_build_array(
          private.make_import_error(v_err_code, v_err_key, v_err_field, pg_catalog.jsonb_build_object('sku', v_sku), 'commit')
        ),
        processed_at      = pg_catalog.now()
      WHERE id = v_row.id;

      v_chunk_failed := v_chunk_failed + 1;
    END;
  END LOOP;

  SELECT pg_catalog.count(*)::integer
  INTO v_remaining
  FROM private.import_job_rows AS r
  WHERE r.import_job_id = p_job.id
    AND r.validation_status = 'valid';

  v_new_succeeded := p_job.succeeded_rows + v_chunk_succeeded;
  v_new_skipped   := p_job.skipped_rows + v_chunk_skipped;
  v_new_failed    := p_job.failed_rows + v_chunk_failed;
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

  IF v_remaining = 0 THEN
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
        'invalid_rows', v_updated_job.invalid_rows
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
    'remaining_valid_rows', v_remaining,
    'total_rows', v_updated_job.total_rows,
    'valid_rows', v_updated_job.valid_rows,
    'invalid_rows', v_updated_job.invalid_rows,
    'processed_rows', v_updated_job.processed_rows,
    'succeeded_rows', v_updated_job.succeeded_rows,
    'skipped_rows', v_updated_job.skipped_rows,
    'failed_rows', v_updated_job.failed_rows,
    'error_summary', v_updated_job.error_summary,
    'done', (v_remaining = 0)
  );
END;
$$;

REVOKE ALL ON FUNCTION private.is_disallowed_import_cell(TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.parse_import_boolean(TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.parse_import_non_negative_numeric(TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.resolve_product_import_unit(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.validate_products_import_job(UUID, public.import_jobs) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.commit_products_import_chunk(UUID, public.import_jobs, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 4. Wire Products workers into existing Phase 4B public dispatchers
--    (Opening Stock remains FAIL CLOSED until Phase 4D; exact grants preserved)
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
  v_actor_id       UUID;
  v_job            public.import_jobs%ROWTYPE;
  v_creatable      INTEGER;
  v_dup_skip       INTEGER;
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

  -- Idempotent replay if already validated (staging rows are immutable after validated_at)
  IF v_job.validated_at IS NOT NULL THEN
    SELECT
      pg_catalog.count(*) FILTER (WHERE r.validation_status = 'valid' AND COALESCE(r.normalized_payload->>'_action', 'create') = 'create')::integer,
      pg_catalog.count(*) FILTER (WHERE r.validation_status = 'valid' AND COALESCE(r.normalized_payload->>'_action', 'create') = 'skip_duplicate')::integer
    INTO v_creatable, v_dup_skip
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
  END IF;

  -- Phase 4D (opening_stock) remains fail-closed until authorized
  RAISE EXCEPTION
    USING
      ERRCODE = '0A000',
      MESSAGE = pg_catalog.format(
        'Validation worker for import_type=%s is not ready in Phase 4C.',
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

  IF v_job.import_type = 'products' THEN
    RETURN private.commit_products_import_chunk(v_actor_id, v_job, p_max_groups, p_max_rows);
  END IF;

  -- Phase 4D (opening_stock) remains fail-closed until authorized
  RAISE EXCEPTION
    USING
      ERRCODE = '0A000',
      MESSAGE = pg_catalog.format(
        'Commit worker for import_type=%s is not ready in Phase 4C.',
        v_job.import_type
      ),
      DETAIL  = 'stockwise_code=IMPORT_WORKER_NOT_READY';
END;
$$;

-- Re-affirm strict least-privilege grants (authenticated ONLY; NO PUBLIC, anon, service_role)
REVOKE ALL ON FUNCTION public.rpc_finalize_import_validation(UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_finalize_import_validation(UUID) TO authenticated;

REVOKE ALL ON FUNCTION public.rpc_commit_import_chunk(UUID, UUID, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_commit_import_chunk(UUID, UUID, INTEGER, INTEGER) TO authenticated;
