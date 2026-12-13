-- =============================================================================
-- pgTAP Test Suite 06: Stock Opname Optimistic Locking & Feature Flag
--                      Disable Dependencies
-- =============================================================================

BEGIN;

SELECT plan(24);

INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES ('70000000-0000-4000-8000-000000000001', 'opname-owner@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now());

INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
VALUES ('70000000-0000-4000-8000-000000000001', 'Owner Opname', 'owner', 'id');

INSERT INTO public.products (id, sku, name, base_unit_id, purchase_price, tracks_expiry)
VALUES
  ('71000000-0000-4000-8000-000000000001', 'OPN-REG-01', 'Kopi Sachet', '00000000-0000-4000-8000-000000000101', 2000, false),
  ('71000000-0000-4000-8000-000000000002', 'OPN-EXP-01', 'Yogurt Cup', '00000000-0000-4000-8000-000000000101', 8000, true);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '70000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"70000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- Enable expiry_tracking and seed initial stock for both products
SELECT is(
  (public.rpc_set_feature_enabled('expiry_tracking', true)->>'enabled')::boolean,
  true,
  'Enable expiry_tracking'
);

SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'opening_stock',
      '72000000-0000-4000-8000-000000000001',
      jsonb_build_array(
        jsonb_build_object('product_id','71000000-0000-4000-8000-000000000001','entered_quantity','20','unit_cost','2000'),
        jsonb_build_object('product_id','71000000-0000-4000-8000-000000000002','entered_quantity','10','unit_cost','8000','batch_number','YOG-01','expiry_date',(CURRENT_DATE + 30)::text)
      )
    )$$,
  'Seed opening_stock for regular and expiry-tracked products'
);

-- -----------------------------------------------------------------------------
-- 1. Stock Count validation: reject uncounted items, post zero-variance, post variance
-- -----------------------------------------------------------------------------
INSERT INTO public.stock_counts (id, count_number, location_id, status, created_by)
VALUES ('73000000-0000-4000-8000-000000000001', 'OPN-2026-001', '00000000-0000-4000-8000-000000000201', 'counting', '70000000-0000-4000-8000-000000000001');

INSERT INTO public.stock_count_items (id, stock_count_id, product_id, batch_id, system_quantity_snapshot, counted_quantity, balance_version_snapshot)
VALUES (
  '73000000-0000-4000-8000-000000000011',
  '73000000-0000-4000-8000-000000000001',
  '71000000-0000-4000-8000-000000000001',
  NULL,
  20,
  NULL,
  (SELECT version FROM public.inventory_balances WHERE product_id = '71000000-0000-4000-8000-000000000001')
);

SELECT throws_ok(
  $$SELECT public.rpc_post_stock_count('73000000-0000-4000-8000-000000000001', '72000000-0000-4000-8000-000000000002')$$,
  '22023',
  NULL,
  'rpc_post_stock_count rejects session with uncounted items'
);

-- Update to zero variance (counted = 20) and post
UPDATE public.stock_count_items
SET counted_quantity = 20, counted_at = now()
WHERE id = '73000000-0000-4000-8000-000000000011';

SELECT is(
  (public.rpc_post_stock_count('73000000-0000-4000-8000-000000000001', '72000000-0000-4000-8000-000000000003')->>'posted_transaction_id'),
  NULL,
  'Zero-variance stock count posts cleanly with posted_transaction_id = NULL'
);

SELECT is(
  (SELECT status FROM public.stock_counts WHERE id = '73000000-0000-4000-8000-000000000001'),
  'posted',
  'Zero-variance stock count status becomes posted'
);

-- -----------------------------------------------------------------------------
-- 2. Stock Count optimistic version conflict (40001)
-- -----------------------------------------------------------------------------
INSERT INTO public.stock_counts (id, count_number, location_id, status, created_by)
VALUES ('73000000-0000-4000-8000-000000000002', 'OPN-2026-002', '00000000-0000-4000-8000-000000000201', 'counting', '70000000-0000-4000-8000-000000000001');

INSERT INTO public.stock_count_items (id, stock_count_id, product_id, batch_id, system_quantity_snapshot, counted_quantity, balance_version_snapshot)
VALUES (
  '73000000-0000-4000-8000-000000000021',
  '73000000-0000-4000-8000-000000000002',
  '71000000-0000-4000-8000-000000000001',
  NULL,
  20,
  18,
  (SELECT version FROM public.inventory_balances WHERE product_id = '71000000-0000-4000-8000-000000000001')
);

