-- =============================================================================
-- pgTAP Test Suite 04: RPC Authorization, Maintenance Gates, Unit Conversion,
--                      Weighted Average Cost, Idempotency & Atomic Rollback
-- =============================================================================

BEGIN;

SELECT plan(42);

-- Seed Owner + Non-Owner Auth users & test products
INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('50000000-0000-4000-8000-000000000001', 'm2-owner@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('50000000-0000-4000-8000-000000000002', 'm2-stranger@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now());

INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
VALUES ('50000000-0000-4000-8000-000000000001', 'Owner M2', 'owner', 'id');

-- Products: active non-expiry (pcs), active decimal (kg), archived product
INSERT INTO public.products (id, sku, name, base_unit_id, tracks_expiry, is_active, archived_at)
VALUES
  ('51000000-0000-4000-8000-000000000001', 'M2-SKU-01', 'Sabun Mandi', '00000000-0000-4000-8000-000000000101', false, true, NULL),
  ('51000000-0000-4000-8000-000000000002', 'M2-SKU-02', 'Gula Pasir', '00000000-0000-4000-8000-000000000104', false, true, NULL),
  ('51000000-0000-4000-8000-000000000003', 'M2-SKU-ARCH', 'Produk Arsip', '00000000-0000-4000-8000-000000000101', false, false, now());

-- Conversion: 1 box = 24 pcs for M2-SKU-01
INSERT INTO public.product_unit_conversions (product_id, from_unit_id, conversion_factor)
VALUES ('51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000102', 24);

-- -----------------------------------------------------------------------------
-- 1. Explicit REVOKE / GRANT privilege verification on all 5 public RPCs & helpers
-- -----------------------------------------------------------------------------
SELECT is(
  has_function_privilege('anon', 'public.rpc_create_and_post_inventory_transaction(text,uuid,jsonb,uuid,uuid,text,text,text)', 'EXECUTE'),
  false,
  'anon has NO EXECUTE on rpc_create_and_post_inventory_transaction'
);

SELECT is(
  has_function_privilege('public', 'public.rpc_create_and_post_inventory_transaction(text,uuid,jsonb,uuid,uuid,text,text,text)', 'EXECUTE'),
  false,
  'PUBLIC has NO EXECUTE on rpc_create_and_post_inventory_transaction'
);

SELECT is(
  has_function_privilege('authenticated', 'public.rpc_create_and_post_inventory_transaction(text,uuid,jsonb,uuid,uuid,text,text,text)', 'EXECUTE'),
  true,
  'authenticated has EXECUTE on rpc_create_and_post_inventory_transaction'
);

SELECT is(
  has_function_privilege('anon', 'public.rpc_reverse_inventory_transaction(uuid,uuid,text,text)', 'EXECUTE'),
  false,
  'anon has NO EXECUTE on rpc_reverse_inventory_transaction'
);

SELECT is(
  has_function_privilege('anon', 'public.rpc_post_stock_count(uuid,uuid,text)', 'EXECUTE'),
  false,
  'anon has NO EXECUTE on rpc_post_stock_count'
);

SELECT is(
  has_function_privilege('anon', 'public.rpc_set_feature_enabled(text,boolean,jsonb)', 'EXECUTE'),
  false,
  'anon has NO EXECUTE on rpc_set_feature_enabled'
);

SELECT is(
  has_function_privilege('anon', 'public.rpc_reconcile_inventory_balance(uuid,uuid)', 'EXECUTE'),
  false,
  'anon has NO EXECUTE on rpc_reconcile_inventory_balance'
);

SELECT is(
  has_function_privilege('authenticated', 'private.next_transaction_number(text)', 'EXECUTE'),
  false,
  'authenticated has NO direct EXECUTE on private.next_transaction_number'
);

SELECT is(
  has_function_privilege('authenticated', 'private.compute_request_hash(jsonb)', 'EXECUTE'),
  false,
  'authenticated has NO direct EXECUTE on private.compute_request_hash'
);

-- -----------------------------------------------------------------------------
-- 2. Runtime authorization: anon and non-Owner rejected on all RPCs
-- -----------------------------------------------------------------------------
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claims', '{}', true);

