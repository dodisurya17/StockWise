-- =============================================================================
-- pgTAP Suite 17: M4 Phase 4E — Read-only Data Export (public.rpc_export_dataset)
-- Covers:
--   1. Security shape: SECURITY INVOKER, STABLE (single snapshot, cannot write),
--      search_path pinned, EXECUTE for authenticated only (no PUBLIC/anon).
--   2. Authorization & gates: non-Owner 42501, import_export disabled 23514,
--      expiry dataset requires expiry_tracking, request validation 22023,
--      maintenance does NOT block reads (Owner decision).
--   3. Products: import-contract columns, case-insensitive deterministic SKU
--      order, exact text identifiers (leading zeros, Code 128 case), explicit
--      symbology, lossless `secondary_barcodes_json` (every secondary barcode)
--      plus its legacy `SYMBOLOGY:barcode;...` projection (entries without
--      `;`; the rest counted as JSON-only), NUMERIC scale preserved, archived
--      filter.
--   4. Truncation probe: limit == available -> not truncated; limit < available
--      -> truncated with exactly `limit` rows.
--   5. Current stock / movements / stock_in / stock_out / expiry / opname
--      contents, filters, ordering, ISO-8601 business-timezone timestamps.
--   6. Read-only: ledger and master data fingerprints unchanged by exports.
-- =============================================================================

BEGIN;

SELECT plan(67);

-- -----------------------------------------------------------------------------
-- 1. Seed Owner / non-Owner, category, products, barcodes
-- -----------------------------------------------------------------------------
INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('e1000000-0000-4000-8000-000000000001', 'owner-s17@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('e1000000-0000-4000-8000-000000000002', 'other-s17@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now());

INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
VALUES ('e1000000-0000-4000-8000-000000000001', 'Owner Suite 17', 'owner', 'id');

UPDATE public.business_settings
SET business_name = 'Toko Suite 17 Export', timezone = 'Asia/Jakarta',
    default_unit_id = '00000000-0000-4000-8000-000000000101',
    onboarding_step = 5, onboarding_completed = true, onboarding_completed_at = now()
WHERE id = 1;

INSERT INTO public.categories (id, name, is_active)
VALUES ('e1000000-0000-4000-8000-000000000401', 'Minuman, "Dingin"', true);

