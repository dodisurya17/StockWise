-- =============================================================================
-- pgTAP Suite 15: M4 Phase 4C Products Import Validation & Commit Workers
-- =============================================================================

BEGIN;

SELECT plan(52);

-- -----------------------------------------------------------------------------
-- 1. Least-privilege grants preserved (authenticated ONLY; NO service_role/anon/PUBLIC)
-- -----------------------------------------------------------------------------
SELECT is(
  has_function_privilege('authenticated', 'public.rpc_finalize_import_validation(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.rpc_finalize_import_validation(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.rpc_finalize_import_validation(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.rpc_finalize_import_validation(uuid)', 'EXECUTE'),
  true,
  'rpc_finalize_import_validation remains authenticated-only after Phase 4C replacement'
);

SELECT is(
  has_function_privilege('authenticated', 'public.rpc_commit_import_chunk(uuid,uuid,integer,integer)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.rpc_commit_import_chunk(uuid,uuid,integer,integer)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.rpc_commit_import_chunk(uuid,uuid,integer,integer)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.rpc_commit_import_chunk(uuid,uuid,integer,integer)', 'EXECUTE'),
  true,
  'rpc_commit_import_chunk remains authenticated-only after Phase 4C replacement'
);

SELECT is(
  has_function_privilege('authenticated', 'private.validate_products_import_job(uuid,public.import_jobs)', 'EXECUTE')
  OR has_function_privilege('authenticated', 'private.commit_products_import_chunk(uuid,public.import_jobs,integer,integer)', 'EXECUTE')
  OR has_function_privilege('service_role', 'private.validate_products_import_job(uuid,public.import_jobs)', 'EXECUTE'),
  false,
  'Internal Phase 4C private worker functions are not directly executable by API roles'
);

-- -----------------------------------------------------------------------------
-- 2. Seed Owner, non-Owner, categories, units, existing product & barcodes
-- -----------------------------------------------------------------------------
INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('c1000000-0000-4000-8000-000000000001', 'owner-4c@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('c1000000-0000-4000-8000-000000000002', 'other-4c@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now());

INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
VALUES ('c1000000-0000-4000-8000-000000000001', 'Owner 4C', 'owner', 'id');

INSERT INTO public.categories (id, name, is_active)
VALUES
  ('c2000000-0000-4000-8000-000000000001', 'Minuman', true),
  ('c2000000-0000-4000-8000-000000000002', 'Arsip Kategori', false);

INSERT INTO public.units (id, name, code, symbol, dimension, allows_decimal, is_active)
VALUES
  ('c3000000-0000-4000-8000-000000000001', 'Unit Amb A', 'amb_4c', 'a4c', 'count', false, true),
  ('c3000000-0000-4000-8000-000000000002', 'amb_4c', 'u_amb_b', 'b4c', 'count', false, true),
  ('c3000000-0000-4000-8000-000000000003', 'Unit Mati', 'dead_u', 'du', 'count', false, false);

INSERT INTO public.products (id, sku, name, category_id, base_unit_id, purchase_price, selling_price, min_stock_level, tracks_expiry, is_active)
VALUES (
  'c4000000-0000-4000-8000-000000000001',
  'EXIST-001',
  'Produk Lama Asli',
  'c2000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000101',
  5000,
  7500,
  5,
  false,
  true
);

-- Existing EAN-13 (0123456789012 -> check digit: 0+3+2+9+4+15+6+21+8+27+0+3 = 98 -> check 2; valid EAN-13 = 0123456789012? Let's verify:
-- 0*1 + 1*3 + 2*1 + 3*3 + 4*1 + 5*3 + 6*1 + 7*3 + 8*1 + 9*3 + 0*1 + 1*3 = 0+3+2+9+4+15+6+21+8+27+0+3 = 98 -> (10-8)%10 = 2! YES!)
-- Also UPC-A 123456789012 has canonical key GTIN13:0123456789012 (SAME GTIN identity!)
INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
VALUES
  ('c4000000-0000-4000-8000-000000000001', '0123456789012', 'EAN_13', true),
  ('c4000000-0000-4000-8000-000000000001', '0899123456784', 'UNKNOWN', false);