-- Concurrent stock movement occurs after snapshot, incrementing inventory_balances.version
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      '72000000-0000-4000-8000-000000000004',
      '[{"product_id":"71000000-0000-4000-8000-000000000001","entered_quantity":"2"}]'::jsonb,
      NULL, NULL, NULL, 'sale', 'Sale during opname'
    )$$,
  'Intervening Stock Out increments balance version after opname snapshot'
);

SELECT throws_ok(
  $$SELECT public.rpc_post_stock_count('73000000-0000-4000-8000-000000000002', '72000000-0000-4000-8000-000000000005')$$,
  '40001',
  NULL,
  'rpc_post_stock_count rejects stale balance_version_snapshot with SQLSTATE 40001'
);

SELECT is(
  (SELECT status FROM public.stock_counts WHERE id = '73000000-0000-4000-8000-000000000002'),
  'counting',
  'Rejected stale stock count remains in counting status for recount'
);

-- Recount both products with current versions:
-- OPN-REG-01: system=18, counted=21 (+3 variance)
-- OPN-EXP-01 (batch YOG-01): system=10, counted=0 (-10 variance, bringing expiry stock to 0!)
UPDATE public.stock_count_items
SET
  system_quantity_snapshot = 18,
  counted_quantity = 21,
  balance_version_snapshot = (SELECT version FROM public.inventory_balances WHERE product_id = '71000000-0000-4000-8000-000000000001'),
  counted_at = now()
WHERE id = '73000000-0000-4000-8000-000000000021';

INSERT INTO public.stock_count_items (id, stock_count_id, product_id, batch_id, system_quantity_snapshot, counted_quantity, balance_version_snapshot, counted_at)
VALUES (
  '73000000-0000-4000-8000-000000000022',
  '73000000-0000-4000-8000-000000000002',
  '71000000-0000-4000-8000-000000000002',
  (SELECT id FROM public.stock_batches WHERE batch_number = 'YOG-01'),
  10,
  0,
  (SELECT version FROM public.batch_inventory_balances WHERE product_id = '71000000-0000-4000-8000-000000000002'),
  now()
);

-- Before posting opname (while expiry stock > 0 AND open stock count exists), disabling expiry_tracking MUST fail
SELECT throws_ok(
  $$SELECT public.rpc_set_feature_enabled('expiry_tracking', false)$$,
  '23514',
  NULL,
  'Cannot disable expiry_tracking while positive expiry batch stock exists'
);

-- Post recounted opname
SELECT is(
  (public.rpc_post_stock_count('73000000-0000-4000-8000-000000000002', '72000000-0000-4000-8000-000000000006', 'Opname bulanan')->>'status'),
  'posted',
  'Recounted stock count posts successfully with both positive and negative variances'
);

-- Idempotent replay on posted stock count
SELECT is(
  (public.rpc_post_stock_count('73000000-0000-4000-8000-000000000002', '72000000-0000-4000-8000-000000000006', 'Opname bulanan')->>'idempotent_replay')::boolean,
  true,
  'Idempotent replay on rpc_post_stock_count returns idempotent_replay = true'
);

SELECT is(
  (SELECT quantity_on_hand FROM public.inventory_balances WHERE product_id = '71000000-0000-4000-8000-000000000001'),
  21.0000::numeric(18,4),
  'Stock count positive variance updated OPN-REG-01 balance to 21'
);

SELECT is(
  (SELECT quantity_on_hand FROM public.inventory_balances WHERE product_id = '71000000-0000-4000-8000-000000000002'),
  0.0000::numeric(18,4),
  'Stock count negative variance updated OPN-EXP-01 aggregate balance to 0'
);

SELECT is(
  (SELECT quantity_on_hand FROM public.batch_inventory_balances WHERE product_id = '71000000-0000-4000-8000-000000000002'),
  0.0000::numeric(18,4),
  'Stock count negative variance updated OPN-EXP-01 batch balance to 0'
);

SELECT is(
  (public.rpc_reconcile_inventory_balance()->>'is_consistent')::boolean,
  true,
  'Reconciliation confirms 100% consistency after stock opname posting'
);

