-- =============================================================================
-- pgTAP Suite 12: Product Barcode Symbology & Canonical Identity (M4 Phase 3)
-- =============================================================================
-- Covers: schema/constraints, legacy UNKNOWN preservation, same digits under
-- different symbologies, equivalent GTIN representations, family-level EAN_UPC,
-- duplicate rejection, legacy-alias guards, explicit classification, the indexed lookup
-- function, error classes, privileges, RLS.
-- =============================================================================

BEGIN;

SELECT plan(85);

-- -----------------------------------------------------------------------------
-- 1. Schema, constraints and indexes
-- -----------------------------------------------------------------------------
SELECT has_column('public', 'product_barcodes', 'symbology', 'product_barcodes has symbology column');
SELECT has_column('public', 'product_barcodes', 'canonical_key', 'product_barcodes has canonical_key column');
SELECT col_not_null('public', 'product_barcodes', 'symbology', 'symbology is NOT NULL');
SELECT col_not_null('public', 'product_barcodes', 'canonical_key', 'canonical_key is NOT NULL');
SELECT col_default_is('public', 'product_barcodes', 'symbology', 'UNKNOWN', 'symbology defaults to UNKNOWN (never inferred)');
SELECT ok(
  EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_product_barcodes_canonical_key' AND contype = 'u'),
  'UNIQUE (canonical_key) identity constraint exists'
);
SELECT ok(
  NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'product_barcodes_barcode_key'),
  'legacy raw UNIQUE (barcode) constraint was replaced'
);
SELECT has_index('public', 'product_barcodes', 'idx_product_barcodes_barcode', 'raw barcode lookup index exists');
SELECT has_index('public', 'product_barcodes', 'uq_product_barcodes_one_primary', 'one-primary index preserved');
SELECT hasnt_index('public', 'product_barcodes', 'idx_product_barcodes_barcode_lower', 'no case-folding index exists (matching is exact and case-sensitive)');
SELECT has_trigger('public', 'product_barcodes', 'trg_product_barcodes_canonical_identity', 'identity trigger exists');
SELECT has_trigger('public', 'product_barcodes', 'trg_product_barcodes_maintenance_guard', 'maintenance guard preserved');