SELECT throws_ok(
  $$SELECT public.rpc_reconcile_inventory_balance()$$,
  '42501',
  NULL,
  'anon call to rpc_reconcile_inventory_balance is denied'
);

RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '50000000-0000-4000-8000-000000000002', true);
SELECT set_config('request.jwt.claims', '{"sub":"50000000-0000-4000-8000-000000000002","role":"authenticated"}', true);

SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'opening_stock',
      gen_random_uuid(),
      '[{"product_id":"51000000-0000-4000-8000-000000000001","entered_quantity":"10","unit_cost":"1000"}]'::jsonb
    )$$,
  '42501',
  NULL,
  'Non-Owner is rejected by rpc_create_and_post_inventory_transaction'
);

SELECT throws_ok(
  $$SELECT public.rpc_set_feature_enabled('barcode_scanner', true)$$,
  '42501',
  NULL,
  'Non-Owner is rejected by rpc_set_feature_enabled'
);

SELECT throws_ok(
  $$SELECT public.rpc_reconcile_inventory_balance()$$,
  '42501',
  NULL,
  'Non-Owner is rejected by rpc_reconcile_inventory_balance'
);

RESET ROLE;

-- -----------------------------------------------------------------------------
-- 3. Owner transactions: opening_stock, duplicate guard, archived guard, unit conversion & WAC
-- -----------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '50000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"50000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- Opening stock: 10 pcs @ 1000
SELECT is(
  (
    public.rpc_create_and_post_inventory_transaction(
      'opening_stock',
      '52000000-0000-4000-8000-000000000001',
      '[{"product_id":"51000000-0000-4000-8000-000000000001","entered_quantity":"10","unit_cost":"1000"}]'::jsonb
    )->>'idempotent_replay'
  )::boolean,
  false,
  'Owner posts opening_stock successfully'
);

-- Idempotent replay with same key & same payload returns idempotent_replay = true without duplicating stock
SELECT is(
  (
    public.rpc_create_and_post_inventory_transaction(
      'opening_stock',
      '52000000-0000-4000-8000-000000000001',
      '[{"product_id":"51000000-0000-4000-8000-000000000001","entered_quantity":"10","unit_cost":"1000"}]'::jsonb
    )->>'idempotent_replay'
  )::boolean,
  true,
  'Replaying same idempotency_key + payload returns idempotent_replay = true'
);

SELECT is(
  (SELECT quantity_on_hand FROM public.inventory_balances WHERE product_id = '51000000-0000-4000-8000-000000000001'),
  10.0000::numeric(18,4),
  'Idempotent replay did not double-increment inventory_balances'
);

-- Same idempotency key with different payload is rejected
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'opening_stock',
      '52000000-0000-4000-8000-000000000001',
      '[{"product_id":"51000000-0000-4000-8000-000000000001","entered_quantity":"20","unit_cost":"1000"}]'::jsonb
    )$$,
  '23505',
  NULL,
  'Reusing idempotency_key with different payload is rejected (23505)'
);

-- Duplicate opening_stock for same product/location with a new idempotency key is rejected
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'opening_stock',
      '52000000-0000-4000-8000-000000000002',
      '[{"product_id":"51000000-0000-4000-8000-000000000001","entered_quantity":"5","unit_cost":"1000"}]'::jsonb
    )$$,
  '23505',
  NULL,
  'Duplicate opening_stock for same product and location is rejected'
);

-- Archived product cannot receive stock_in
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in',
      '52000000-0000-4000-8000-000000000003',
      '[{"product_id":"51000000-0000-4000-8000-000000000003","entered_quantity":"5","unit_cost":"1000"}]'::jsonb
    )$$,
  '23514',
  NULL,
  'Archived product is rejected for stock_in'
);

-- Decimal quantity rejected for non-decimal unit (box)
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in',
      '52000000-0000-4000-8000-000000000004',
      '[{"product_id":"51000000-0000-4000-8000-000000000001","entered_quantity":"1.5","entered_unit_id":"00000000-0000-4000-8000-000000000102","unit_cost":"1300"}]'::jsonb
    )$$,
  '22023',
  NULL,
  'Decimal quantity is rejected for non-decimal unit (box)'
);