-- -----------------------------------------------------------------------------
-- 3. Feature flag disable dependencies (expiry_tracking, import_export, backup_restore, Coming Soon)
-- -----------------------------------------------------------------------------
-- Coming Soon feature key rejected (Master Spec K10)
SELECT throws_ok(
  $$SELECT public.rpc_set_feature_enabled('pos_sales', true)$$,
  '22023',
  NULL,
  'Coming Soon feature key (pos_sales) is rejected by rpc_set_feature_enabled'
);

-- Open stock count containing expiry product blocks disabling expiry_tracking even when stock = 0
INSERT INTO public.stock_counts (id, count_number, location_id, status, created_by)
VALUES ('73000000-0000-4000-8000-000000000003', 'OPN-2026-003', '00000000-0000-4000-8000-000000000201', 'draft', '70000000-0000-4000-8000-000000000001');

INSERT INTO public.stock_count_items (stock_count_id, product_id, batch_id, system_quantity_snapshot, counted_quantity, balance_version_snapshot)
VALUES (
  '73000000-0000-4000-8000-000000000003',
  '71000000-0000-4000-8000-000000000002',
  (SELECT id FROM public.stock_batches WHERE batch_number = 'YOG-01'),
  0,
  0,
  (SELECT version FROM public.batch_inventory_balances WHERE product_id = '71000000-0000-4000-8000-000000000002')
);

SELECT throws_ok(
  $$SELECT public.rpc_set_feature_enabled('expiry_tracking', false)$$,
  '23514',
  NULL,
  'Cannot disable expiry_tracking while an open stock count references an expiry-tracked product'
);

-- Cancel open draft stock count -> disabling expiry_tracking now succeeds!
DELETE FROM public.stock_counts WHERE id = '73000000-0000-4000-8000-000000000003';

SELECT is(
  (public.rpc_set_feature_enabled('expiry_tracking', false)->>'enabled')::boolean,
  false,
  'Disabling expiry_tracking succeeds once zero expiry stock and no open opname exist'
);

-- import_export disable dependency
SELECT is(
  (public.rpc_set_feature_enabled('import_export', true)->>'enabled')::boolean,
  true,
  'Enable import_export'
);

RESET ROLE;
INSERT INTO public.import_jobs (id, import_type, file_format, original_filename, storage_path, status, idempotency_key, created_by)
VALUES ('74000000-0000-4000-8000-000000000001', 'products', 'csv', 'products.csv', 'imports/p.csv', 'processing', gen_random_uuid(), '70000000-0000-4000-8000-000000000001');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '70000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"70000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT throws_ok(
  $$SELECT public.rpc_set_feature_enabled('import_export', false)$$,
  '23514',
  NULL,
  'Cannot disable import_export while an import job is processing'
);

RESET ROLE;
UPDATE public.import_jobs SET status = 'completed' WHERE id = '74000000-0000-4000-8000-000000000001';
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '70000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"70000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT is(
  (public.rpc_set_feature_enabled('import_export', false)->>'enabled')::boolean,
  false,
  'Disabling import_export succeeds after active import job finishes'
);

-- backup_restore disable dependency
SELECT is(
  (public.rpc_set_feature_enabled('backup_restore', true)->>'enabled')::boolean,
  true,
  'Enable backup_restore'
);

RESET ROLE;
INSERT INTO private.restore_sessions (id, backup_format_version, schema_version, app_version, archive_storage_path, archive_checksum_sha256, status, created_by)
VALUES ('75000000-0000-4000-8000-000000000001', '1.0', '20261213000900', '1.0.0', 'restore/r.zip', repeat('a', 64), 'staging', '70000000-0000-4000-8000-000000000001');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '70000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"70000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT throws_ok(
  $$SELECT public.rpc_set_feature_enabled('backup_restore', false)$$,
  '23514',
  NULL,
  'Cannot disable backup_restore while a restore session is active'
);

RESET ROLE;
UPDATE private.restore_sessions SET status = 'cancelled' WHERE id = '75000000-0000-4000-8000-000000000001';
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '70000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"70000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT is(
  (public.rpc_set_feature_enabled('backup_restore', false)->>'enabled')::boolean,
  false,
  'Disabling backup_restore succeeds after active restore session ends'
);

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