-- -----------------------------------------------------------------------------
-- 2. Internal helpers are not callable by API roles
-- -----------------------------------------------------------------------------
SELECT ok(
  NOT has_function_privilege('anon', 'private.compute_barcode_canonical_key(text, text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'private.compute_barcode_canonical_key(text, text)', 'EXECUTE'),
  'API roles cannot execute private.compute_barcode_canonical_key'
);
SELECT ok(
  NOT has_function_privilege('authenticated', 'private.barcode_legacy_aliases(text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'private.legacy_barcode_identity_overlaps()', 'EXECUTE'),
  'API roles cannot execute alias or overlap diagnostics helpers'
);

SELECT ok(
  NOT has_function_privilege('anon', 'public.rpc_find_product_barcodes(text[], text[])', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.rpc_find_product_barcodes(text[], text[])', 'EXECUTE')
  AND has_function_privilege('authenticated', 'public.rpc_find_product_barcodes(text[], text[])', 'EXECUTE'),
  'rpc_find_product_barcodes is callable by authenticated only (not anon / PUBLIC)'
);

-- -----------------------------------------------------------------------------
-- 3. Fixtures: owner, non-owner, products
-- -----------------------------------------------------------------------------
INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) VALUES
  (
    '00000000-0000-4000-8000-000000000000',
    'b1000000-0000-4000-8000-000000000001',
    'authenticated', 'authenticated', 'owner-bc@stockwise.local',
    '$2a$10$aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    now(), '{"provider":"email","providers":["email"]}'::jsonb,
    '{"full_name":"Barcode Owner"}'::jsonb, now(), now()
  ),
  (
    '00000000-0000-4000-8000-000000000000',
    'b1000000-0000-4000-8000-000000000002',
    'authenticated', 'authenticated', 'intruder-bc@stockwise.local',
    '$2a$10$aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    now(), '{"provider":"email","providers":["email"]}'::jsonb,
    '{"full_name":"Non-Owner User"}'::jsonb, now(), now()
  );

INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
VALUES ('b1000000-0000-4000-8000-000000000001', 'Barcode Owner', 'owner', 'id');

INSERT INTO public.products (id, sku, name, base_unit_id, purchase_price, selling_price)
VALUES
  ('b2000000-0000-4000-8000-000000000001', 'BC-P1', 'Produk 1', '00000000-0000-4000-8000-000000000101', 1000, 2000),
  ('b2000000-0000-4000-8000-000000000002', 'BC-P2', 'Produk 2', '00000000-0000-4000-8000-000000000101', 1000, 2000),
  ('b2000000-0000-4000-8000-000000000003', 'BC-P3', 'Produk 3', '00000000-0000-4000-8000-000000000101', 1000, 2000),
  ('b2000000-0000-4000-8000-000000000004', 'BC-P4', 'Produk 4', '00000000-0000-4000-8000-000000000101', 1000, 2000);

-- A typed Code 128 identity that a legacy row will later collide with on classification
INSERT INTO public.product_barcodes (id, product_id, barcode, symbology, is_primary)
VALUES ('b3000000-0000-4000-8000-0000000000a1', 'b2000000-0000-4000-8000-000000000003', 'DUPX', 'CODE_128', false);

-- Simulate rows written BEFORE this migration existed. They were never typed, never
-- re-keyed and may alias each other, so they bypass the identity trigger exactly like
-- the migration's own backfill does.
ALTER TABLE public.product_barcodes DISABLE TRIGGER trg_product_barcodes_canonical_identity;
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode)
    VALUES ('b2000000-0000-4000-8000-000000000001', 'NO-KEY-1')$$,
  '23514', NULL,
  'a missing identity trigger cannot persist a blank canonical_key (CHECK fails loudly)'
);
INSERT INTO public.product_barcodes (id, product_id, barcode, canonical_key, is_primary) VALUES
  ('b3000000-0000-4000-8000-0000000000b1', 'b2000000-0000-4000-8000-000000000001', '00899588853',   'UNKNOWN:00899588853',   true),
  ('b3000000-0000-4000-8000-0000000000b2', 'b2000000-0000-4000-8000-000000000001', '4006381333931',  'UNKNOWN:4006381333931', false),
  ('b3000000-0000-4000-8000-0000000000b3', 'b2000000-0000-4000-8000-000000000002', '036000291452',   'UNKNOWN:036000291452',  true),
  ('b3000000-0000-4000-8000-0000000000b4', 'b2000000-0000-4000-8000-000000000004', '0036000291452',  'UNKNOWN:0036000291452', true),
  ('b3000000-0000-4000-8000-0000000000b5', 'b2000000-0000-4000-8000-000000000004', 'DUPX',           'UNKNOWN:DUPX',          false);
ALTER TABLE public.product_barcodes ENABLE TRIGGER trg_product_barcodes_canonical_identity;

-- -----------------------------------------------------------------------------
-- 4. Legacy UNKNOWN rows are preserved, never inferred, never merged
-- -----------------------------------------------------------------------------
SELECT is(
  (SELECT symbology FROM public.product_barcodes WHERE id = 'b3000000-0000-4000-8000-0000000000b2'),
  'UNKNOWN',
  'a legacy payload that happens to be a valid EAN-13 stays UNKNOWN (no inference from check digit)'
);
SELECT is(
  (SELECT barcode FROM public.product_barcodes WHERE id = 'b3000000-0000-4000-8000-0000000000b1'),
  '00899588853',
  'legacy payload is preserved byte-for-byte including leading zeros'
);
SELECT is(
  (SELECT count(*)::INTEGER FROM public.product_barcodes WHERE symbology = 'UNKNOWN'),
  5,
  'all five legacy rows remain UNKNOWN and none was merged or removed'
);
SELECT is(
  (SELECT count(*)::INTEGER FROM private.legacy_barcode_identity_overlaps()),
  1,
  'overlap diagnostic reports the 12/13-digit alias pair on different products'
);
SELECT is(
  (SELECT barcode_id_a::TEXT || '|' || barcode_id_b::TEXT FROM private.legacy_barcode_identity_overlaps()),
  'b3000000-0000-4000-8000-0000000000b3|b3000000-0000-4000-8000-0000000000b4',
  'overlap diagnostic names the exact affected record ids'
);
SELECT lives_ok(
  $$UPDATE public.product_barcodes SET is_primary = false WHERE id = 'b3000000-0000-4000-8000-0000000000b4'$$,
  'an alias-overlapping legacy row can still be updated for unrelated columns'
);
SELECT is(
  (SELECT canonical_key FROM public.product_barcodes WHERE id = 'b3000000-0000-4000-8000-0000000000b4'),
  'UNKNOWN:0036000291452',
  'unrelated update does not re-key a legacy row'
);