-- SKUs chosen to prove case-insensitive ordering: 'ex17-b' sorts between 'EX17-A' and 'EX17-C'.
INSERT INTO public.products (id, sku, name, description, category_id, base_unit_id, purchase_price, selling_price, min_stock_level, tracks_expiry, is_active, archived_at)
VALUES
  ('e1000000-0000-4000-8000-000000000101', 'EX17-C', '=HYPERLINK("x")', 'Line1
Line2, "quoted"', 'e1000000-0000-4000-8000-000000000401', '00000000-0000-4000-8000-000000000101', 1234.5678, 0, 5, false, true, NULL),
  ('e1000000-0000-4000-8000-000000000102', 'EX17-A', 'Kopi Susu Gula Aren', NULL, NULL, '00000000-0000-4000-8000-000000000101', 0, 15000.5, 0, true, true, NULL),
  ('e1000000-0000-4000-8000-000000000103', 'ex17-b', 'Teh Manis', NULL, NULL, '00000000-0000-4000-8000-000000000104', 0.0001, 99999999999999.9999, 2.5, false, true, NULL),
  ('e1000000-0000-4000-8000-000000000104', 'EX17-Z-ARCH', 'Produk Arsip', NULL, NULL, '00000000-0000-4000-8000-000000000101', 0, 0, 0, false, false, now());

INSERT INTO public.product_barcodes (product_id, barcode, is_primary, symbology)
VALUES
  ('e1000000-0000-4000-8000-000000000101', '0012345678905', true,  'EAN_13'),
  ('e1000000-0000-4000-8000-000000000101', 'AbC-12x',       false, 'CODE_128'),
  ('e1000000-0000-4000-8000-000000000101', '000777',        false, 'UNKNOWN'),
  ('e1000000-0000-4000-8000-000000000102', 'x;y',           false, 'CODE_128');

CREATE TEMP TABLE _s17 (k TEXT PRIMARY KEY, v JSONB) ON COMMIT DROP;
GRANT ALL ON _s17 TO authenticated;

-- Fingerprint helper (as postgres) of every table an export could touch.
CREATE TEMP TABLE _s17_fp (label TEXT PRIMARY KEY, fp TEXT) ON COMMIT DROP;
GRANT ALL ON _s17_fp TO authenticated;
CREATE OR REPLACE FUNCTION pg_temp.s17_fingerprint() RETURNS TEXT LANGUAGE sql AS $$
  SELECT concat_ws('|',
    (SELECT md5(COALESCE(string_agg(t::text, ',' ORDER BY t.id), '')) FROM public.products t),
    (SELECT md5(COALESCE(string_agg(t::text, ',' ORDER BY t.id), '')) FROM public.product_barcodes t),
    (SELECT md5(COALESCE(string_agg(t::text, ',' ORDER BY t.id), '')) FROM public.inventory_transactions t),
    (SELECT md5(COALESCE(string_agg(t::text, ',' ORDER BY t.id), '')) FROM public.stock_movements t),
    (SELECT md5(COALESCE(string_agg(t::text, ',' ORDER BY t.product_id, t.location_id), '')) FROM public.inventory_balances t),
    (SELECT md5(COALESCE(string_agg(t::text, ',' ORDER BY t.batch_id), '')) FROM public.batch_inventory_balances t),
    (SELECT md5(COALESCE(string_agg(t::text, ',' ORDER BY t.id), '')) FROM public.stock_batches t),
    (SELECT md5(COALESCE(string_agg(t::text, ',' ORDER BY t.id), '')) FROM public.import_jobs t)
  );
$$;

-- -----------------------------------------------------------------------------
-- 2. Security shape
-- -----------------------------------------------------------------------------
SELECT is(
  (SELECT provolatile::text FROM pg_proc WHERE oid = 'public.rpc_export_dataset(text,uuid,boolean,date,date,integer)'::regprocedure),
  's', 'rpc_export_dataset is STABLE (one snapshot; cannot write)'
);
SELECT ok(
  NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.rpc_export_dataset(text,uuid,boolean,date,date,integer)'::regprocedure),
  'rpc_export_dataset is SECURITY INVOKER (Owner RLS applies)'
);
SELECT ok(
  (SELECT proconfig @> ARRAY['search_path=""'] FROM pg_proc WHERE oid = 'public.rpc_export_dataset(text,uuid,boolean,date,date,integer)'::regprocedure),
  'rpc_export_dataset pins search_path'
);
SELECT ok(
  has_function_privilege('authenticated', 'public.rpc_export_dataset(text,uuid,boolean,date,date,integer)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.rpc_export_dataset(text,uuid,boolean,date,date,integer)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.rpc_export_dataset(text,uuid,boolean,date,date,integer)', 'EXECUTE'),
  'EXECUTE granted to authenticated only (not anon or service_role)'
);
SELECT ok(
  has_function_privilege('authenticated', 'private.export_format_timestamptz(timestamptz,text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'private.export_format_timestamptz(timestamptz,text)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'private.export_format_timestamptz(timestamptz,text)', 'EXECUTE'),
  'timestamp helper EXECUTE granted to authenticated only (not anon or service_role)'
);
SELECT ok(
  NOT EXISTS (
    SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
    WHERE p.oid = 'private.export_format_timestamptz(timestamptz,text)'::regprocedure AND a.grantee = 0
  ),
  'no PUBLIC EXECUTE on private.export_format_timestamptz'
);
SELECT ok(
  NOT EXISTS (
    SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
    WHERE p.oid = 'public.rpc_export_dataset(text,uuid,boolean,date,date,integer)'::regprocedure AND a.grantee = 0
  ),
  'no PUBLIC EXECUTE on rpc_export_dataset'
);
SELECT is(
  (SELECT provolatile::text || prosecdef::text FROM pg_proc WHERE oid = 'private.export_format_timestamptz(timestamptz,text)'::regprocedure),
  'sfalse', 'timestamp helper is STABLE SECURITY INVOKER'
);

INSERT INTO _s17_fp VALUES ('before', pg_temp.s17_fingerprint());

-- -----------------------------------------------------------------------------
-- 3. Authorization and gates
-- -----------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"e1000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
SELECT throws_ok(
  $$SELECT public.rpc_export_dataset('products', '00000000-0000-4000-8000-000000000201')$$,
  '42501', NULL, 'non-Owner is rejected (not served an empty file)'
);

SELECT set_config('request.jwt.claims', '{"sub":"e1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT lives_ok($$SELECT public.rpc_set_feature_enabled('import_export', false)$$, 'disable import_export');
SELECT throws_ok(
  $$SELECT public.rpc_export_dataset('products', '00000000-0000-4000-8000-000000000201')$$,
  '23514', NULL, 'import_export disabled -> 23514'
);
SELECT lives_ok($$SELECT public.rpc_set_feature_enabled('import_export', true)$$, 'enable import_export');
SELECT lives_ok($$SELECT public.rpc_set_feature_enabled('expiry_tracking', false)$$, 'disable expiry_tracking');
SELECT throws_ok(
  $$SELECT public.rpc_export_dataset('expiry', '00000000-0000-4000-8000-000000000201')$$,
  '23514', NULL, 'expiry dataset requires expiry_tracking'
);
SELECT lives_ok($$SELECT public.rpc_set_feature_enabled('expiry_tracking', true)$$, 'enable expiry_tracking');

SELECT throws_ok($$SELECT public.rpc_export_dataset('categories', '00000000-0000-4000-8000-000000000201')$$, '22023', NULL, 'unknown dataset rejected');
SELECT throws_ok($$SELECT public.rpc_export_dataset('products', '00000000-0000-4000-8000-000000000201', false, NULL, NULL, 10001)$$, '22023', NULL, 'limit > 10000 rejected');
SELECT throws_ok($$SELECT public.rpc_export_dataset('products', '00000000-0000-4000-8000-000000000201', false, NULL, NULL, 0)$$, '22023', NULL, 'limit 0 rejected');
SELECT throws_ok($$SELECT public.rpc_export_dataset('stock_in', '00000000-0000-4000-8000-000000000201', false, '2027-01-02', '2027-01-01')$$, '22023', NULL, 'from > to rejected');
SELECT throws_ok($$SELECT public.rpc_export_dataset('products', NULL)$$, '22023', NULL, 'location required');

-- -----------------------------------------------------------------------------
-- 4. Products dataset
-- -----------------------------------------------------------------------------
INSERT INTO _s17 VALUES ('products', public.rpc_export_dataset('products', '00000000-0000-4000-8000-000000000201'));

SELECT is(
  (SELECT v->'columns' FROM _s17 WHERE k = 'products'),
  '["product_name","sku","base_unit","minimum_stock","tracks_expiry","barcode","barcode_symbology","secondary_barcodes","category","description","purchase_price","selling_price","status","secondary_barcodes_json"]'::jsonb,
  'products columns follow the Products Import contract (+ status, + lossless secondary_barcodes_json)'
);
SELECT is(
  (SELECT jsonb_agg(r->>1) FROM _s17, jsonb_array_elements(v->'rows') r WHERE k = 'products'),
  '["EX17-A","ex17-b","EX17-C"]'::jsonb,
  'deterministic case-insensitive SKU order; archived excluded by default'
);
SELECT is(
  (SELECT v->'rows'->2 FROM _s17 WHERE k = 'products'),
  jsonb_build_array('=HYPERLINK("x")', 'EX17-C', 'pcs', '5.0000', 'false', '0012345678905', 'EAN_13',
    'UNKNOWN:000777;CODE_128:AbC-12x', 'Minuman, "Dingin"', E'Line1\nLine2, "quoted"', '1234.5678', '0.0000', 'active',
    '[{"symbology":"UNKNOWN","barcode":"000777"},{"symbology":"CODE_128","barcode":"AbC-12x"}]'),
  'exact row: formula-like name kept raw (neutralized only by the serializer), leading-zero EAN, Code 128 case, explicit symbology, NUMERIC scale'
);
SELECT is(
  (SELECT v->'rows'->1->>11 FROM _s17 WHERE k = 'products'),
  '99999999999999.9999',
  'max NUMERIC(18,4) value exported exactly (no float rounding)'
);
SELECT is(
  (SELECT v->'rows'->1->>3 FROM _s17 WHERE k = 'products'),
  '2.5000', 'decimal minimum stock exact'
);
SELECT is(
  (SELECT v->'rows'->0->>4 || '/' || COALESCE(v->'rows'->0->>5, '<null>') || '/' || COALESCE(v->'rows'->0->>7, '<null>') FROM _s17 WHERE k = 'products'),
  'true/<null>/<null>', 'a ";" secondary barcode is NOT written into the ;-delimited legacy column (it would split)'
);
SELECT is(
  (SELECT v->'rows'->0->>13 FROM _s17 WHERE k = 'products'),
  '[{"symbology":"CODE_128","barcode":"x;y"}]',
  'secondary_barcodes_json keeps the ";" barcode exactly, with its symbology (nothing omitted)'
);
SELECT is(
  (SELECT (v->'rows'->0->>13)::jsonb FROM _s17 WHERE k = 'products'),
  '[{"barcode":"x;y","symbology":"CODE_128"}]'::jsonb,
  'secondary_barcodes_json is valid JSON'
);
SELECT is(
  (SELECT (v->>'json_only_secondary_barcodes')::int FROM _s17 WHERE k = 'products'),
  1, 'a secondary barcode containing ";" is counted as listed only in secondary_barcodes_json'
);
SELECT is(
  (SELECT (v->>'row_count')::int || '/' || (v->>'truncated') || '/' || (v->>'limit') FROM _s17 WHERE k = 'products'),
  '3/false/10000', 'row_count, truncated and limit metadata'
);
SELECT is(
  (SELECT jsonb_array_length(public.rpc_export_dataset('products', '00000000-0000-4000-8000-000000000201', true)->'rows')),
  4, 'include archived adds the archived product'
);
SELECT is(
  (SELECT public.rpc_export_dataset('products', '00000000-0000-4000-8000-000000000201', true)->'rows'->3->>12),
  'archived', 'archived product carries status archived'
);

-- Truncation probe at the exact boundary
SELECT is(
  (SELECT r->>'truncated' || '/' || (r->>'row_count') || '/' || jsonb_array_length(r->'rows')
   FROM (SELECT public.rpc_export_dataset('products', '00000000-0000-4000-8000-000000000201', false, NULL, NULL, 3) r) x),
  'false/3/3', 'limit == available rows: NOT truncated'
);
SELECT is(
  (SELECT r->>'truncated' || '/' || (r->>'row_count') || '/' || jsonb_array_length(r->'rows') || '/' || (r->'rows'->1->>1)
   FROM (SELECT public.rpc_export_dataset('products', '00000000-0000-4000-8000-000000000201', false, NULL, NULL, 2) r) x),
  'true/2/2/ex17-b', 'limit < available rows: truncated, exactly limit rows, same deterministic prefix'
);

-- -----------------------------------------------------------------------------
-- 5. Ledger datasets (stock posted through the real M2 engine)
-- -----------------------------------------------------------------------------
SELECT lives_ok($$
  SELECT public.rpc_create_and_post_inventory_transaction(
    'stock_in', gen_random_uuid(),
    '[{"product_id":"e1000000-0000-4000-8000-000000000102","entered_quantity":"10","unit_cost":"1500","batch_number":"B17-1","expiry_date":"2020-01-31"},
      {"product_id":"e1000000-0000-4000-8000-000000000102","entered_quantity":"4","unit_cost":"1600","batch_number":"B17-2","expiry_date":"2999-12-31"},
      {"product_id":"e1000000-0000-4000-8000-000000000103","entered_quantity":"2.5","unit_cost":"100.1234"}]'::jsonb,
    NULL, NULL, 'REF-17', NULL, 'stock in s17')
$$, 'post stock_in through the engine');
SELECT lives_ok($$
  SELECT public.rpc_create_and_post_inventory_transaction(
    'stock_out', gen_random_uuid(),
    '[{"product_id":"e1000000-0000-4000-8000-000000000103","entered_quantity":"0.5"}]'::jsonb,
    NULL, NULL, NULL, 'sale', NULL)
$$, 'post stock_out through the engine');

INSERT INTO _s17 VALUES ('stock', public.rpc_export_dataset('current_stock', '00000000-0000-4000-8000-000000000201'));
SELECT is(
  (SELECT v->'rows'->0 FROM _s17 WHERE k = 'stock'),
  '["EX17-A","Kopi Susu Gula Aren",null,"pcs","active","14.0000","1528.5714","21400.0000","0.0000","in_stock"]'::jsonb,
  'current stock row: exact NUMERIC balance values from inventory_balances'
);
SELECT is(
  (SELECT v->'rows'->1->>5 || '/' || (v->'rows'->1->>9) FROM _s17 WHERE k = 'stock'),
  '2.0000/low_stock', 'decimal balance and low_stock status (qty <= minimum)'
);
SELECT is(
  (SELECT v->'rows'->2->>5 || '/' || (v->'rows'->2->>6) || '/' || (v->'rows'->2->>9) FROM _s17 WHERE k = 'stock'),
  '0.0000/0.0000/out_of_stock', 'product without balance row exports zero stock'
);

INSERT INTO _s17 VALUES ('moves', public.rpc_export_dataset('stock_movements', '00000000-0000-4000-8000-000000000201'));
SELECT is((SELECT (v->>'row_count')::int FROM _s17 WHERE k = 'moves'), 4, 'all movements exported');
SELECT is(
  (SELECT string_agg(r->>2 || '/' || COALESCE(r->>5, '-') || '/' || (r->>11), ',') FROM _s17, jsonb_array_elements(v->'rows') r WHERE k = 'moves' AND r->>2 = 'stock_out'),
  'stock_out/sale/-0.5000', 'stock_out movement: reason and signed exact quantity'
);
SELECT ok(
  (SELECT bool_and((a.r->>0) >= (b.r->>0))
   FROM _s17, jsonb_array_elements(v->'rows') WITH ORDINALITY a(r, i)
   JOIN jsonb_array_elements(v->'rows') WITH ORDINALITY b(r, j) ON b.j = a.i + 1
   WHERE k = 'moves'),
  'movements ordered newest first'
);
SELECT ok(
  (SELECT v->'rows'->0->>0 FROM _s17 WHERE k = 'moves') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+07:00$',
  'timestamps are ISO-8601 in the business timezone with explicit offset'
);
SELECT is(
  (SELECT count(*)::int FROM _s17, jsonb_array_elements(v->'rows') r WHERE k = 'moves' AND r->>9 = 'B17-1' AND r->>10 = '2020-01-31' AND r->>3 = 'REF-17'),
  1, 'batch number, expiry date (YYYY-MM-DD) and reference resolved per movement'
);
SELECT is(
  (SELECT (public.rpc_export_dataset('stock_in', '00000000-0000-4000-8000-000000000201')->>'row_count')::int),
  3, 'stock_in dataset contains only stock_in movements'
);
SELECT is(
  (SELECT (public.rpc_export_dataset('stock_out', '00000000-0000-4000-8000-000000000201')->>'row_count')::int),
  1, 'stock_out dataset contains only stock_out movements'
);
SELECT is(
  (SELECT (public.rpc_export_dataset('stock_movements', '00000000-0000-4000-8000-000000000201', false, (now() AT TIME ZONE 'Asia/Jakarta')::date, (now() AT TIME ZONE 'Asia/Jakarta')::date)->>'row_count')::int),
  4, 'business-date range including today keeps today''s movements'
);
SELECT is(
  (SELECT (public.rpc_export_dataset('stock_movements', '00000000-0000-4000-8000-000000000201', false, '2000-01-01', '2000-01-31')->>'row_count')::int),
  0, 'date range excluding all movements -> empty export'
);
SELECT is(
  (SELECT public.rpc_export_dataset('stock_movements', '00000000-0000-4000-8000-000000000201', false, '2000-01-01', '2000-01-31')->'rows'),
  '[]'::jsonb, 'empty export has an empty rows array'
);
SELECT is(
  (SELECT (r->>'truncated') || '/' || (r->>'row_count') FROM (SELECT public.rpc_export_dataset('stock_movements', '00000000-0000-4000-8000-000000000201', false, NULL, NULL, 3) r) x),
  'true/3', 'movement export truncation probe'
);

INSERT INTO _s17 VALUES ('expiry', public.rpc_export_dataset('expiry', '00000000-0000-4000-8000-000000000201'));
SELECT is(
  (SELECT jsonb_agg(r->>2) FROM _s17, jsonb_array_elements(v->'rows') r WHERE k = 'expiry'),
  '["B17-1","B17-2"]'::jsonb, 'expiry batches in FEFO order'
);
SELECT is(
  (SELECT v->'rows'->0->>3 || '/' || (v->'rows'->0->>6) || '/' || (v->'rows'->0->>7) FROM _s17 WHERE k = 'expiry'),
  '2020-01-31/expired/10.0000', 'expired batch: date, bucket and exact quantity'
);
SELECT is(
  (SELECT v->'rows'->1->>6 FROM _s17 WHERE k = 'expiry'),
  'safe', 'far-future batch is safe'
);
SELECT ok(
  (SELECT (v->'rows'->0->>5)::int < 0 AND (v->'rows'->1->>5)::int > 30 FROM _s17 WHERE k = 'expiry'),
  'days_until_expiry relative to the business date'
);

INSERT INTO _s17 VALUES ('opname', public.rpc_export_dataset('stock_opname', '00000000-0000-4000-8000-000000000201'));
SELECT is(
  (SELECT v->'columns' FROM _s17 WHERE k = 'opname'),
  '["count_number","count_status","started_at","completed_at","sku","product_name","batch_number","base_unit","system_quantity","counted_quantity","variance_quantity","counted_at","notes"]'::jsonb,
  'stock opname columns'
);
SELECT is((SELECT (v->>'row_count')::int FROM _s17 WHERE k = 'opname'), 0, 'no counts -> empty opname export');

-- -----------------------------------------------------------------------------
-- 6. Maintenance does not block reads (Owner decision); timestamp helper
-- -----------------------------------------------------------------------------
RESET ROLE;
UPDATE private.system_operations
SET state = 'active', operation_id = gen_random_uuid(), operation_type = 'backup',
    owner_id = 'e1000000-0000-4000-8000-000000000001', fencing_token = fencing_token + 1,
    started_at = now(), heartbeat_at = now(), lease_expires_at = now() + interval '5 minutes'
WHERE id = 1;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"e1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT is(
  (SELECT (public.rpc_export_dataset('products', '00000000-0000-4000-8000-000000000201')->>'row_count')::int),
  3, 'export is available during active maintenance (read-only)'
);
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction('stock_out', gen_random_uuid(), '[{"product_id":"e1000000-0000-4000-8000-000000000103","entered_quantity":"0.1"}]'::jsonb, NULL, NULL, NULL, 'sale', NULL)$$,
  '55P03', NULL, 'while writes stay blocked by maintenance'
);
RESET ROLE;
UPDATE private.system_operations SET operation_type = 'restore' WHERE id = 1;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"e1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT throws_ok(
  $$SELECT public.rpc_export_dataset('products', '00000000-0000-4000-8000-000000000201')$$,
  '55P03', NULL, 'export fails closed while a restore is in progress'
);
RESET ROLE;
UPDATE private.system_operations SET state = 'recovery_required', operation_type = 'backup' WHERE id = 1;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"e1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT throws_ok(
  $$SELECT public.rpc_export_dataset('current_stock', '00000000-0000-4000-8000-000000000201')$$,
  '55P03', NULL, 'export fails closed when recovery is required'
);
RESET ROLE;
UPDATE private.system_operations
SET state = 'idle', operation_id = NULL, operation_type = NULL, owner_id = NULL,
    started_at = NULL, heartbeat_at = NULL, lease_expires_at = NULL