CREATE TEMP TABLE _s15 (
  job_reject  UUID,
  job_skip    UUID,
  job_race    UUID,
  job_os      UUID,
  lease_r     UUID,
  lease_s     UUID,
  lease_race  UUID
) ON COMMIT DROP;
GRANT ALL ON _s15 TO authenticated;
INSERT INTO _s15 DEFAULT VALUES;

-- Enable import_export as Owner
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"c1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT lives_ok($$SELECT public.rpc_set_feature_enabled('import_export', true)$$, 'Owner enables import_export');

-- -----------------------------------------------------------------------------
-- 3. Authorization & Feature-Disabled & Maintenance gates
-- -----------------------------------------------------------------------------
SELECT set_config('request.jwt.claims', '{"sub":"c1000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
SELECT throws_ok(
  $$SELECT public.rpc_finalize_import_validation(gen_random_uuid())$$,
  '42501', NULL,
  'Non-Owner is rejected by rpc_finalize_import_validation'
);
SELECT throws_ok(
  $$SELECT public.rpc_commit_import_chunk(gen_random_uuid(), gen_random_uuid(), 25, 100)$$,
  '42501', NULL,
  'Non-Owner is rejected by rpc_commit_import_chunk'
);

-- Switch back to Owner
SELECT set_config('request.jwt.claims', '{"sub":"c1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- Verify Opening Stock validation is wired in Phase 4D and rejects incomplete row deterministically
UPDATE _s15 SET job_os = (
  public.rpc_create_import_job('opening_stock', 'csv', 'os.csv', 200, 'reject', gen_random_uuid())->>'job_id'
)::uuid;
SELECT lives_ok($$SELECT public.rpc_mark_import_source_verified((SELECT job_os FROM _s15), 200, repeat('1', 64))$$, 'Verify opening_stock job');
SELECT lives_ok($$SELECT public.rpc_stage_import_rows((SELECT job_os FROM _s15), '[{"row_number":1,"raw_payload":{"sku":"EXIST-001"}}]'::jsonb)$$, 'Stage opening_stock row');
SELECT is(
  (public.rpc_finalize_import_validation((SELECT job_os FROM _s15))->>'invalid_rows')::integer,
  1,
  'Opening Stock validation marks incomplete staged row as invalid (Phase 4D wired)'
);
SELECT lives_ok($$SELECT public.rpc_cancel_or_finalize_import_job((SELECT job_os FROM _s15), 'cleanup')$$, 'Cancel opening_stock job');

-- -----------------------------------------------------------------------------
-- 4. Products Import — Comprehensive Validation & Commit (duplicate_policy = 'reject')
-- -----------------------------------------------------------------------------
UPDATE _s15 SET job_reject = (
  public.rpc_create_import_job('products', 'csv', 'products-reject.csv', 4096, 'reject', gen_random_uuid())->>'job_id'
)::uuid;

SELECT lives_ok($$SELECT public.rpc_mark_import_source_verified((SELECT job_reject FROM _s15), 4096, repeat('2', 64))$$, 'Verify job_reject');

-- Stage 14 test rows covering valid, numeric precision, barcodes (primary+secondary, leading zeros, exact case), and every error class:
--   Row 1: Valid product + EAN_13 + secondary CODE_128 (case sensitive) + active category + decimal prices
--   Row 2: Valid product with blank barcode_symbology -> MUST stay UNKNOWN (never inferred!) + leading zeros
--   Row 3: Valid product with explicit name length = 180 chars
--   Row 4: INVALID — product_name length = 181 chars (PRODUCT_NAME_TOO_LONG)
--   Row 5: INVALID — duplicate existing SKU case-insensitive ('exist-001') under policy='reject'
--   Row 6: INVALID — intra-file duplicate SKU matching Row 1 ('new-001')
--   Row 7: INVALID — missing category ('Tidak Ada') -> must NOT create category
--   Row 8: INVALID — inactive category ('Arsip Kategori')
--   Row 9: INVALID — ambiguous unit ('amb_4c')
--   Row 10: INVALID — conflicting base_unit_code ('pcs') vs base_unit_name ('Kilogram')
--   Row 11: INVALID — inactive unit ('dead_u')
--   Row 12: INVALID — UPC_A '123456789012' collides with existing EAN_13 '0123456789012' via GTIN13 canonical key!
--   Row 13: INVALID — legacy untyped alias conflict ('899123456784' -> aliases '0899123456784' UNKNOWN on EXIST-001)
--   Row 14: INVALID — formula cell ('=SUM(1,2)') + bad EAN_13 check digit + invalid tracks_expiry
SELECT lives_ok(
  $$SELECT public.rpc_stage_import_rows(
      (SELECT job_reject FROM _s15),
      jsonb_build_array(
        jsonb_build_object('row_number', 1, 'raw_payload', jsonb_build_object(
          'product_name', 'Kopi Arabika 250g', 'sku', '  NEW-001  ', 'base_unit', 'pcs',
          'category', 'minuman', 'description', 'Biji kopi pilihan',
          'purchase_price', '45000.2500', 'selling_price', '62500.50', 'minimum_stock', '10.0000',
          'tracks_expiry', 'true', 'barcode', '8991234567891', 'barcode_symbology', 'EAN_13',
          'secondary_barcodes', 'CODE_128:StockWiseCase01;00998877'
        )),
        jsonb_build_object('row_number', 2, 'raw_payload', jsonb_build_object(
          'product_name', 'Teh Celup', 'sku', 'NEW-002', 'base_unit', 'Kilogram',
          'minimum_stock', '2.5', 'tracks_expiry', 'no',
          'barcode', '0012345678905', 'barcode_symbology', ''
        )),
        jsonb_build_object('row_number', 3, 'raw_payload', jsonb_build_object(
          'product_name', repeat('A', 180), 'sku', 'NEW-003', 'base_unit', 'pcs',
          'minimum_stock', '0', 'tracks_expiry', 'false'
        )),
        jsonb_build_object('row_number', 4, 'raw_payload', jsonb_build_object(
          'product_name', repeat('B', 181), 'sku', 'BAD-NAME-181', 'base_unit', 'pcs',
          'minimum_stock', '0', 'tracks_expiry', 'false'
        )),
        jsonb_build_object('row_number', 5, 'raw_payload', jsonb_build_object(
          'product_name', 'Coba Timpa', 'sku', 'exist-001', 'base_unit', 'pcs',
          'minimum_stock', '1', 'tracks_expiry', 'false'
        )),
        jsonb_build_object('row_number', 6, 'raw_payload', jsonb_build_object(
          'product_name', 'Duplikat File', 'sku', 'new-001', 'base_unit', 'pcs',
          'minimum_stock', '1', 'tracks_expiry', 'false'
        )),
        jsonb_build_object('row_number', 7, 'raw_payload', jsonb_build_object(
          'product_name', 'Kat Hilang', 'sku', 'BAD-CAT-1', 'base_unit', 'pcs',
          'category', 'Kategori Baru Fiktif', 'minimum_stock', '1', 'tracks_expiry', 'false'
        )),
        jsonb_build_object('row_number', 8, 'raw_payload', jsonb_build_object(
          'product_name', 'Kat Nonaktif', 'sku', 'BAD-CAT-2', 'base_unit', 'pcs',
          'category', 'Arsip Kategori', 'minimum_stock', '1', 'tracks_expiry', 'false'
        )),
        jsonb_build_object('row_number', 9, 'raw_payload', jsonb_build_object(
          'product_name', 'Unit Ambigu', 'sku', 'BAD-U-1', 'base_unit', 'amb_4c',
          'minimum_stock', '1', 'tracks_expiry', 'false'
        )),
        jsonb_build_object('row_number', 10, 'raw_payload', jsonb_build_object(
          'product_name', 'Unit Konflik', 'sku', 'BAD-U-2', 'base_unit', '',
          'base_unit_code', 'pcs', 'base_unit_name', 'Kilogram',
          'minimum_stock', '1', 'tracks_expiry', 'false'
        )),
        jsonb_build_object('row_number', 11, 'raw_payload', jsonb_build_object(
          'product_name', 'Unit Mati', 'sku', 'BAD-U-3', 'base_unit', 'dead_u',
          'minimum_stock', '1', 'tracks_expiry', 'false'
        )),
        jsonb_build_object('row_number', 12, 'raw_payload', jsonb_build_object(
          'product_name', 'GTIN Duplikat', 'sku', 'BAD-BC-GTIN', 'base_unit', 'pcs',
          'minimum_stock', '1', 'tracks_expiry', 'false',
          'barcode', '123456789012', 'barcode_symbology', 'UPC_A'
        )),
        jsonb_build_object('row_number', 13, 'raw_payload', jsonb_build_object(
          'product_name', 'Legacy Alias', 'sku', 'BAD-BC-LEG', 'base_unit', 'pcs',
          'minimum_stock', '1', 'tracks_expiry', 'false',
          'barcode', '899123456784', 'barcode_symbology', 'UPC_A'
        )),
        jsonb_build_object('row_number', 14, 'raw_payload', jsonb_build_object(
          'product_name', '=SUM(1,2)', 'sku', 'BAD-FORMULA', 'base_unit', 'pcs',
          'minimum_stock', '-5', 'tracks_expiry', 'maybe',
          'barcode', '8991234567890', 'barcode_symbology', 'EAN_13'
        ))
      )
    )$$,
  'Stage 14 product rows into job_reject'
);

-- Validate job_reject
WITH val AS (
  SELECT public.rpc_finalize_import_validation((SELECT job_reject FROM _s15)) AS res
)
SELECT is(
  (SELECT (res->>'valid_rows')::integer FROM val) || ':' || (SELECT (res->>'invalid_rows')::integer FROM val) || ':' || (SELECT (res->>'creatable_rows')::integer FROM val),
  '3:11:3',
  'Validation classifies exactly 3 valid creatable rows and 11 invalid rows'
);

-- Idempotent replay of validation returns same counts without mutating immutable rows
SELECT is(
  (public.rpc_finalize_import_validation((SELECT job_reject FROM _s15))->>'idempotent_replay')::boolean,
  true,
  'rpc_finalize_import_validation replays idempotently after validated_at is set'
);

-- Verify structured error codes recorded on key invalid rows via rpc_get_import_job_errors
WITH errs AS (
  SELECT jsonb_array_elements(
    public.rpc_get_import_job_errors((SELECT job_reject FROM _s15), 0, 50, ARRAY['invalid']::text[])->'rows'
  ) AS r
)
SELECT is(
  (SELECT r->'errors'->0->>'code' FROM errs WHERE (r->>'row_number')::integer = 4),
  'PRODUCT_NAME_TOO_LONG',
  'Row 4 records structured code PRODUCT_NAME_TOO_LONG'
);

WITH errs AS (
  SELECT jsonb_array_elements(
    public.rpc_get_import_job_errors((SELECT job_reject FROM _s15), 0, 50, ARRAY['invalid']::text[])->'rows'
  ) AS r
)
SELECT is(
  (SELECT r->'errors'->0->>'code' FROM errs WHERE (r->>'row_number')::integer = 5),
  'DUPLICATE_SKU_EXISTING',
  'Row 5 records structured code DUPLICATE_SKU_EXISTING'
);

WITH errs AS (
  SELECT jsonb_array_elements(
    public.rpc_get_import_job_errors((SELECT job_reject FROM _s15), 0, 50, ARRAY['invalid']::text[])->'rows'
  ) AS r
)
SELECT is(
  (SELECT r->'errors'->0->>'code' FROM errs WHERE (r->>'row_number')::integer = 6),
  'DUPLICATE_SKU_IN_FILE',
  'Row 6 records structured code DUPLICATE_SKU_IN_FILE'
);

WITH errs AS (
  SELECT jsonb_array_elements(
    public.rpc_get_import_job_errors((SELECT job_reject FROM _s15), 0, 50, ARRAY['invalid']::text[])->'rows'
  ) AS r
)
SELECT is(
  (SELECT r->'errors'->0->>'code' FROM errs WHERE (r->>'row_number')::integer = 7),
  'CATEGORY_NOT_FOUND',
  'Row 7 records structured code CATEGORY_NOT_FOUND'
);

WITH errs AS (
  SELECT jsonb_array_elements(
    public.rpc_get_import_job_errors((SELECT job_reject FROM _s15), 0, 50, ARRAY['invalid']::text[])->'rows'
  ) AS r
)
SELECT is(
  (SELECT r->'errors'->0->>'code' FROM errs WHERE (r->>'row_number')::integer = 8),
  'CATEGORY_INACTIVE',
  'Row 8 records structured code CATEGORY_INACTIVE'
);

WITH errs AS (
  SELECT jsonb_array_elements(
    public.rpc_get_import_job_errors((SELECT job_reject FROM _s15), 0, 50, ARRAY['invalid']::text[])->'rows'
  ) AS r
)
SELECT is(
  (SELECT r->'errors'->0->>'code' FROM errs WHERE (r->>'row_number')::integer = 9),
  'AMBIGUOUS_UNIT_REFERENCE',
  'Row 9 records structured code AMBIGUOUS_UNIT_REFERENCE'
);

WITH errs AS (
  SELECT jsonb_array_elements(
    public.rpc_get_import_job_errors((SELECT job_reject FROM _s15), 0, 50, ARRAY['invalid']::text[])->'rows'
  ) AS r
)
SELECT is(
  (SELECT r->'errors'->0->>'code' FROM errs WHERE (r->>'row_number')::integer = 10),
  'AMBIGUOUS_UNIT_REFERENCE',
  'Row 10 records structured code AMBIGUOUS_UNIT_REFERENCE for conflicting code vs name'
);

WITH errs AS (
  SELECT jsonb_array_elements(
    public.rpc_get_import_job_errors((SELECT job_reject FROM _s15), 0, 50, ARRAY['invalid']::text[])->'rows'
  ) AS r
)
SELECT is(
  (SELECT r->'errors'->0->>'code' FROM errs WHERE (r->>'row_number')::integer = 11),
  'UNIT_INACTIVE',
  'Row 11 records structured code UNIT_INACTIVE'
);

WITH errs AS (
  SELECT jsonb_array_elements(
    public.rpc_get_import_job_errors((SELECT job_reject FROM _s15), 0, 50, ARRAY['invalid']::text[])->'rows'
  ) AS r
)
SELECT is(
  (SELECT r->'errors'->0->>'code' FROM errs WHERE (r->>'row_number')::integer = 12),
  'DUPLICATE_BARCODE_EXISTING',
  'Row 12 detects GTIN-13 equivalence duplicate (UPC-A 123456789012 vs EAN-13 0123456789012)'
);

WITH errs AS (
  SELECT jsonb_array_elements(
    public.rpc_get_import_job_errors((SELECT job_reject FROM _s15), 0, 50, ARRAY['invalid']::text[])->'rows'
  ) AS r
)
SELECT is(
  (SELECT r->'errors'->0->>'code' FROM errs WHERE (r->>'row_number')::integer = 13),
  'BARCODE_LEGACY_CONFLICT',
  'Row 13 detects Phase 3 legacy untyped barcode alias conflict'
);

-- Start lease & commit in bounded chunks of max_groups=2 (2 chunks needed for 3 valid rows)
UPDATE _s15 SET lease_r = (
  public.rpc_start_import_processing((SELECT job_reject FROM _s15), 120)->>'lease_token'
)::uuid;

-- Stale/wrong lease token rejected
SELECT throws_ok(
  $$SELECT public.rpc_commit_import_chunk((SELECT job_reject FROM _s15), gen_random_uuid(), 2, 100)$$,
  '23514', NULL,
  'rpc_commit_import_chunk rejects wrong lease token'
);

-- Chunk 1: commits rows 1 & 2 (2 of 3)
WITH c1 AS (
  SELECT public.rpc_commit_import_chunk((SELECT job_reject FROM _s15), (SELECT lease_r FROM _s15), 2, 100) AS res
)
SELECT is(
  (SELECT (res->>'chunk_succeeded')::integer FROM c1) || ':' || (SELECT (res->>'remaining_valid_rows')::integer FROM c1) || ':' || (SELECT (res->>'done')::boolean FROM c1),
  '2:1:false',
  'Chunk 1 commits 2 products atomically with 1 valid row remaining'
);

-- Chunk 2: commits row 3 and completes job as completed_with_errors (3 succeeded, 11 invalid)
WITH c2 AS (
  SELECT public.rpc_commit_import_chunk((SELECT job_reject FROM _s15), (SELECT lease_r FROM _s15), 2, 100) AS res
)
SELECT is(
  (SELECT (res->>'chunk_succeeded')::integer FROM c2) || ':' || (SELECT (res->>'status') FROM c2) || ':' || (SELECT (res->>'done')::boolean FROM c2),
  '1:completed_with_errors:true',
  'Chunk 2 commits remaining product and transitions job to completed_with_errors'
);

-- Verify created products, exact NUMERIC(18,4) values, primary & secondary barcodes, leading zeros, exact case, UNKNOWN symbology
SELECT is(
  (SELECT purchase_price::text || ':' || selling_price::text || ':' || min_stock_level::text || ':' || tracks_expiry::text
   FROM public.products WHERE sku = 'NEW-001'),
  '45000.2500:62500.5000:10.0000:true',
  'Product NEW-001 preserves exact PostgreSQL NUMERIC(18,4) values and tracks_expiry'
);

SELECT is(
  (SELECT count(*)::integer FROM public.product_barcodes pb JOIN public.products p ON p.id = pb.product_id WHERE p.sku = 'NEW-001'),
  3,
  'Product NEW-001 persists primary EAN-13 plus 2 secondary barcodes (CODE_128 + UNKNOWN)'
);

SELECT is(
  (SELECT pb.barcode || ':' || pb.symbology || ':' || pb.canonical_key
   FROM public.product_barcodes pb JOIN public.products p ON p.id = pb.product_id
   WHERE p.sku = 'NEW-001' AND pb.symbology = 'CODE_128'),
  'StockWiseCase01:CODE_128:CODE_128:StockWiseCase01',
  'Secondary CODE_128 barcode preserves exact case and canonical identity'
);

SELECT is(
  (SELECT pb.barcode || ':' || pb.symbology || ':' || pb.canonical_key
   FROM public.product_barcodes pb JOIN public.products p ON p.id = pb.product_id
   WHERE p.sku = 'NEW-002'),
  '0012345678905:UNKNOWN:UNKNOWN:0012345678905',
  'Blank barcode_symbology persists strictly as UNKNOWN with leading zeros preserved (never inferred)'
);

SELECT is(
  (SELECT name FROM public.products WHERE sku = 'EXIST-001'),
  'Produk Lama Asli',
  'Existing product EXIST-001 is NEVER overwritten by Products Import'
);

SELECT is(
  (SELECT count(*)::integer FROM public.categories WHERE lower(btrim(name)) = 'kategori baru fiktif'),
  0,
  'Products Import NEVER silently creates missing categories'
);

SELECT is(
  (SELECT count(*)::integer FROM (
    SELECT jsonb_array_elements(
      public.rpc_get_import_job_errors((SELECT job_reject FROM _s15), 0, 10, ARRAY['processed']::text[])->'rows'
    ) AS r
  ) s WHERE (r->>'created_product_id') IS NOT NULL),
  3,
  'All 3 committed rows record created_product_id provenance'
);

-- Zero stock movements and zero inventory balances touched by Products Import
SELECT is(
  (SELECT count(*)::integer FROM public.stock_movements) + (SELECT count(*)::integer FROM public.inventory_balances),
  0,
  'Products Import creates ZERO stock_movements and ZERO inventory_balances rows'
);

SELECT is(
  (public.rpc_reconcile_inventory_balance()->>'is_consistent')::boolean,
  true,
  'Inventory reconciliation remains consistent after Products Import'
);

-- -----------------------------------------------------------------------------
-- 5. Products Import — duplicate_policy = 'skip' (existing + in-file duplicates skipped cleanly)
-- -----------------------------------------------------------------------------
UPDATE _s15 SET job_skip = (
  public.rpc_create_import_job('products', 'csv', 'products-skip.csv', 1024, 'skip', gen_random_uuid())->>'job_id'
)::uuid;

SELECT lives_ok($$SELECT public.rpc_mark_import_source_verified((SELECT job_skip FROM _s15), 1024, repeat('3', 64))$$, 'Verify job_skip');

SELECT lives_ok(
  $$SELECT public.rpc_stage_import_rows(
      (SELECT job_skip FROM _s15),
      jsonb_build_array(
        jsonb_build_object('row_number', 1, 'raw_payload', jsonb_build_object(
          'product_name', 'Skip Existing', 'sku', 'EXIST-001', 'base_unit', 'pcs',
          'minimum_stock', '1', 'tracks_expiry', 'false'
        )),
        jsonb_build_object('row_number', 2, 'raw_payload', jsonb_build_object(
          'product_name', 'Baru Skip Flow', 'sku', 'SKIP-NEW-1', 'base_unit', 'pcs',
          'minimum_stock', '3', 'tracks_expiry', 'false'
        )),
        jsonb_build_object('row_number', 3, 'raw_payload', jsonb_build_object(
          'product_name', 'Duplikat In-File', 'sku', 'skip-new-1', 'base_unit', 'pcs',
          'minimum_stock', '4', 'tracks_expiry', 'false'
        ))
      )
    )$$,
  'Stage 3 rows into job_skip'
);

WITH val_s AS (
  SELECT public.rpc_finalize_import_validation((SELECT job_skip FROM _s15)) AS res
)
SELECT is(
  (SELECT (res->>'creatable_rows')::integer FROM val_s) || ':' || (SELECT (res->>'duplicate_skip_rows')::integer FROM val_s) || ':' || (SELECT (res->>'invalid_rows')::integer FROM val_s),
  '1:2:0',
  'Skip policy classifies 1 creatable row, 2 duplicate-to-skip rows, and 0 invalid rows'
);

SELECT is(
  (SELECT processed_rows FROM public.import_jobs WHERE id = (SELECT job_skip FROM _s15)),
  0,
  'Validation under skip policy keeps processed_rows = 0 prior to commit'
);

UPDATE _s15 SET lease_s = (
  public.rpc_start_import_processing((SELECT job_skip FROM _s15), 120)->>'lease_token'
)::uuid;

WITH cs AS (
  SELECT public.rpc_commit_import_chunk((SELECT job_skip FROM _s15), (SELECT lease_s FROM _s15), 25, 100) AS res
)
SELECT is(
  (SELECT (res->>'status') FROM cs) || ':' || (SELECT (res->>'succeeded_rows')::integer FROM cs) || ':' || (SELECT (res->>'skipped_rows')::integer FROM cs) || ':' || (SELECT (res->>'failed_rows')::integer FROM cs),
  'completed:1:2:0',
  'Skip policy commit creates 1 product, skips 2 duplicates, and marks job completed'
);

SELECT is(
  (SELECT name FROM public.products WHERE sku = 'SKIP-NEW-1'),
  'Baru Skip Flow',
  'First row (row 2) wins deterministically over intra-file duplicate row 3'
);

-- -----------------------------------------------------------------------------
-- 6. Commit-time concurrent conflict isolation (savepoint rollback leaves zero orphaned products)
-- -----------------------------------------------------------------------------
UPDATE _s15 SET job_race = (
  public.rpc_create_import_job('products', 'csv', 'products-race.csv', 1024, 'reject', gen_random_uuid())->>'job_id'
)::uuid;

SELECT lives_ok($$SELECT public.rpc_mark_import_source_verified((SELECT job_race FROM _s15), 1024, repeat('4', 64))$$, 'Verify job_race');

SELECT lives_ok(
  $$SELECT public.rpc_stage_import_rows(
      (SELECT job_race FROM _s15),
      jsonb_build_array(
        jsonb_build_object('row_number', 1, 'raw_payload', jsonb_build_object(
          'product_name', 'Race Conflict Barcode', 'sku', 'RACE-BC-FAIL', 'base_unit', 'pcs',
          'minimum_stock', '1', 'tracks_expiry', 'false',
          'barcode', 'RACE-CODE-128', 'barcode_symbology', 'CODE_128'
        )),
        jsonb_build_object('row_number', 2, 'raw_payload', jsonb_build_object(
          'product_name', 'Race Healthy Sibling', 'sku', 'RACE-GOOD-2', 'base_unit', 'pcs',
          'minimum_stock', '2', 'tracks_expiry', 'false'
        ))
      )
    )$$,
  'Stage 2 rows into job_race'
);

SELECT is(
  (public.rpc_finalize_import_validation((SELECT job_race FROM _s15))->>'creatable_rows')::integer,
  2,
  'Both rows initially pass validation before concurrent conflict'
);

-- Simulate another session inserting barcode 'RACE-CODE-128' between validation and commit!
RESET ROLE;
INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
VALUES ('c4000000-0000-4000-8000-000000000001', 'RACE-CODE-128', 'CODE_128', false);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"c1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

UPDATE _s15 SET lease_race = (
  public.rpc_start_import_processing((SELECT job_race FROM _s15), 120)->>'lease_token'
)::uuid;

WITH cr AS (
  SELECT public.rpc_commit_import_chunk((SELECT job_race FROM _s15), (SELECT lease_race FROM _s15), 25, 100) AS res
)
SELECT is(
  (SELECT (res->>'status') FROM cr) || ':' || (SELECT (res->>'succeeded_rows')::integer FROM cr) || ':' || (SELECT (res->>'failed_rows')::integer FROM cr),
  'completed_with_errors:1:1',
  'Commit isolates concurrent barcode failure on row 1 without aborting sibling row 2'
);

SELECT is(
  (SELECT count(*)::integer FROM public.products WHERE sku = 'RACE-BC-FAIL'),
  0,
  'Savepoint rollback prevents orphaned product RACE-BC-FAIL when barcode insert conflicts'
);

SELECT is(
  (SELECT count(*)::integer FROM public.products WHERE sku = 'RACE-GOOD-2'),
  1,
  'Sibling product RACE-GOOD-2 commits cleanly in the same chunk'
);

-- -----------------------------------------------------------------------------
-- 7. Feature disabled & Maintenance active block Phase 4C RPCs
-- -----------------------------------------------------------------------------
RESET ROLE;
UPDATE public.feature_flags SET enabled = false WHERE feature_key = 'import_export';

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"c1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT throws_ok(
  $$SELECT public.rpc_finalize_import_validation((SELECT job_reject FROM _s15))$$,
  '23514', NULL,
  'rpc_finalize_import_validation rejects when import_export is disabled'
);

SELECT throws_ok(
  $$SELECT public.rpc_commit_import_chunk((SELECT job_reject FROM _s15), gen_random_uuid(), 25, 100)$$,
  '23514', NULL,
  'rpc_commit_import_chunk rejects when import_export is disabled'
);

-- Activate maintenance mode -> blocked with 55P03
RESET ROLE;
UPDATE public.feature_flags SET enabled = true WHERE feature_key = 'import_export';
UPDATE private.system_operations
SET
  state            = 'active',
  operation_id     = gen_random_uuid(),
  operation_type   = 'backup',
  owner_id         = 'c1000000-0000-4000-8000-000000000001',
  fencing_token    = fencing_token + 1,
  started_at       = now(),
  heartbeat_at     = now(),
  lease_expires_at = now() + interval '5 minutes'
WHERE id = 1;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"c1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT throws_ok(
  $$SELECT public.rpc_finalize_import_validation((SELECT job_reject FROM _s15))$$,
  '55P03', NULL,
  'rpc_finalize_import_validation respects maintenance gate (55P03)'
);

SELECT throws_ok(
  $$SELECT public.rpc_commit_import_chunk((SELECT job_reject FROM _s15), gen_random_uuid(), 25, 100)$$,
  '55P03', NULL,
  'rpc_commit_import_chunk respects maintenance gate (55P03)'
);

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
