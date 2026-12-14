-- =============================================================================
-- pgTAP Suite 18: M4 Phase 4E extension — Products Import `secondary_barcodes_json`
-- (migration 20261214000140) and its round trip with the Products export.
-- Covers:
--   1. Shape: the re-declared validator keeps SECURITY DEFINER, pinned search_path
--      and stays non-executable by API roles.
--   2. Backward compatibility: rows WITHOUT the column, or with a blank cell, keep
--      the exact Phase 4C legacy parsing (UNKNOWN default, explicit prefixes).
--   3. JSON mode: exact payloads (`;`, `:`, leading zeros, case, quotes,
--      backslashes, inner spaces), strict structure (malformed, not an array,
--      extra/duplicate keys, non-string values), invalid symbology, empty /
--      untrimmed payloads, exact legacy projection (order, `;` entries, absent
--      column), and the SAME Phase 3 identity checks (in-row, primary, existing,
--      in-file, GTIN canonical identity, legacy UNKNOWN alias, check digits).
--   4. Primary barcode behaviour unchanged.
--   5. Export -> import round trip at the database level: identical barcode
--      identity sets (symbology, payload, canonical key, primary flag).
-- =============================================================================

BEGIN;

SELECT plan(46);

-- -----------------------------------------------------------------------------
-- 1. Shape
-- -----------------------------------------------------------------------------
SELECT is(
  (SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=""']
   FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'private' AND p.proname = 'validate_products_import_job'),
  true,
  'validate_products_import_job stays SECURITY DEFINER with an empty search_path'
);
SELECT is(
  has_function_privilege('authenticated', 'private.validate_products_import_job(uuid,public.import_jobs)', 'EXECUTE')
  OR has_function_privilege('anon', 'private.validate_products_import_job(uuid,public.import_jobs)', 'EXECUTE')
  OR has_function_privilege('service_role', 'private.validate_products_import_job(uuid,public.import_jobs)', 'EXECUTE'),
  false,
  'validate_products_import_job is still not directly executable by API roles'
);

-- -----------------------------------------------------------------------------
-- 2. Seed Owner and existing barcodes
-- -----------------------------------------------------------------------------
INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES ('d8000000-0000-4000-8000-000000000001', 'owner-18@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now());
INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
VALUES ('d8000000-0000-4000-8000-000000000001', 'Owner 18', 'owner', 'id');

INSERT INTO public.products (id, sku, name, base_unit_id, min_stock_level, tracks_expiry, is_active)
VALUES ('d8100000-0000-4000-8000-000000000001', 'J18-EXIST', 'Existing 18', '00000000-0000-4000-8000-000000000101', 0, false, true);
INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary) VALUES
  ('d8100000-0000-4000-8000-000000000001', 'Exist;18', 'CODE_128', true),
  ('d8100000-0000-4000-8000-000000000001', '0123456789012', 'EAN_13', false),
  ('d8100000-0000-4000-8000-000000000001', '0899123456784', 'UNKNOWN', false);

CREATE TEMP TABLE _s18 (k TEXT PRIMARY KEY, id UUID, v JSONB) ON COMMIT DROP;
GRANT ALL ON _s18 TO authenticated;

-- "code@field" list of one staged row's errors, in recorded order.
CREATE FUNCTION pg_temp.errs18(p_job UUID, p_row INTEGER) RETURNS TEXT
LANGUAGE sql AS $$
  SELECT COALESCE(string_agg((e->>'code') || '@' || (e->>'field'), ',' ORDER BY o), '<none>')
  FROM jsonb_array_elements(public.rpc_get_import_job_errors(p_job, 0, 100, ARRAY['invalid']::text[])->'rows') r,
       jsonb_array_elements(r->'errors') WITH ORDINALITY AS x(e, o)
  WHERE (r->>'row_number')::int = p_row;
$$;