-- -----------------------------------------------------------------------------
-- 5. Authenticated Owner session
-- -----------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'b1000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"b1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- Same digits `01234565` under three symbologies coexist without collision
SELECT lives_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000002', '01234565', 'EAN_8', false)$$,
  'EAN_8 01234565 persists'
);
SELECT lives_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000003', '01234565', 'UPC_E', true)$$,
  'UPC_E 01234565 persists on another product without colliding with EAN_8'
);
SELECT lives_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000003', '01234565', 'CODE_128', false)$$,
  'CODE_128 01234565 persists alongside EAN_8 and UPC_E'
);
SELECT is(
  (SELECT string_agg(symbology || '=' || canonical_key, ',' ORDER BY symbology)
     FROM public.product_barcodes WHERE barcode = '01234565'),
  'CODE_128=CODE_128:01234565,EAN_8=EAN_8:01234565,UPC_E=GTIN13:0012345000065',
  'same digits get three distinct identity keys; UPC_E expands to its GTIN-13'
);

-- Numeric Code 128 that is also a valid EAN-13 keeps its own identity
SELECT lives_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000003', '5012345678900', 'CODE_128', false)$$,
  'a numeric Code 128 payload that also passes a GTIN check digit persists as CODE_128'
);
SELECT is(
  (SELECT canonical_key FROM public.product_barcodes WHERE barcode = '5012345678900'),
  'CODE_128:5012345678900',
  'numeric Code 128 is not converted into an EAN/UPC identity'
);
SELECT lives_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000004', '5012345678900', 'EAN_13', false)$$,
  'the same digits as EAN_13 on another product coexist with the Code 128 identity'
);

-- Equivalent GTIN representations collide (authoritatively rejected by PostgreSQL)
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000001', '01234565', 'EAN_8', false)$$,
  '23505', NULL, 'duplicate EAN_8 identity is rejected'
);
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000001', '012345000065', 'UPC_A', false)$$,
  '23505', NULL, 'UPC_A equivalent of an existing UPC_E is rejected as the same GTIN'
);
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000001', '0012345000065', 'EAN_13', false)$$,
  '23505', NULL, 'EAN_13 equivalent of an existing UPC_E is rejected as the same GTIN'
);
SELECT is(
  (SELECT count(*)::INTEGER FROM public.product_barcodes WHERE barcode = '01234565'),
  3,
  'rejected duplicates left no partial rows behind'
);

-- All four GS1 UPC-E zero-suppression branches expand to the exact GTIN-13
INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary) VALUES
  ('b2000000-0000-4000-8000-000000000003', '04252614', 'UPC_E', false),
  ('b2000000-0000-4000-8000-000000000003', '01234531', 'UPC_E', false),
  ('b2000000-0000-4000-8000-000000000003', '01234543', 'UPC_E', false);
SELECT is(
  (SELECT canonical_key FROM public.product_barcodes WHERE barcode = '04252614' AND symbology = 'UPC_E'),
  'GTIN13:0042100005264', 'UPC_E X6=1 expansion'
);
SELECT is(
  (SELECT canonical_key FROM public.product_barcodes WHERE barcode = '01234531' AND symbology = 'UPC_E'),
  'GTIN13:0012300000451', 'UPC_E X6=3 expansion'
);
SELECT is(
  (SELECT canonical_key FROM public.product_barcodes WHERE barcode = '01234543' AND symbology = 'UPC_E'),
  'GTIN13:0012340000053', 'UPC_E X6=4 expansion'
);

