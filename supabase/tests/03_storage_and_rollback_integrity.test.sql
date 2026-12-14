-- =============================================================================
-- pgTAP Test Suite 03: Private Storage Buckets/Policies & Deferred Rollback Integrity
-- =============================================================================

BEGIN;

SELECT plan(23);

-- -----------------------------------------------------------------------------
-- 1. Verify all 3 private Storage buckets exist with strict privacy & size caps
-- -----------------------------------------------------------------------------
SELECT is(
  (SELECT count(*)::int FROM storage.buckets WHERE id = 'product-images' AND public = false AND file_size_limit = 5242880),
  1,
  'Bucket product-images exists, is private, and enforces 5 MB cap'
);

SELECT is(
  (SELECT count(*)::int FROM storage.buckets WHERE id = 'business-assets' AND public = false AND file_size_limit = 5242880),
  1,
  'Bucket business-assets exists, is private, and enforces 5 MB cap'
);

SELECT is(
  (SELECT count(*)::int FROM storage.buckets WHERE id = 'stockwise-temp' AND public = false AND file_size_limit = 26214400),
  1,
  'Bucket stockwise-temp exists, is private, and enforces 25 MB cap'
);

SELECT is(
  (SELECT allowed_mime_types FROM storage.buckets WHERE id = 'product-images'),
  ARRAY['image/jpeg', 'image/png', 'image/webp']::text[],
  'Bucket product-images allows only image/jpeg, image/png, image/webp'
);

SELECT is(
  (SELECT allowed_mime_types FROM storage.buckets WHERE id = 'business-assets'),
  ARRAY['image/jpeg', 'image/png', 'image/webp']::text[],
  'Bucket business-assets allows only image/jpeg, image/png, image/webp'
);

SELECT is(
  (SELECT allowed_mime_types FROM storage.buckets WHERE id = 'stockwise-temp'),
  ARRAY[
    'text/csv',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/zip',
    'application/x-zip-compressed'
  ]::text[],
  'Bucket stockwise-temp allows only CSV (incl. the MIME type browsers assign to .csv), official XLSX, and ZIP MIME types'
);

SELECT is(
  (SELECT 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' = ANY(allowed_mime_types) FROM storage.buckets WHERE id = 'stockwise-temp'),
  true,
  'Bucket stockwise-temp explicitly includes official IANA XLSX MIME type'
);

SELECT is(
  (SELECT 'application/octet-stream' = ANY(allowed_mime_types) FROM storage.buckets WHERE id = 'stockwise-temp'),
  false,
  'Bucket stockwise-temp prohibits wildcard binary application/octet-stream'
);

SELECT is(
  (
    SELECT count(*)::int
    FROM storage.buckets
    WHERE id IN ('product-images', 'business-assets', 'stockwise-temp')
      AND 'image/svg+xml' = ANY(allowed_mime_types)
  ),
  0,
  'SVG (image/svg+xml) is prohibited across all StockWise private buckets'
);

-- Seed Owner + non-Owner users
INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('30000000-0000-4000-8000-000000000001', 'storage-owner@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('30000000-0000-4000-8000-000000000002', 'storage-other@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now());

INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
VALUES ('30000000-0000-4000-8000-000000000001', 'Storage Owner', 'owner', 'id');

-- -----------------------------------------------------------------------------
-- 2. Verify storage.objects RLS for anon, non-Owner, and Owner
-- -----------------------------------------------------------------------------
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claims', '{}', true);

SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name, owner)
    VALUES ('product-images', 'anon-test.png', NULL)$$,
  '42501',
  NULL,
  'anon cannot upload to product-images bucket'
);

SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name, owner)
    VALUES ('stockwise-temp', 'anon-backup.zip', NULL)$$,
  '42501',
  NULL,
  'anon cannot upload to stockwise-temp bucket'
);

RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '30000000-0000-4000-8000-000000000002', true);
SELECT set_config('request.jwt.claims', '{"sub":"30000000-0000-4000-8000-000000000002","role":"authenticated"}', true);

SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name, owner)
    VALUES ('product-images', 'stranger.png', '30000000-0000-4000-8000-000000000002')$$,
  '42501',
  NULL,
  'Non-Owner authenticated user cannot upload to product-images'
);

SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name, owner)
    VALUES ('stockwise-temp', 'stranger.zip', '30000000-0000-4000-8000-000000000002')$$,
  '42501',
  NULL,
  'Non-Owner authenticated user cannot upload to stockwise-temp'
);

RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '30000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"30000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT lives_ok(
  $$INSERT INTO storage.objects (bucket_id, name, owner)
    VALUES ('product-images', 'sku-001.webp', '30000000-0000-4000-8000-000000000001')$$,
  'Owner can upload to product-images bucket'
);

SELECT lives_ok(
  $$INSERT INTO storage.objects (bucket_id, name, owner)
    VALUES ('business-assets', 'logo.png', '30000000-0000-4000-8000-000000000001')$$,
  'Owner can upload to business-assets bucket'
);

SELECT is(
  (SELECT count(*)::int FROM storage.objects WHERE bucket_id IN ('product-images', 'business-assets')),
  2,
  'Owner can SELECT uploaded objects from private buckets'
);

RESET ROLE;