-- Barcode identities of one product: symbology|payload|primary, byte order.
CREATE FUNCTION pg_temp.bcs18(p_sku TEXT) RETURNS TEXT
LANGUAGE sql AS $$
  SELECT COALESCE(string_agg(b.symbology || '|' || b.barcode || '|' || b.is_primary::text, ' ; ' ORDER BY b.barcode COLLATE "C", b.symbology), '<none>')
  FROM public.product_barcodes b JOIN public.products p ON p.id = b.product_id
  WHERE p.sku = p_sku;
$$;

GRANT EXECUTE ON FUNCTION pg_temp.errs18(UUID, INTEGER), pg_temp.bcs18(TEXT) TO authenticated;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"d8000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT lives_ok($$SELECT public.rpc_set_feature_enabled('import_export', true)$$, 'Owner enables import_export');

INSERT INTO _s18 (k, id) VALUES ('job', (
  public.rpc_create_import_job('products', 'csv', 'json18.csv', 8192, 'reject', gen_random_uuid())->>'job_id'
)::uuid);
SELECT lives_ok($$SELECT public.rpc_mark_import_source_verified((SELECT id FROM _s18 WHERE k = 'job'), 8192, repeat('8', 64))$$, 'Verify job');

-- -----------------------------------------------------------------------------
-- 3. Stage rows (base fields valid everywhere; only barcodes vary)
-- -----------------------------------------------------------------------------
CREATE FUNCTION pg_temp.row18(p_n INTEGER, p_extra JSONB) RETURNS JSONB
LANGUAGE sql AS $$
  SELECT jsonb_build_object('row_number', p_n, 'raw_payload',
    jsonb_build_object('product_name', 'Json Row ' || p_n, 'sku', 'J18-' || lpad(p_n::text, 2, '0'),
                       'base_unit', 'pcs', 'minimum_stock', '0', 'tracks_expiry', 'false') || p_extra);
$$;
GRANT EXECUTE ON FUNCTION pg_temp.row18(INTEGER, JSONB) TO authenticated;

