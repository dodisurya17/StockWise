-- =============================================================================
-- M4 Phase 4E extension - Products Import: lossless `secondary_barcodes_json`
-- -----------------------------------------------------------------------------
-- Forward-only. Re-declares ONLY private.validate_products_import_job (Phase 4C,
-- migration 20261214000110), unchanged except for step 11 (secondary barcodes).
-- Historical migrations are not modified; the commit worker, staging, grants and
-- every other function are untouched.
--
-- Why: a stored secondary barcode may legitimately contain `;` (CODE_128 allows
-- any printable ASCII; UNKNOWN allows any text). The legacy `secondary_barcodes`
-- list is `;`-delimited, so such a barcode cannot be written there without being
-- split into different identities. The Products export (rpc_export_dataset) now
-- also writes `secondary_barcodes_json`, the complete list as
--   [{"symbology":"CODE_128","barcode":"AB;12"}, ...]
-- and keeps `secondary_barcodes` as its legacy projection (entries without `;`).
--
-- Import contract (backward compatible):
--   * Column absent or blank -> exactly the Phase 4C behaviour.
--   * Non-blank -> authoritative. Strict JSON: an array of objects with exactly
--     the string keys `symbology` (an existing symbology, exact case) and
--     `barcode` (non-empty, taken exactly: no trimming, no case change).
--     Malformed -> INVALID_SECONDARY_BARCODES_JSON (never a legacy fallback).
--     `secondary_barcodes` must equal the projection exactly, in order ->
--     otherwise SECONDARY_BARCODES_PROJECTION_MISMATCH.
--   * Every entry passes the SAME Phase 3 identity checks as before
--     (private.compute_barcode_canonical_key, legacy aliases, in-row, existing
--     and in-file duplicates). No new normalization algorithm.
--   * Primary barcode handling is unchanged.
-- =============================================================================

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
  v_sec_field             TEXT;
  v_secondary_json_raw    TEXT;
  v_sec_json              JSON;
  v_sec_json_ok           BOOLEAN;
  v_sec_all               JSONB;
  v_sec_entries           JSONB;
  v_sec_projection        TEXT;
  v_sec_item              RECORD;
  v_sec_rec               RECORD;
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

    -- 11. Optional secondary barcodes.
    --   * Legacy mode (no / blank `secondary_barcodes_json`): byte-for-byte the Phase 4C rules
    --     (`;`-delimited `secondary_barcodes`; `<barcode>` or `<EXPLICIT_SYMBOLOGY>:<barcode>`).
    --   * JSON mode (non-blank `secondary_barcodes_json`, Phase 4E): the JSON array is the
    --     authoritative complete list; `secondary_barcodes` must equal its legacy projection
    --     (entries whose payload contains no `;`, in array order). A malformed JSON cell is a row
    --     error and NEVER falls back to legacy parsing.
    -- Both modes feed the SAME Phase 3 identity checks below (canonical key, legacy aliases,
    -- in-row / existing / in-file duplicates).
    v_sec_entries        := '[]'::jsonb;
    v_sec_field          := 'secondary_barcodes';
    v_secondary_json_raw := v_payload->>'secondary_barcodes_json';

    IF v_secondary_json_raw IS NOT NULL AND pg_catalog.btrim(v_secondary_json_raw) <> '' THEN
      -- 11a. JSON mode: strict structure = array of objects with exactly the string keys
      --      `symbology` and `barcode` (parsed as `json`, so duplicate keys are detected).
      v_sec_field   := 'secondary_barcodes_json';
      v_sec_json_ok := TRUE;
      v_sec_all     := '[]'::jsonb;
      BEGIN
        v_sec_json := v_secondary_json_raw::json;
      EXCEPTION WHEN OTHERS THEN
        v_sec_json    := NULL;
        v_sec_json_ok := FALSE;
      END;

      IF v_sec_json_ok AND pg_catalog.json_typeof(v_sec_json) <> 'array' THEN
        v_sec_json_ok := FALSE;
      END IF;

      IF v_sec_json_ok THEN
        FOR v_sec_item IN
          SELECT e.value AS elem, e.ordinality AS idx
          FROM pg_catalog.json_array_elements(v_sec_json) WITH ORDINALITY AS e(value, ordinality)
          ORDER BY e.ordinality
        LOOP
          IF pg_catalog.json_typeof(v_sec_item.elem) <> 'object'
             OR (
               SELECT pg_catalog.array_agg(k.key ORDER BY k.key)
               FROM pg_catalog.json_object_keys(v_sec_item.elem) AS k(key)
             ) IS DISTINCT FROM ARRAY['barcode', 'symbology']::text[]
             OR pg_catalog.json_typeof(v_sec_item.elem->'symbology') <> 'string'
             OR pg_catalog.json_typeof(v_sec_item.elem->'barcode') <> 'string' THEN
            v_sec_json_ok := FALSE;
            EXIT;
          END IF;
          v_sec_all := v_sec_all || pg_catalog.jsonb_build_array(
            pg_catalog.jsonb_build_object(
              'symbology', v_sec_item.elem->>'symbology',
              'barcode', v_sec_item.elem->>'barcode'
            )
          );
        END LOOP;
      END IF;

      IF NOT v_sec_json_ok THEN
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error(
            'INVALID_SECONDARY_BARCODES_JSON',
            'importExport.rowErrors.invalidSecondaryBarcodesJson',
            'secondary_barcodes_json',
            '{}'::jsonb,
            'validation'
          )
        );
      ELSE
        -- 11b. Legacy projection must match exactly (same order, same text).
        SELECT COALESCE(
          pg_catalog.string_agg((a.value->>'symbology') || ':' || (a.value->>'barcode'), ';' ORDER BY a.ordinality),
          ''
        )
        INTO v_sec_projection
        FROM pg_catalog.jsonb_array_elements(v_sec_all) WITH ORDINALITY AS a(value, ordinality)
        WHERE pg_catalog.strpos(a.value->>'barcode', ';') = 0;

        IF COALESCE(v_secondary_raw, '') IS DISTINCT FROM v_sec_projection THEN
          v_has_hard_error := TRUE;
          v_errors := v_errors || pg_catalog.jsonb_build_array(
            private.make_import_error(
              'SECONDARY_BARCODES_PROJECTION_MISMATCH',
              'importExport.rowErrors.secondaryBarcodesProjectionMismatch',
              'secondary_barcodes',
              pg_catalog.jsonb_build_object('expected', v_sec_projection),
              'validation'
            )
          );
        END IF;

        -- 11c. Entry-level checks. Payloads are taken EXACTLY as written: an empty payload or
        --      one with surrounding spaces is rejected, never trimmed.
        FOR v_sec_rec IN
          SELECT a.value->>'symbology' AS sym, a.value->>'barcode' AS bc
          FROM pg_catalog.jsonb_array_elements(v_sec_all) WITH ORDINALITY AS a(value, ordinality)
          ORDER BY a.ordinality
        LOOP
          IF v_sec_rec.sym NOT IN ('EAN_13', 'EAN_8', 'UPC_A', 'UPC_E', 'EAN_UPC', 'CODE_128', 'UNKNOWN') THEN
            v_has_hard_error := TRUE;
            v_errors := v_errors || pg_catalog.jsonb_build_array(
              private.make_import_error(
                'INVALID_BARCODE_SYMBOLOGY',
                'importExport.rowErrors.invalidBarcodeSymbology',
                'secondary_barcodes_json',
                pg_catalog.jsonb_build_object('value', v_sec_rec.sym),
                'validation'
              )
            );
          ELSIF pg_catalog.char_length(v_sec_rec.bc) = 0
             OR v_sec_rec.bc <> pg_catalog.btrim(v_sec_rec.bc)
             OR v_sec_rec.bc ~ '[[:cntrl:]]' THEN
            v_has_hard_error := TRUE;
            v_errors := v_errors || pg_catalog.jsonb_build_array(
              private.make_import_error(
                'INVALID_BARCODE',
                'importExport.rowErrors.invalidBarcode',
                'secondary_barcodes_json',
                pg_catalog.jsonb_build_object('barcode', v_sec_rec.bc, 'symbology', v_sec_rec.sym),
                'validation'
              )
            );
          ELSE
            v_sec_entries := v_sec_entries || pg_catalog.jsonb_build_array(
              pg_catalog.jsonb_build_object('symbology', v_sec_rec.sym, 'barcode', v_sec_rec.bc)
            );
          END IF;
        END LOOP;
      END IF;

    ELSIF v_secondary_raw IS NOT NULL AND pg_catalog.btrim(v_secondary_raw) <> '' THEN
      -- 11d. Legacy mode (unchanged Phase 4C tokenization)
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
          v_sec_entries := v_sec_entries || pg_catalog.jsonb_build_array(
            pg_catalog.jsonb_build_object('symbology', v_sec_sym, 'barcode', v_sec_val)
          );
        END LOOP;
      END IF;
    END IF;

    -- 11e. Shared Phase 3 identity checks, in entry order (identical for both modes).
    FOR v_sec_rec IN
      SELECT a.value->>'symbology' AS sym, a.value->>'barcode' AS bc
      FROM pg_catalog.jsonb_array_elements(v_sec_entries) WITH ORDINALITY AS a(value, ordinality)
      ORDER BY a.ordinality
    LOOP
      v_sec_sym := v_sec_rec.sym;
      v_sec_val := v_sec_rec.bc;
      BEGIN
        v_canonical_key := private.compute_barcode_canonical_key(v_sec_val, v_sec_sym);
      EXCEPTION WHEN OTHERS THEN
        v_canonical_key := NULL;
        v_has_hard_error := TRUE;
        v_errors := v_errors || pg_catalog.jsonb_build_array(
          private.make_import_error(
            'INVALID_BARCODE',
            'importExport.rowErrors.invalidBarcode',
            v_sec_field,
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
              v_sec_field,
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
              v_sec_field,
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
              v_sec_field,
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
                v_sec_field,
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
                v_sec_field,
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
