-- =============================================================================
-- pgTAP Test Suite 01: Complete 26-Table Schema, Seed Data & Integrity Constraints
-- =============================================================================

BEGIN;

SELECT plan(63);

-- -----------------------------------------------------------------------------
-- 1. Verify all 26 tables exist in their expected schemas (22 public + 4 private)
-- -----------------------------------------------------------------------------
SELECT has_table('public', 'profiles', 'Table 01: public.profiles exists');
SELECT has_table('public', 'business_settings', 'Table 02: public.business_settings exists');
SELECT has_table('public', 'feature_flags', 'Table 03: public.feature_flags exists');
SELECT has_table('public', 'categories', 'Table 04: public.categories exists');
SELECT has_table('public', 'units', 'Table 05: public.units exists');
SELECT has_table('public', 'products', 'Table 06: public.products exists');
SELECT has_table('public', 'product_barcodes', 'Table 07: public.product_barcodes exists');
SELECT has_table('public', 'product_unit_conversions', 'Table 08: public.product_unit_conversions exists');
SELECT has_table('public', 'suppliers', 'Table 09: public.suppliers exists');
SELECT has_table('public', 'locations', 'Table 10: public.locations exists');
SELECT has_table('public', 'stock_batches', 'Table 11: public.stock_batches exists');
SELECT has_table('public', 'inventory_transactions', 'Table 12: public.inventory_transactions exists');
SELECT has_table('public', 'inventory_transaction_items', 'Table 13: public.inventory_transaction_items exists');
SELECT has_table('public', 'inventory_transaction_item_allocations', 'Table 14: public.inventory_transaction_item_allocations exists');
SELECT has_table('public', 'stock_movements', 'Table 15: public.stock_movements exists');
SELECT has_table('public', 'inventory_balances', 'Table 16: public.inventory_balances exists');
SELECT has_table('public', 'batch_inventory_balances', 'Table 17: public.batch_inventory_balances exists');
SELECT has_table('public', 'stock_counts', 'Table 18: public.stock_counts exists');
SELECT has_table('public', 'stock_count_items', 'Table 19: public.stock_count_items exists');
SELECT has_table('public', 'import_jobs', 'Table 20: public.import_jobs exists');
SELECT has_table('private', 'import_job_rows', 'Table 21: private.import_job_rows exists');
SELECT has_table('public', 'backup_history', 'Table 22: public.backup_history exists');
SELECT has_table('public', 'audit_logs', 'Table 23: public.audit_logs exists');
SELECT has_table('private', 'restore_sessions', 'Table 24: private.restore_sessions exists');
SELECT has_table('private', 'restore_staging_records', 'Table 25: private.restore_staging_records exists');
SELECT has_table('private', 'system_operations', 'Table 26: private.system_operations exists');

-- -----------------------------------------------------------------------------
-- 2. Verify baseline seed data invariants
-- -----------------------------------------------------------------------------
SELECT is(
  (SELECT count(*)::int FROM public.business_settings WHERE id = 1 AND business_name = '' AND currency_code = 'IDR' AND timezone = 'Asia/Jakarta' AND onboarding_completed = false),
  1,
  'Seeded business_settings singleton has IDR, Asia/Jakarta, empty business_name, onboarding_completed=false'
);

SELECT is(
  (SELECT count(*)::int FROM public.feature_flags WHERE enabled = false),
  4,
  'Seeded feature_flags contains all 4 locked V1 modules disabled by default'
);

SELECT is(
  (SELECT count(*)::int FROM public.units WHERE is_active = true),
  8,
  'Seeded units contains 8 default measurement units'
);

SELECT is(
  (SELECT count(*)::int FROM public.locations WHERE name = 'Gudang Utama' AND code = 'MAIN' AND is_default = true AND is_active = true),
  1,
  'Seeded locations contains single default active location Gudang Utama'
);

SELECT is(
  (SELECT state FROM private.system_operations WHERE id = 1),
  'idle',
  'Seeded private.system_operations singleton starts in idle state'
);

-- -----------------------------------------------------------------------------
-- 3. Identity & configuration constraints
-- -----------------------------------------------------------------------------
INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('11111111-1111-4111-8111-111111111111', 'owner1@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('22222222-2222-4222-8222-222222222222', 'owner2@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now());