SELECT lives_ok($stage$
SELECT public.rpc_stage_import_rows((SELECT id FROM _s18 WHERE k = 'job'), jsonb_build_array(
  -- 1 valid mixed: ';', ':', leading zeros, exact case, UNKNOWN text with ';' and a space
  pg_temp.row18(1, jsonb_build_object('barcode', '0012345678905', 'barcode_symbology', 'EAN_13',
    'secondary_barcodes_json', '[{"symbology":"CODE_128","barcode":"AB;12"},{"symbology":"UNKNOWN","barcode":"0007:x"},{"symbology":"CODE_128","barcode":"aB:cD"},{"symbology":"UNKNOWN","barcode":"u;v w"},{"symbology":"EAN_8","barcode":"00000000"}]',
    'secondary_barcodes', 'UNKNOWN:0007:x;CODE_128:aB:cD;EAN_8:00000000')),
  -- 2 old file: no JSON key -> Phase 4C legacy parsing
  pg_temp.row18(2, jsonb_build_object('secondary_barcodes', 'CODE_128:Leg-02;00123')),
  -- 3 blank JSON cell -> legacy parsing
  pg_temp.row18(3, jsonb_build_object('secondary_barcodes_json', '   ', 'secondary_barcodes', 'CODE_128:Blank-03')),
  -- 4..8 malformed structure (never a legacy fallback)
  pg_temp.row18(4, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"CODE_128","barcode":"X4"}', 'secondary_barcodes', 'CODE_128:X4')),
  pg_temp.row18(5, jsonb_build_object('secondary_barcodes_json', '{"symbology":"CODE_128","barcode":"X5"}', 'secondary_barcodes', 'CODE_128:X5')),
  pg_temp.row18(6, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"CODE_128","barcode":"X6","is_primary":true}]', 'secondary_barcodes', 'CODE_128:X6')),
  pg_temp.row18(7, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"CODE_128","barcode":7}]', 'secondary_barcodes', 'CODE_128:7')),
  pg_temp.row18(8, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"CODE_128","barcode":"a8","barcode":"b8"}]', 'secondary_barcodes', 'CODE_128:b8')),
  -- 9 symbology not in the set (exact case required)
  pg_temp.row18(9, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"code_128","barcode":"Lc-09"}]', 'secondary_barcodes', 'code_128:Lc-09')),
  -- 10 empty payload, 11 payload with surrounding spaces (never trimmed)
  pg_temp.row18(10, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"CODE_128","barcode":""}]', 'secondary_barcodes', 'CODE_128:')),
  pg_temp.row18(11, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"CODE_128","barcode":" Sp-11"}]', 'secondary_barcodes', 'CODE_128: Sp-11')),
  -- 12 projection in the wrong order, 13 projection that wrongly includes a ';' entry
  pg_temp.row18(12, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"CODE_128","barcode":"M;12"},{"symbology":"CODE_128","barcode":"M2-12"},{"symbology":"CODE_128","barcode":"M3-12"}]', 'secondary_barcodes', 'CODE_128:M3-12;CODE_128:M2-12')),
  pg_temp.row18(13, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"CODE_128","barcode":"M;13"}]', 'secondary_barcodes', 'CODE_128:M;13')),
  -- 14 JSON only, legacy column absent, empty projection -> valid
  pg_temp.row18(14, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"CODE_128","barcode":"Only;14"}]')),
  -- 15 in-row duplicate, 16 existing duplicate, 17 in-file duplicate of row 1
  pg_temp.row18(15, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"CODE_128","barcode":"D;15"},{"symbology":"CODE_128","barcode":"D;15"}]', 'secondary_barcodes', '')),
  pg_temp.row18(16, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"CODE_128","barcode":"Exist;18"}]', 'secondary_barcodes', '')),
  pg_temp.row18(17, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"CODE_128","barcode":"AB;12"}]', 'secondary_barcodes', '')),
  -- 18 GTIN canonical identity (UPC-A == existing EAN-13), 19 bad check digit
  pg_temp.row18(18, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"UPC_A","barcode":"123456789012"}]', 'secondary_barcodes', 'UPC_A:123456789012')),
  pg_temp.row18(19, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"EAN_13","barcode":"0123456789013"}]', 'secondary_barcodes', 'EAN_13:0123456789013')),
  -- 20 primary with ';' (primary behaviour unchanged) and an empty JSON list
  pg_temp.row18(20, jsonb_build_object('barcode', 'Pri;20', 'barcode_symbology', 'CODE_128', 'secondary_barcodes_json', '[]', 'secondary_barcodes', '')),
  -- 21 empty JSON list but a non-empty legacy column
  pg_temp.row18(21, jsonb_build_object('secondary_barcodes_json', '[]', 'secondary_barcodes', 'CODE_128:Z21')),
  -- 22 JSON entry duplicating the row's own primary barcode
  pg_temp.row18(22, jsonb_build_object('barcode', 'Pri;22', 'barcode_symbology', 'CODE_128', 'secondary_barcodes_json', '[{"symbology":"CODE_128","barcode":"Pri;22"}]', 'secondary_barcodes', '')),
  -- 23 typed GTIN vs an existing UNKNOWN legacy barcode with the same digits
  pg_temp.row18(23, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"EAN_13","barcode":"0899123456784"}]', 'secondary_barcodes', 'EAN_13:0899123456784')),
  -- 24 old file whose legacy token contains a ';'-free payload with ':' (unchanged 4C rule)
  pg_temp.row18(24, jsonb_build_object('secondary_barcodes', 'CODE_128:K:V-24')),
  -- 25 JSON escapes: quote and backslash kept exactly
  pg_temp.row18(25, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"CODE_128","barcode":"Q\"\\;25"}]', 'secondary_barcodes', '')),
  -- 26..28 UNKNOWN control characters rejected (LF, TAB, BEL) while printable UNKNOWN stays accepted (rows 1 & 29)
  pg_temp.row18(26, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"UNKNOWN","barcode":"ctrl\n26"}]', 'secondary_barcodes', E'UNKNOWN:ctrl\n26')),
  pg_temp.row18(27, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"UNKNOWN","barcode":"ctrl\t27"}]', 'secondary_barcodes', E'UNKNOWN:ctrl\t27')),
  pg_temp.row18(28, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"UNKNOWN","barcode":"ctrl\u000728"}]', 'secondary_barcodes', E'UNKNOWN:ctrl\x0728')),
  -- 29 UNKNOWN printable text with ';', ':', '\\', quotes and Unicode stays accepted
  pg_temp.row18(29, jsonb_build_object('secondary_barcodes_json', '[{"symbology":"UNKNOWN","barcode":"U;\\\":日本29"}]', 'secondary_barcodes', ''))
))
$stage$, 'Stage 29 rows');