-- Distinct, classifiable failures (all SQLSTATE 23514)
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000004', '04252619', 'UPC_E', false)$$,
  '23514', 'Barcode value has an invalid UPC-E check digit.', 'UPC_E bad check digit'
);
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000004', '01204530', 'UPC_E', false)$$,
  '23514', 'Barcode value is not a valid UPC-E code.', 'UPC_E forbidden zero-suppression pattern'
);
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000004', '21234565', 'UPC_E', false)$$,
  '23514', 'Barcode value is not a valid UPC-E code.', 'UPC_E number system other than 0/1'
);
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000004', '96385070', 'EAN_8', false)$$,
  '23514', 'Barcode value has an invalid EAN-8 check digit.', 'EAN_8 bad check digit'
);
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000004', '12345', 'EAN_13', false)$$,
  '23514', 'Barcode value is not a valid EAN-13 code (13 digits required).', 'EAN_13 wrong length'
);
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000004', '010899123456784', 'GS1_128', false)$$,
  '23514', NULL, 'unsupported symbology GS1_128 is rejected'
);
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000004', ' PADDED ', 'CODE_128', false)$$,
  '23514', NULL, 'leading/trailing whitespace is rejected by the table CHECK'
);

-- The client can never forge an identity key
INSERT INTO public.product_barcodes (id, product_id, barcode, symbology, canonical_key, is_primary)
VALUES ('b3000000-0000-4000-8000-0000000000c1', 'b2000000-0000-4000-8000-000000000003', 'FORGE-1', 'CODE_128', 'FORGED', false);
SELECT is(
  (SELECT canonical_key FROM public.product_barcodes WHERE id = 'b3000000-0000-4000-8000-0000000000c1'),
  'CODE_128:FORGE-1',
  'a client-supplied canonical_key is overwritten by the database'
);
UPDATE public.product_barcodes SET barcode = 'FORGE-2' WHERE id = 'b3000000-0000-4000-8000-0000000000c1';
SELECT is(
  (SELECT canonical_key FROM public.product_barcodes WHERE id = 'b3000000-0000-4000-8000-0000000000c1'),
  'CODE_128:FORGE-2',
  'changing the payload re-keys the row'
);

-- -----------------------------------------------------------------------------
-- 6. A legacy UNKNOWN row can never be silently shadowed by a confirmed identity
-- -----------------------------------------------------------------------------
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000002', '4006381333931', 'EAN_13', false)$$,
  '23505', 'barcode identity conflicts with a legacy untyped barcode of another product',
  'typed barcode equal to another product''s legacy UNKNOWN is rejected'
);
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000001', '0036000291452', 'EAN_13', false)$$,
  '23505', 'barcode identity conflicts with a legacy untyped barcode of another product',
  'typed barcode that is a zero-padding alias of a legacy UNKNOWN is rejected'
);
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000001', 'DUPX', false)$$,
  '23505', 'barcode identity conflicts with an existing barcode of another product (legacy untyped alias)',
  'new UNKNOWN row equal to another product''s typed barcode is rejected'
);
SELECT lives_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000001', '4006381333931', 'EAN_13', false)$$,
  'the same product may hold a typed identity next to its own legacy UNKNOWN row'
);

-- -----------------------------------------------------------------------------
-- 7. Explicit classification of legacy rows (never automatic)
-- -----------------------------------------------------------------------------
SELECT lives_ok(
  $$UPDATE public.product_barcodes SET symbology = 'CODE_128' WHERE id = 'b3000000-0000-4000-8000-0000000000b1'$$,
  'owner can explicitly classify a legacy row'
);
SELECT is(
  (SELECT barcode || '|' || symbology || '|' || canonical_key
     FROM public.product_barcodes WHERE id = 'b3000000-0000-4000-8000-0000000000b1'),
  '00899588853|CODE_128|CODE_128:00899588853',
  'classification re-keys the row and preserves the payload and its leading zeros'
);
SELECT throws_ok(
  $$UPDATE public.product_barcodes SET symbology = 'EAN_13' WHERE id = 'b3000000-0000-4000-8000-0000000000b3'$$,
  '23514', 'Barcode value is not a valid EAN-13 code (13 digits required).',
  'classifying a payload as a symbology it cannot satisfy is rejected'
);
SELECT throws_ok(
  $$UPDATE public.product_barcodes SET symbology = 'CODE_128' WHERE id = 'b3000000-0000-4000-8000-0000000000b5'$$,
  '23505', NULL,
  'classification that would collide with an existing identity is rejected, not silently resolved'
);
SELECT is(
  (SELECT symbology FROM public.product_barcodes WHERE id = 'b3000000-0000-4000-8000-0000000000b5'),
  'UNKNOWN',
  'the colliding legacy row was preserved untouched'
);