SELECT lives_ok(
  $$INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
    VALUES ('11111111-1111-4111-8111-111111111111', 'Budi Pemilik', 'owner', 'id')$$,
  'Inserting first Owner profile succeeds'
);

SELECT throws_ok(
  $$INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
    VALUES ('22222222-2222-4222-8222-222222222222', 'Second Owner', 'owner', 'id')$$,
  '23505',
  NULL,
  'Single-Owner invariant rejects second profile row'
);

SELECT throws_ok(
  $$UPDATE public.profiles SET role = 'staff' WHERE user_id = '11111111-1111-4111-8111-111111111111'$$,
  '23514',
  NULL,
  'profiles.role rejects non-owner role'
);

SELECT throws_ok(
  $$INSERT INTO public.business_settings (id, business_name) VALUES (2, 'Second Business')$$,
  '23514',
  NULL,
  'business_settings rejects id <> 1'
);

SELECT throws_ok(
  $$UPDATE public.business_settings SET onboarding_completed = true, onboarding_completed_at = now() WHERE id = 1$$,
  '23514',
  NULL,
  'business_settings rejects completing onboarding with empty business_name'
);

SELECT throws_ok(
  $$INSERT INTO public.feature_flags (feature_key, enabled) VALUES ('pos_sales', true)$$,
  '23514',
  NULL,
  'feature_flags rejects non-V1 future feature key'
);

-- -----------------------------------------------------------------------------
-- 4. Category hierarchy cycle protection
-- -----------------------------------------------------------------------------
INSERT INTO public.categories (id, name) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 'Minuman'),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', 'Minuman Dingin'),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', 'Teh Botol');

UPDATE public.categories SET parent_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1' WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
UPDATE public.categories SET parent_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2' WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';

SELECT throws_ok(
  $$UPDATE public.categories SET parent_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1' WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'$$,
  '23514',
  NULL,
  'categories rejects self-parenting'
);

SELECT throws_ok(
  $$UPDATE public.categories SET parent_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3' WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'$$,
  '23514',
  NULL,
  'categories rejects multi-hop hierarchy cycle (A -> B -> C -> A)'
);

-- -----------------------------------------------------------------------------
-- 5. Products, Barcodes, Unit Conversions & Locations constraints
-- -----------------------------------------------------------------------------
INSERT INTO public.products (id, sku, name, category_id, base_unit_id, purchase_price, selling_price, min_stock_level, tracks_expiry)
VALUES
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', 'SKU-001', 'Air Mineral 600ml', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', '00000000-0000-4000-8000-000000000101', 2500, 3500, 10, false),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', 'SKU-EXP-001', 'Susu UHT 1L', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', '00000000-0000-4000-8000-000000000101', 14000, 18000, 5, true);

SELECT throws_ok(
  $$INSERT INTO public.products (sku, name, base_unit_id)
    VALUES ('sku-001', 'Duplicate Case SKU', '00000000-0000-4000-8000-000000000101')$$,
  '23505',
  NULL,
  'products enforces case-insensitive unique SKU'
);

SELECT throws_ok(
  $$INSERT INTO public.products (sku, name, base_unit_id, is_active, archived_at)
    VALUES ('SKU-BAD-ARCH', 'Bad Archive', '00000000-0000-4000-8000-000000000101', false, NULL)$$,
  '23514',
  NULL,
  'products requires archived_at when is_active = false'
);

INSERT INTO public.product_barcodes (product_id, barcode, is_primary)
VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', '0089912345678', true);