WITH v AS (SELECT public.rpc_finalize_import_validation((SELECT id FROM _s18 WHERE k = 'job')) AS r)
SELECT is((SELECT (r->>'valid_rows') || ':' || (r->>'invalid_rows') FROM v), '8:21',
  'Exactly rows 1, 2, 3, 14, 20, 24, 25 and 29 are valid');

-- Structured row errors (complete list per row)
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 4), 'INVALID_SECONDARY_BARCODES_JSON@secondary_barcodes_json', 'row 4: malformed JSON (no legacy fallback)');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 5), 'INVALID_SECONDARY_BARCODES_JSON@secondary_barcodes_json', 'row 5: JSON that is not an array');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 6), 'INVALID_SECONDARY_BARCODES_JSON@secondary_barcodes_json', 'row 6: extra key');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 7), 'INVALID_SECONDARY_BARCODES_JSON@secondary_barcodes_json', 'row 7: non-string barcode');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 8), 'INVALID_SECONDARY_BARCODES_JSON@secondary_barcodes_json', 'row 8: duplicate key');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 9), 'INVALID_BARCODE_SYMBOLOGY@secondary_barcodes_json', 'row 9: unsupported symbology (exact case)');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 10), 'INVALID_BARCODE@secondary_barcodes_json', 'row 10: empty payload');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 11), 'INVALID_BARCODE@secondary_barcodes_json', 'row 11: surrounding spaces are rejected, never trimmed');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 12), 'SECONDARY_BARCODES_PROJECTION_MISMATCH@secondary_barcodes', 'row 12: projection order mismatch');
SELECT is(
  (SELECT e->'params'->>'expected'
   FROM jsonb_array_elements(public.rpc_get_import_job_errors((SELECT id FROM _s18 WHERE k = 'job'), 0, 100, ARRAY['invalid']::text[])->'rows') r,
        jsonb_array_elements(r->'errors') e
   WHERE (r->>'row_number')::int = 12),
  'CODE_128:M2-12;CODE_128:M3-12',
  'row 12: the error states the exact expected projection'
);
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 13), 'SECONDARY_BARCODES_PROJECTION_MISMATCH@secondary_barcodes', 'row 13: a ";" entry must not appear in the legacy column');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 15), 'DUPLICATE_BARCODE_IN_ROW@secondary_barcodes_json', 'row 15: in-row duplicate');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 16), 'DUPLICATE_BARCODE_EXISTING@secondary_barcodes_json', 'row 16: existing identity');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 17), 'DUPLICATE_BARCODE_IN_FILE@secondary_barcodes_json', 'row 17: duplicate of row 1 in the same file');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 18), 'DUPLICATE_BARCODE_EXISTING@secondary_barcodes_json', 'row 18: UPC-A shares the existing EAN-13 GTIN identity');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 19), 'INVALID_BARCODE@secondary_barcodes_json', 'row 19: Phase 3 check digit rule applies');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 21), 'SECONDARY_BARCODES_PROJECTION_MISMATCH@secondary_barcodes', 'row 21: empty list requires an empty legacy column');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 22), 'DUPLICATE_BARCODE_IN_ROW@secondary_barcodes_json', 'row 22: duplicate of the row''s primary barcode');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 23), 'BARCODE_LEGACY_CONFLICT@secondary_barcodes_json', 'row 23: legacy UNKNOWN alias guard applies');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 26), 'INVALID_BARCODE@secondary_barcodes_json', 'row 26: UNKNOWN payload containing LF control char is rejected');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 27), 'INVALID_BARCODE@secondary_barcodes_json', 'row 27: UNKNOWN payload containing TAB control char is rejected');
SELECT is(pg_temp.errs18((SELECT id FROM _s18 WHERE k = 'job'), 28), 'INVALID_BARCODE@secondary_barcodes_json', 'row 28: UNKNOWN payload containing ASCII BEL control char is rejected');