WHERE id = 1;

SELECT is(
  private.export_format_timestamptz('2026-12-14 16:59:59+00'::timestamptz, 'Asia/Jakarta'),
  '2026-12-14T23:59:59+07:00', 'timestamp helper: local time with +07:00'
);
SELECT is(
  private.export_format_timestamptz('2026-12-14 17:00:00+00'::timestamptz, 'Asia/Jakarta'),
  '2026-12-15T00:00:00+07:00', 'timestamp helper: business-day rollover is explicit, not browser-dependent'
);
SELECT is(
  private.export_format_timestamptz('2026-07-01 12:00:00+00'::timestamptz, 'America/New_York'),
  '2026-07-01T08:00:00-04:00', 'timestamp helper: negative offsets and DST'
);
SELECT is(private.export_format_timestamptz(NULL, 'Asia/Jakarta'), NULL, 'timestamp helper: NULL stays NULL');

-- -----------------------------------------------------------------------------
-- 7. Read-only proof: nothing an export reads was changed by any export call.
--    (Fingerprint taken after the two engine postings, which are test setup.)
-- -----------------------------------------------------------------------------
INSERT INTO _s17_fp VALUES ('after_setup', pg_temp.s17_fingerprint());
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"e1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT ok(
  (SELECT bool_and(public.rpc_export_dataset(d, '00000000-0000-4000-8000-000000000201', true) IS NOT NULL)
   FROM unnest(ARRAY['products','current_stock','stock_movements','stock_in','stock_out','expiry','stock_opname']) d),
  'all seven datasets export'
);
RESET ROLE;
SELECT is(
  pg_temp.s17_fingerprint(),
  (SELECT fp FROM _s17_fp WHERE label = 'after_setup'),
  'products, barcodes, transactions, movements, balances, batch balances, batches and import jobs unchanged by exports'
);
SELECT isnt(
  (SELECT fp FROM _s17_fp WHERE label = 'before'),
  (SELECT fp FROM _s17_fp WHERE label = 'after_setup'),
  'fingerprint is sensitive (engine postings changed it)'
);

SELECT * FROM finish();
ROLLBACK;