-- Verify non-Owner still sees 0 objects even after Owner uploaded them
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '30000000-0000-4000-8000-000000000002', true);
SELECT set_config('request.jwt.claims', '{"sub":"30000000-0000-4000-8000-000000000002","role":"authenticated"}', true);

SELECT is(
  (SELECT count(*)::int FROM storage.objects WHERE bucket_id IN ('product-images', 'business-assets', 'stockwise-temp')),
  0,
  'Non-Owner sees 0 objects in private storage buckets'
);

RESET ROLE;

-- Verify maintenance mode blocks product-images/business-assets writes while allowing stockwise-temp staging
UPDATE private.system_operations
SET
  operation_id = gen_random_uuid(),
  operation_type = 'backup',
  state = 'active',
  owner_id = '30000000-0000-4000-8000-000000000001',
  fencing_token = fencing_token + 1,
  started_at = now(),
  heartbeat_at = now(),
  lease_expires_at = now() + INTERVAL '5 minutes'
WHERE id = 1;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '30000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"30000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT throws_ok(
  $$INSERT INTO storage.objects (bucket_id, name, owner)
    VALUES ('product-images', 'blocked-during-backup.png', '30000000-0000-4000-8000-000000000001')$$,
  '42501',
  NULL,
  'product-images uploads are blocked during active maintenance'
);

SELECT lives_ok(
  $$INSERT INTO storage.objects (bucket_id, name, owner)
    VALUES ('stockwise-temp', 'backup-archive.zip', '30000000-0000-4000-8000-000000000001')$$,
  'stockwise-temp remains writable by Owner during backup/restore maintenance'
);

RESET ROLE;

-- Restore maintenance state to idle for rollback integrity tests
UPDATE private.system_operations
SET state = 'idle', operation_id = NULL, operation_type = NULL, owner_id = NULL, started_at = NULL, heartbeat_at = NULL, lease_expires_at = NULL
WHERE id = 1;

-- -----------------------------------------------------------------------------
-- 3. Deferred transaction-commit invariants & rollback integrity
-- -----------------------------------------------------------------------------
INSERT INTO public.products (id, sku, name, base_unit_id, tracks_expiry)
VALUES ('40000000-0000-4000-8000-000000000001', 'ROLLBACK-01', 'Minyak Goreng 1L', '00000000-0000-4000-8000-000000000106', false);

-- Case A: Transaction item without matching allocation sum fails when deferred constraints fire & rolls back
SELECT throws_ok(
  $$
    INSERT INTO public.inventory_transactions (id, transaction_number, transaction_type, created_by, posted_by, idempotency_key, request_hash)
    VALUES ('40000000-0000-4000-8000-000000000010', 'TRX-RB-01', 'stock_in', '30000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001', gen_random_uuid(), 'hash_rollback_test_01');

    INSERT INTO public.inventory_transaction_items (id, transaction_id, product_id, location_id, entered_quantity, entered_unit_id, conversion_factor_snapshot, base_quantity, movement_direction, unit_cost)
    VALUES ('40000000-0000-4000-8000-000000000011', '40000000-0000-4000-8000-000000000010', '40000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000201', 5, '00000000-0000-4000-8000-000000000106', 1, 5, 1, 15000);

    SET CONSTRAINTS ALL IMMEDIATE;
  $$,
  '23514',
  NULL,
  'Deferred trigger rejects transaction item missing allocations and rolls back subtransaction'
);

SELECT is(
  (SELECT count(*)::int FROM public.inventory_transactions WHERE id = '40000000-0000-4000-8000-000000000010'),
  0,
  'Rollback left zero orphan inventory_transactions rows after allocation invariant failure'
);

-- Case B: Allocation without matching stock_movements row fails & rolls back
SELECT throws_ok(
  $$
    INSERT INTO public.inventory_transactions (id, transaction_number, transaction_type, created_by, posted_by, idempotency_key, request_hash)
    VALUES ('40000000-0000-4000-8000-000000000020', 'TRX-RB-02', 'stock_in', '30000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001', gen_random_uuid(), 'hash_rollback_test_02');

    INSERT INTO public.inventory_transaction_items (id, transaction_id, product_id, location_id, entered_quantity, entered_unit_id, conversion_factor_snapshot, base_quantity, movement_direction, unit_cost)
    VALUES ('40000000-0000-4000-8000-000000000021', '40000000-0000-4000-8000-000000000020', '40000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000201', 5, '00000000-0000-4000-8000-000000000106', 1, 5, 1, 15000);

    INSERT INTO public.inventory_transaction_item_allocations (id, transaction_item_id, batch_id, allocated_quantity)
    VALUES ('40000000-0000-4000-8000-000000000022', '40000000-0000-4000-8000-000000000021', NULL, 5);

    SET CONSTRAINTS ALL IMMEDIATE;
  $$,
  '23514',
  NULL,
  'Deferred trigger rejects allocation missing stock_movements record and rolls back subtransaction'
);

SELECT is(
  (SELECT count(*)::int FROM public.inventory_transaction_item_allocations WHERE id = '40000000-0000-4000-8000-000000000022'),
  0,
  'Rollback left zero orphan allocation rows after missing stock_movements failure'
);

SELECT * FROM finish();
ROLLBACK;