-- -----------------------------------------------------------------------------
-- 4. Commit and verify persisted identities
-- -----------------------------------------------------------------------------
INSERT INTO _s18 (k, id) VALUES ('lease', (public.rpc_start_import_processing((SELECT id FROM _s18 WHERE k = 'job'), 120)->>'lease_token')::uuid);
WITH c AS (SELECT public.rpc_commit_import_chunk((SELECT id FROM _s18 WHERE k = 'job'), (SELECT id FROM _s18 WHERE k = 'lease'), 25, 100) AS r)
SELECT is((SELECT (r->>'chunk_succeeded') || ':' || (r->>'done') FROM c), '8:true', 'all 8 valid rows commit');

SELECT is(pg_temp.bcs18('J18-01'),
  'EAN_8|00000000|false ; UNKNOWN|0007:x|false ; EAN_13|0012345678905|true ; CODE_128|AB;12|false ; CODE_128|aB:cD|false ; UNKNOWN|u;v w|false',
  'row 1: every JSON identity stored exactly (";", ":", leading zeros, case, inner space) plus the primary');
RESET ROLE; -- private identity function is not granted to API roles
SELECT is(
  (SELECT bool_and(b.canonical_key = private.compute_barcode_canonical_key(b.barcode, b.symbology))
   FROM public.product_barcodes b JOIN public.products p ON p.id = b.product_id WHERE p.sku LIKE 'J18-%'),
  true,
  'canonical keys come from the Phase 3 identity function'
);
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"d8000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT is(pg_temp.bcs18('J18-02'), 'UNKNOWN|00123|false ; CODE_128|Leg-02|false', 'row 2 (no JSON column): legacy 4C parsing unchanged');
SELECT is(pg_temp.bcs18('J18-03'), 'CODE_128|Blank-03|false', 'row 3 (blank JSON cell): legacy 4C parsing unchanged');
SELECT is(pg_temp.bcs18('J18-14'), 'CODE_128|Only;14|false', 'row 14: JSON-only row stores its ";" barcode');
SELECT is(pg_temp.bcs18('J18-20'), 'CODE_128|Pri;20|true', 'row 20: primary barcode handling unchanged; [] adds nothing');
SELECT is(pg_temp.bcs18('J18-24'), 'CODE_128|K:V-24|false', 'row 24: legacy token with ":" in the payload unchanged');
SELECT is(pg_temp.bcs18('J18-25'), E'CODE_128|Q"\\;25|false', 'row 25: quote and backslash preserved exactly');
SELECT is(pg_temp.bcs18('J18-29'), E'UNKNOWN|U;\\":日本29|false', 'row 29: UNKNOWN printable text with ;, :, \\, quotes and Unicode preserved');
SELECT is(
  (SELECT count(*)::int FROM public.products WHERE sku LIKE 'J18-%' AND sku <> 'J18-EXIST'),
  8, 'no product is created for an invalid row'
);

-- -----------------------------------------------------------------------------
-- 5. Export of the imported product: complete JSON + legacy projection
-- -----------------------------------------------------------------------------
INSERT INTO _s18 (k, v)
SELECT 'exp', r
FROM jsonb_array_elements(public.rpc_export_dataset('products', '00000000-0000-4000-8000-000000000201')->'rows') r
WHERE r->>1 = 'J18-01';
SELECT is((SELECT v->>7 FROM _s18 WHERE k = 'exp'),
  'EAN_8:00000000;UNKNOWN:0007:x;CODE_128:aB:cD',
  'export legacy projection omits only the ";" entries');