SELECT is(
  (SELECT barcode FROM public.product_barcodes WHERE product_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'),
  '0089912345678',
  'product_barcodes preserves leading zeros in TEXT barcode'
);

SELECT throws_ok(
  $$INSERT INTO public.product_barcodes (product_id, barcode, is_primary)
    VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', '0089912345679', true)$$,
  '23505',
  NULL,
  'product_barcodes enforces at most one primary barcode per product'
);

SELECT throws_ok(
  $$INSERT INTO public.product_unit_conversions (product_id, from_unit_id, conversion_factor)
    VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', '00000000-0000-4000-8000-000000000101', 1)$$,
  '23514',
  NULL,
  'product_unit_conversions rejects duplicating base_unit conversion'
);

SELECT throws_ok(
  $$INSERT INTO public.product_unit_conversions (product_id, from_unit_id, conversion_factor)
    VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', '00000000-0000-4000-8000-000000000104', 1000)$$,
  '23514',
  NULL,
  'product_unit_conversions rejects incompatible dimensions (mass -> count)'
);

SELECT lives_ok(
  $$INSERT INTO public.product_unit_conversions (product_id, from_unit_id, conversion_factor)
    VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', '00000000-0000-4000-8000-000000000102', 24)$$,
  'product_unit_conversions accepts compatible dimension (box -> pcs)'
);

SELECT throws_ok(
  $$INSERT INTO public.locations (name, code, is_default, is_active)
    VALUES ('Gudang Cabang', 'BRANCH-1', false, true)$$,
  '23505',
  NULL,
  'locations V1 single active location invariant rejects second active warehouse'
);

-- -----------------------------------------------------------------------------
-- 6. Stock Batches, Balances, Transactions, Ledger & Immutability
-- -----------------------------------------------------------------------------
SELECT throws_ok(
  $$INSERT INTO public.stock_batches (product_id, batch_number, expiry_date)
    VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', 'B-INVALID', CURRENT_DATE + 30)$$,
  '23514',
  NULL,
  'stock_batches rejects batch creation for non-expiry product'
);

SELECT throws_ok(
  $$INSERT INTO public.stock_batches (product_id, batch_number, expiry_date)
    VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', 'B-NO-EXP', NULL)$$,
  '23514',
  NULL,
  'stock_batches rejects NULL expiry_date for expiry-tracked product'
);

INSERT INTO public.stock_batches (id, product_id, batch_number, expiry_date)
VALUES ('cccccccc-cccc-4ccc-8ccc-ccccccccccc1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', 'BATCH-2026-01', CURRENT_DATE + 60);

SELECT throws_ok(
  $$INSERT INTO public.inventory_balances (product_id, location_id, quantity_on_hand, average_unit_cost, total_value)
    VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', '00000000-0000-4000-8000-000000000201', -1, 2500, 0)$$,
  '23514',
  NULL,
  'inventory_balances rejects negative quantity_on_hand'
);

SELECT throws_ok(
  $$INSERT INTO public.inventory_balances (product_id, location_id, quantity_on_hand, average_unit_cost, total_value)
    VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', '00000000-0000-4000-8000-000000000201', 0, 2500, 100)$$,
  '23514',
  NULL,
  'inventory_balances enforces zero-balance total_value = 0'
);

SELECT throws_ok(
  $$INSERT INTO public.batch_inventory_balances (product_id, location_id, batch_id, quantity_on_hand)
    VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', '00000000-0000-4000-8000-000000000201', 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1', -5)$$,
  '23514',
  NULL,
  'batch_inventory_balances rejects negative quantity_on_hand'
);

SELECT throws_ok(
  $$INSERT INTO public.inventory_transactions (transaction_number, transaction_type, reason_code, created_by, posted_by, idempotency_key, request_hash)
    VALUES ('TRX-BAD-OUT', 'stock_out', NULL, '11111111-1111-4111-8111-111111111111', '11111111-1111-4111-8111-111111111111', gen_random_uuid(), 'abcdef1234567890')$$,
  '23514',
  NULL,
  'inventory_transactions requires valid reason_code for stock_out'
);

SELECT throws_ok(
  $$INSERT INTO public.inventory_transactions (transaction_number, transaction_type, reason_code, notes, created_by, posted_by, idempotency_key, request_hash)
    VALUES ('TRX-BAD-ADJ', 'adjustment', 'damaged', NULL, '11111111-1111-4111-8111-111111111111', '11111111-1111-4111-8111-111111111111', gen_random_uuid(), 'abcdef1234567890')$$,
  '23514',
  NULL,
  'inventory_transactions requires mandatory reason_code and notes for adjustment'
);

-- Insert a complete valid transaction + item + allocation + movement
INSERT INTO public.inventory_transactions (id, transaction_number, transaction_type, created_by, posted_by, idempotency_key, request_hash)
VALUES (
  'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
  'TRX-OPEN-0001',
  'opening_stock',
  '11111111-1111-4111-8111-111111111111',
  '11111111-1111-4111-8111-111111111111',
  'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
  'hash0123456789abcdef0123456789ab'
);