-- -----------------------------------------------------------------------------
-- 7b. Family-level EAN_UPC (AIM ]E0): full 13-digit payload, GTIN identity, no member claimed
-- -----------------------------------------------------------------------------
SELECT lives_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000004', '0899123456784', 'EAN_UPC', false)$$,
  'EAN_UPC family payload persists'
);
SELECT is(
  (SELECT barcode || '|' || symbology || '|' || canonical_key
     FROM public.product_barcodes WHERE barcode = '0899123456784'),
  '0899123456784|EAN_UPC|GTIN13:0899123456784',
  'EAN_UPC keeps the full 13-digit payload and derives the GTIN-13 identity'
);
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000001', '0899123456784', 'EAN_13', false)$$,
  '23505', NULL, 'EAN_13 equivalent of an existing EAN_UPC is rejected as the same GTIN'
);
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000001', '0012345000065', 'EAN_UPC', false)$$,
  '23505', NULL, 'EAN_UPC equivalent of an existing UPC_E is rejected as the same GTIN'
);
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000001', '899123456784', 'EAN_UPC', false)$$,
  '23514', 'Barcode value is not a valid EAN/UPC family payload (13 digits required).',
  'EAN_UPC requires exactly 13 digits'
);
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000001', '0899123456785', 'EAN_UPC', false)$$,
  '23514', 'Barcode value has an invalid EAN/UPC family check digit.',
  'EAN_UPC validates the GS1 check digit'
);

-- -----------------------------------------------------------------------------
-- 7c. Indexed server-side lookup (rpc_find_product_barcodes)
-- -----------------------------------------------------------------------------
SELECT throws_ok(
  $$SELECT * FROM public.rpc_find_product_barcodes(ARRAY['CODE_128:DUPX'], ARRAY[]::TEXT[])$$,
  '23514', 'Feature barcode_scanner must be enabled before looking up barcodes.',
  'lookup is refused while the barcode_scanner feature is disabled'
);
SELECT lives_ok(
  $$SELECT public.rpc_set_feature_enabled('barcode_scanner', true)$$,
  'Owner enables barcode_scanner'
);
SELECT is(
  (SELECT string_agg(product_id::TEXT || '|' || symbology, ',' ORDER BY symbology)
     FROM public.rpc_find_product_barcodes(ARRAY['GTIN13:0012345000065'], ARRAY[]::TEXT[])),
  'b2000000-0000-4000-8000-000000000003|UPC_E',
  'lookup by canonical_key returns the typed row with its product'
);
SELECT is(
  (SELECT string_agg(barcode || '|' || symbology, ',' ORDER BY barcode)
     FROM public.rpc_find_product_barcodes(ARRAY[]::TEXT[], ARRAY['036000291452'])),
  '036000291452|UNKNOWN',
  'legacy lookup matches only UNKNOWN rows by raw payload'
);
SELECT is(
  (SELECT count(*)::INTEGER
     FROM public.rpc_find_product_barcodes(ARRAY['CODE_128:dupx'], ARRAY['dupx'])),
  0,
  'lookup is CASE-SENSITIVE: DUPX is not matched by dupx (no case-insensitive fallback)'
);
SELECT is(
  (SELECT string_agg(symbology, ',' ORDER BY symbology)
     FROM public.rpc_find_product_barcodes(ARRAY['CODE_128:DUPX'], ARRAY['DUPX'])),
  'CODE_128,UNKNOWN',
  'lookup matches the exact typed and legacy payloads'
);
SELECT is(
  (SELECT count(*)::INTEGER FROM public.rpc_find_product_barcodes(ARRAY['CODE_128:01234565-no-such'], ARRAY[]::TEXT[])),
  0,
  'lookup returns no rows when nothing matches'
);
SELECT throws_ok(
  $$SELECT * FROM public.rpc_find_product_barcodes(
      (SELECT array_agg('K' || g) FROM generate_series(1, 21) g), ARRAY[]::TEXT[])$$,
  '22023', 'Too many barcode lookup candidates.',
  'lookup rejects an unreasonable number of candidates'
);