SELECT is((SELECT v->>13 FROM _s18 WHERE k = 'exp'),
  '[{"symbology":"EAN_8","barcode":"00000000"},{"symbology":"UNKNOWN","barcode":"0007:x"},{"symbology":"CODE_128","barcode":"AB;12"},{"symbology":"CODE_128","barcode":"aB:cD"},{"symbology":"UNKNOWN","barcode":"u;v w"}]',
  'export JSON lists every secondary barcode, compact, symbology first');

-- Round trip: retire the original identities (catalog fixture edit as superuser, test-only),
-- then import the exported cells unchanged into a new job.
RESET ROLE;
INSERT INTO _s18 (k, v) VALUES ('before', (
  SELECT jsonb_agg(jsonb_build_object('s', b.symbology, 'b', b.barcode, 'k', b.canonical_key, 'p', b.is_primary) ORDER BY b.canonical_key)
  FROM public.product_barcodes b JOIN public.products p ON p.id = b.product_id WHERE p.sku = 'J18-01'));
DELETE FROM public.product_barcodes b USING public.products p WHERE p.id = b.product_id AND p.sku = 'J18-01';
UPDATE public.products SET sku = 'J18-01-OLD' WHERE sku = 'J18-01';
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"d8000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

INSERT INTO _s18 (k, id) VALUES ('job2', (
  public.rpc_create_import_job('products', 'csv', 'json18-rt.csv', 4096, 'reject', gen_random_uuid())->>'job_id'
)::uuid);
SELECT lives_ok($$SELECT public.rpc_mark_import_source_verified((SELECT id FROM _s18 WHERE k = 'job2'), 4096, repeat('9', 64))$$, 'Verify round-trip job');
SELECT lives_ok($$
  SELECT public.rpc_stage_import_rows((SELECT id FROM _s18 WHERE k = 'job2'), jsonb_build_array(jsonb_build_object(
    'row_number', 1,
    'raw_payload', (SELECT jsonb_object_agg(c.key, COALESCE(e.v->>(c.idx::int - 1), ''))
                    FROM _s18 e,
                         jsonb_array_elements_text('["product_name","sku","base_unit","minimum_stock","tracks_expiry","barcode","barcode_symbology","secondary_barcodes","category","description","purchase_price","selling_price","status","secondary_barcodes_json"]'::jsonb)
                           WITH ORDINALITY AS c(key, idx)
                    WHERE e.k = 'exp')
  )))
$$, 'Stage the exported row unchanged');
WITH v AS (SELECT public.rpc_finalize_import_validation((SELECT id FROM _s18 WHERE k = 'job2')) AS r)
SELECT is((SELECT (r->>'valid_rows') || ':' || (r->>'invalid_rows') FROM v), '1:0', 'exported row re-validates cleanly');
INSERT INTO _s18 (k, id) VALUES ('lease2', (public.rpc_start_import_processing((SELECT id FROM _s18 WHERE k = 'job2'), 120)->>'lease_token')::uuid);
SELECT lives_ok($$SELECT public.rpc_commit_import_chunk((SELECT id FROM _s18 WHERE k = 'job2'), (SELECT id FROM _s18 WHERE k = 'lease2'), 25, 100)$$, 'Commit the round-trip row');
SELECT is(
  (SELECT jsonb_agg(jsonb_build_object('s', b.symbology, 'b', b.barcode, 'k', b.canonical_key, 'p', b.is_primary) ORDER BY b.canonical_key)
   FROM public.product_barcodes b JOIN public.products p ON p.id = b.product_id WHERE p.sku = 'J18-01'),
  (SELECT v FROM _s18 WHERE k = 'before'),
  'export -> import preserves the identity set exactly: none lost, none added'
);

SELECT * FROM finish();
ROLLBACK;