-- Stock In using unit conversion: 1 box (24 pcs) @ 1425 -> total qty = 34, val = 10000 + 34200 = 44200, avg = 1300.0000
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in',
      '52000000-0000-4000-8000-000000000005',
      '[{"product_id":"51000000-0000-4000-8000-000000000001","entered_quantity":"1","entered_unit_id":"00000000-0000-4000-8000-000000000102","unit_cost":"1425"}]'::jsonb
    )$$,
  'Stock In with unit conversion (1 box = 24 pcs) succeeds'
);

SELECT is(
  (SELECT quantity_on_hand FROM public.inventory_balances WHERE product_id = '51000000-0000-4000-8000-000000000001'),
  34.0000::numeric(18,4),
  'Unit conversion updated inventory_balances.quantity_on_hand to 34 pcs'
);

SELECT is(
  (SELECT average_unit_cost FROM public.inventory_balances WHERE product_id = '51000000-0000-4000-8000-000000000001'),
  1300.0000::numeric(18,4),
  'Moving weighted average cost updated accurately to 1300.0000'
);

SELECT is(
  (SELECT total_value FROM public.inventory_balances WHERE product_id = '51000000-0000-4000-8000-000000000001'),
  44200.0000::numeric(20,4),
  'Total inventory value updated accurately to 44200.0000'
);

-- -----------------------------------------------------------------------------
-- 4. Stock Out, average cost preservation, negative stock rejection & zero-balance policy
-- -----------------------------------------------------------------------------
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      '52000000-0000-4000-8000-000000000006',
      '[{"product_id":"51000000-0000-4000-8000-000000000001","entered_quantity":"14"}]'::jsonb,
      NULL,
      NULL,
      'SO-001',
      'sale',
      'Penjualan tunai'
    )$$,
  'Stock Out 14 pcs succeeds'
);

SELECT is(
  (SELECT quantity_on_hand FROM public.inventory_balances WHERE product_id = '51000000-0000-4000-8000-000000000001'),
  20.0000::numeric(18,4),
  'Stock Out reduced quantity_on_hand to 20 pcs'
);

SELECT is(
  (SELECT average_unit_cost FROM public.inventory_balances WHERE product_id = '51000000-0000-4000-8000-000000000001'),
  1300.0000::numeric(18,4),
  'Stock Out keeps average_unit_cost unchanged while stock > 0'
);

SELECT is(
  (SELECT total_value FROM public.inventory_balances WHERE product_id = '51000000-0000-4000-8000-000000000001'),
  26000.0000::numeric(20,4),
  'Stock Out updated total_value to 26000.0000'
);

-- Multi-item atomic rollback: item 1 (SKU-01 out 5) is valid, item 2 (SKU-02 out 1) has 0 stock -> full rollback
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      '52000000-0000-4000-8000-000000000007',
      '[
        {"product_id":"51000000-0000-4000-8000-000000000001","entered_quantity":"5"},
        {"product_id":"51000000-0000-4000-8000-000000000002","entered_quantity":"1"}
      ]'::jsonb,
      NULL,
      NULL,
      'SO-ROLLBACK',
      'sale',
      'Must roll back completely'
    )$$,
  '23514',
  NULL,
  'Multi-item Stock Out with insufficient stock on second item fails cleanly'
);

SELECT is(
  (SELECT quantity_on_hand FROM public.inventory_balances WHERE product_id = '51000000-0000-4000-8000-000000000001'),
  20.0000::numeric(18,4),
  'Atomic rollback preserved item #1 quantity_on_hand at 20 pcs'
);

SELECT is(
  (SELECT count(*)::int FROM public.inventory_transactions WHERE idempotency_key = '52000000-0000-4000-8000-000000000007'),
  0,
  'Atomic rollback left zero orphan inventory_transactions rows'
);

-- -----------------------------------------------------------------------------
-- 5. Adjustment rules (mandatory notes, avg cost fallback, zero-balance dust)
-- -----------------------------------------------------------------------------
-- Positive adjustment on zero-cost product (SKU-02) without unit_cost MUST fail
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'adjustment',
      '52000000-0000-4000-8000-000000000008',
      '[{"product_id":"51000000-0000-4000-8000-000000000002","entered_quantity":"3","movement_direction":1}]'::jsonb,
      NULL,
      NULL,
      NULL,
      'found',
      'Missing explicit unit cost on zero-balance item'
    )$$,
  '22023',
  NULL,
  'Positive adjustment without unit_cost rejected when existing average cost is 0'
);