INSERT INTO public.inventory_transaction_items (id, transaction_id, product_id, location_id, entered_quantity, entered_unit_id, conversion_factor_snapshot, base_quantity, movement_direction, unit_cost)
VALUES (
  'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
  'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
  '00000000-0000-4000-8000-000000000201',
  10,
  '00000000-0000-4000-8000-000000000101',
  1,
  10,
  1,
  2500
);

INSERT INTO public.inventory_transaction_item_allocations (id, transaction_item_id, batch_id, allocated_quantity)
VALUES (
  'dddddddd-dddd-4ddd-8ddd-ddddddddddd3',
  'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
  NULL,
  10
);

INSERT INTO public.stock_movements (allocation_id, transaction_id, product_id, location_id, batch_id, quantity_delta, unit_cost_snapshot, value_delta)
VALUES (
  'dddddddd-dddd-4ddd-8ddd-ddddddddddd3',
  'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
  '00000000-0000-4000-8000-000000000201',
  NULL,
  10,
  2500,
  25000
);

SELECT throws_ok(
  $$UPDATE public.inventory_transactions SET notes = 'tampered' WHERE id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'$$,
  '42501',
  NULL,
  'inventory_transactions is immutable (UPDATE rejected)'
);

SELECT throws_ok(
  $$DELETE FROM public.stock_movements WHERE allocation_id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3'$$,
  '42501',
  NULL,
  'stock_movements is append-only (DELETE rejected)'
);

SELECT throws_ok(
  $$UPDATE public.stock_movements SET quantity_delta = 999 WHERE allocation_id = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3'$$,
  '42501',
  NULL,
  'stock_movements is append-only (UPDATE rejected)'
);

SELECT throws_ok(
  $$UPDATE public.products SET base_unit_id = '00000000-0000-4000-8000-000000000102' WHERE id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'$$,
  '23514',
  NULL,
  'products prevents changing base_unit_id after inventory history exists'
);

SELECT throws_ok(
  $$DELETE FROM public.products WHERE id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'$$,
  '42501',
  NULL,
  'products prevents physical deletion after inventory history exists'
);

-- -----------------------------------------------------------------------------
-- 7. Audit logs append-only & Stock Count generated variance + immutability
-- -----------------------------------------------------------------------------
INSERT INTO public.audit_logs (id, actor_id, action, entity_type, entity_id, details)
VALUES ('ffffffff-ffff-4fff-8fff-fffffffffff1', '11111111-1111-4111-8111-111111111111', 'test_event', 'product', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', '{}'::jsonb);

SELECT throws_ok(
  $$UPDATE public.audit_logs SET action = 'tampered' WHERE id = 'ffffffff-ffff-4fff-8fff-fffffffffff1'$$,
  '42501',
  NULL,
  'audit_logs is append-only (UPDATE rejected)'
);

SELECT throws_ok(
  $$DELETE FROM public.audit_logs WHERE id = 'ffffffff-ffff-4fff-8fff-fffffffffff1'$$,
  '42501',
  NULL,
  'audit_logs is append-only (DELETE rejected)'
);

INSERT INTO public.stock_counts (id, count_number, location_id, status, created_by)
VALUES ('99999999-9999-4999-8999-999999999991', 'OPN-0001', '00000000-0000-4000-8000-000000000201', 'counting', '11111111-1111-4111-8111-111111111111');

INSERT INTO public.stock_count_items (id, stock_count_id, product_id, batch_id, system_quantity_snapshot, counted_quantity, balance_version_snapshot)
VALUES ('99999999-9999-4999-8999-999999999992', '99999999-9999-4999-8999-999999999991', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', NULL, 10, 8, 1);

SELECT is(
  (SELECT variance_quantity FROM public.stock_count_items WHERE id = '99999999-9999-4999-8999-999999999992'),
  -2.0000::numeric(18,4),
  'stock_count_items computes generated variance_quantity = counted - system'
);

UPDATE public.stock_counts
SET status = 'posted', posted_by = '11111111-1111-4111-8111-111111111111', completed_at = now()
WHERE id = '99999999-9999-4999-8999-999999999991';

SELECT throws_ok(
  $$UPDATE public.stock_count_items SET counted_quantity = 10 WHERE id = '99999999-9999-4999-8999-999999999992'$$,
  '42501',
  NULL,
  'stock_count_items blocks editing after parent stock_count is posted'
);

SELECT * FROM finish();
ROLLBACK;