-- -----------------------------------------------------------------------------
-- 7d. Code 128 is case-sensitive: upper and lower case are DISTINCT identities
-- -----------------------------------------------------------------------------
SELECT lives_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000001', 'StockWise01', 'CODE_128', false)$$,
  'Code 128 StockWise01 persists'
);
SELECT lives_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000002', 'stockwise01', 'CODE_128', false)$$,
  'Code 128 stockwise01 coexists as a different identity on another product'
);
SELECT is(
  (SELECT string_agg(barcode || '=>' || canonical_key, ',' ORDER BY barcode COLLATE "C")
     FROM public.product_barcodes WHERE lower(barcode) = 'stockwise01'),
  'StockWise01=>CODE_128:StockWise01,stockwise01=>CODE_128:stockwise01',
  'original case is preserved in both the payload and the identity key'
);
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000004', 'StockWise01', 'CODE_128', false)$$,
  '23505', NULL, 'the SAME case is still a duplicate identity'
);
SELECT is(
  (SELECT string_agg(product_id::TEXT, ',')
     FROM public.rpc_find_product_barcodes(ARRAY['CODE_128:StockWise01'], ARRAY[]::TEXT[])),
  'b2000000-0000-4000-8000-000000000001',
  'lookup of StockWise01 returns only its own product'
);
SELECT is(
  (SELECT string_agg(product_id::TEXT, ',')
     FROM public.rpc_find_product_barcodes(ARRAY['CODE_128:stockwise01'], ARRAY[]::TEXT[])),
  'b2000000-0000-4000-8000-000000000002',
  'lookup of stockwise01 returns only its own product'
);
SELECT is(
  (SELECT count(*)::INTEGER
     FROM public.rpc_find_product_barcodes(ARRAY['CODE_128:STOCKWISE01'], ARRAY['STOCKWISE01'])),
  0,
  'lookup of STOCKWISE01 matches neither stored case'
);
SELECT lives_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000003', 'LegacyCase1', false),
           ('b2000000-0000-4000-8000-000000000004', 'legacycase1', false)$$,
  'legacy UNKNOWN rows that differ only by case coexist (no case folding in the alias guard)'
);
SELECT is(
  (SELECT string_agg(barcode || '=>' || canonical_key, ',' ORDER BY barcode COLLATE "C")
     FROM public.product_barcodes WHERE lower(barcode) = 'legacycase1'),
  'LegacyCase1=>UNKNOWN:LegacyCase1,legacycase1=>UNKNOWN:legacycase1',
  'legacy UNKNOWN values keep their exact case'
);
SELECT is(
  (SELECT string_agg(product_id::TEXT, ',')
     FROM public.rpc_find_product_barcodes(ARRAY[]::TEXT[], ARRAY['LegacyCase1'])),
  'b2000000-0000-4000-8000-000000000003',
  'legacy lookup matches only the exact-case payload'
);

-- Primary-barcode invariant is intact
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000003', 'SECOND-PRIMARY', 'CODE_128', true)$$,
  '23505', NULL, 'at most one primary barcode per product still holds'
);

-- -----------------------------------------------------------------------------
-- 8. RLS remains strictly Owner-only
-- -----------------------------------------------------------------------------
SELECT set_config('request.jwt.claim.sub', 'b1000000-0000-4000-8000-000000000002', true);
SELECT set_config('request.jwt.claims', '{"sub":"b1000000-0000-4000-8000-000000000002","role":"authenticated"}', true);

SELECT is(
  (SELECT count(*)::INTEGER FROM public.product_barcodes),
  0,
  'non-owner sees 0 rows in public.product_barcodes'
);
SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, symbology, is_primary)
    VALUES ('b2000000-0000-4000-8000-000000000001', '96385074', 'EAN_8', false)$$,
  '42501', NULL, 'non-owner cannot insert barcodes'
);
SELECT throws_ok(
  $$SELECT * FROM public.rpc_find_product_barcodes(ARRAY['CODE_128:DUPX'], ARRAY[]::TEXT[])$$,
  NULL, NULL, 'non-owner cannot use the lookup function'
);
SELECT lives_ok(
  $$UPDATE public.product_barcodes SET symbology = 'CODE_128'$$,
  'non-owner UPDATE is silently filtered by RLS (no error)'
);

RESET ROLE;
SELECT is(
  (SELECT symbology FROM public.product_barcodes WHERE id = 'b3000000-0000-4000-8000-0000000000b2'),
  'UNKNOWN',
  'non-owner UPDATE changed nothing: the legacy row is still UNKNOWN'
);

SELECT * FROM finish();
ROLLBACK;