-- Positive adjustment on SKU-01 without unit_cost reuses existing average_unit_cost (1300)
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'adjustment',
      '52000000-0000-4000-8000-000000000009',
      '[{"product_id":"51000000-0000-4000-8000-000000000001","entered_quantity":"2","movement_direction":1}]'::jsonb,
      NULL,
      NULL,
      NULL,
      'found',
      'Barang ditemukan di rak belakang'
    )$$,
  'Positive adjustment reuses existing average_unit_cost when unit_cost omitted'
);

SELECT is(
  (SELECT quantity_on_hand FROM public.inventory_balances WHERE product_id = '51000000-0000-4000-8000-000000000001'),
  22.0000::numeric(18,4),
  'Positive adjustment increased SKU-01 quantity_on_hand to 22'
);

-- Test zero-balance rounding dust absorption on decimal product SKU-02:
-- Receive 3 kg @ 3.333333... (use 3 kg @ 3.3333 => val 9.9999? Better: 1 kg @ 4 + 2 kg @ 3 => qty 3, val 10, avg 3.3333)
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'opening_stock',
      '52000000-0000-4000-8000-000000000010',
      '[{"product_id":"51000000-0000-4000-8000-000000000002","entered_quantity":"1","unit_cost":"4"}]'::jsonb
    )$$,
  'Decimal product opening_stock 1 kg @ 4 succeeds'
);

SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in',
      '52000000-0000-4000-8000-000000000011',
      '[{"product_id":"51000000-0000-4000-8000-000000000002","entered_quantity":"2","unit_cost":"3"}]'::jsonb
    )$$,
  'Decimal product stock_in 2 kg @ 3 succeeds (total 3 kg, val 10, avg 3.3333)'
);

SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      '52000000-0000-4000-8000-000000000012',
      '[{"product_id":"51000000-0000-4000-8000-000000000002","entered_quantity":"1"}]'::jsonb,
      NULL, NULL, NULL, 'sale', 'Out 1 kg'
    )$$,
  'Partial decimal stock_out 1 kg succeeds'
);

SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      '52000000-0000-4000-8000-000000000013',
      '[{"product_id":"51000000-0000-4000-8000-000000000002","entered_quantity":"2"}]'::jsonb,
      NULL, NULL, NULL, 'sale', 'Out remaining 2 kg'
    )$$,
  'Final decimal stock_out 2 kg reaches zero cleanly'
);

SELECT is(
  (SELECT (quantity_on_hand = 0 AND average_unit_cost = 0 AND total_value = 0) FROM public.inventory_balances WHERE product_id = '51000000-0000-4000-8000-000000000002'),
  true,
  'Zero-balance policy resets quantity, average_unit_cost, and total_value to 0'
);

SELECT is(
  (SELECT sum(value_delta) FROM public.stock_movements WHERE product_id = '51000000-0000-4000-8000-000000000002'),
  0.0000::numeric(20,4),
  'Zero-balance dust absorption keeps SUM(stock_movements.value_delta) = 0.0000'
);

-- -----------------------------------------------------------------------------
-- 6. Maintenance lock blocks mutating RPCs while allowing read-only reconciliation
-- -----------------------------------------------------------------------------
RESET ROLE;

UPDATE private.system_operations
SET
  operation_id = gen_random_uuid(),
  operation_type = 'backup',
  state = 'active',
  owner_id = '50000000-0000-4000-8000-000000000001',
  fencing_token = fencing_token + 1,
  started_at = now(),
  heartbeat_at = now(),
  lease_expires_at = now() + INTERVAL '5 minutes'
WHERE id = 1;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '50000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"50000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in',
      '52000000-0000-4000-8000-000000000014',
      '[{"product_id":"51000000-0000-4000-8000-000000000001","entered_quantity":"1","unit_cost":"1000"}]'::jsonb
    )$$,
  '55P03',
  NULL,
  'rpc_create_and_post_inventory_transaction is blocked during maintenance (55P03)'
);

SELECT is(
  (public.rpc_reconcile_inventory_balance()->>'is_consistent')::boolean,
  true,
  'rpc_reconcile_inventory_balance remains allowed during maintenance and confirms consistency'
);

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
