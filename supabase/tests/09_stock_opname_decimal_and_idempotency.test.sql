BEGIN;
SELECT plan(17);

-- Setup Owner & test products (pcs = integer-only, kg = decimal-allowed)
INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES ('44444444-4444-4444-8444-444444444444', 'owner-opname-001100@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now());

INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
VALUES ('44444444-4444-4444-8444-444444444444', 'Opname Regression Owner', 'owner', 'id');

INSERT INTO public.products (id, sku, name, base_unit_id, purchase_price, is_active)
VALUES
  ('00000000-0000-4000-8000-000000001101', 'OPN-PCS-1', 'Botol Air', '00000000-0000-4000-8000-000000000101', 2000, true),
  ('00000000-0000-4000-8000-000000001102', 'OPN-KG-1',  'Gula Pasir', '00000000-0000-4000-8000-000000000104', 15000, true);

-- Act as authenticated Owner
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"44444444-4444-4444-8444-444444444444","role":"authenticated"}', true);

-- Seed opening stock for both products
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
    'opening_stock',
    '10000000-0000-4000-8000-000000001101'::uuid,
    jsonb_build_array(
      jsonb_build_object('product_id', '00000000-0000-4000-8000-000000001101', 'entered_quantity', 10, 'unit_cost', 2000),
      jsonb_build_object('product_id', '00000000-0000-4000-8000-000000001102', 'entered_quantity', 5.5, 'unit_cost', 15000)
    )
  )$$,
  'Opening stock posted for integer and decimal products'
);

-- Create stock count session A (zero-variance test + decimal guard)
INSERT INTO public.stock_counts (id, count_number, location_id, status, created_by)
VALUES (
  '20000000-0000-4000-8000-000000001101',
  'SO-TEST-001100-A',
  '00000000-0000-4000-8000-000000000201',
  'counting',
  '44444444-4444-4444-8444-444444444444'
);

INSERT INTO public.stock_count_items (id, stock_count_id, product_id, system_quantity_snapshot, balance_version_snapshot)
SELECT
  '30000000-0000-4000-8000-000000001101',
  '20000000-0000-4000-8000-000000001101',
  ib.product_id,
  ib.quantity_on_hand,
  ib.version
FROM public.inventory_balances AS ib
WHERE ib.product_id = '00000000-0000-4000-8000-000000001101';

INSERT INTO public.stock_count_items (id, stock_count_id, product_id, system_quantity_snapshot, balance_version_snapshot)
SELECT
  '30000000-0000-4000-8000-000000001102',
  '20000000-0000-4000-8000-000000001101',
  ib.product_id,
  ib.quantity_on_hand,
  ib.version
FROM public.inventory_balances AS ib
WHERE ib.product_id = '00000000-0000-4000-8000-000000001102';

-- 1. Decimal counted_quantity on integer-only unit (pcs) MUST be rejected by trigger
SELECT throws_ok(
  $$UPDATE public.stock_count_items
    SET counted_quantity = 9.5
    WHERE id = '30000000-0000-4000-8000-000000001101'$$,
  '22023',
  NULL,
  'Decimal counted_quantity on integer-only unit (pcs) is rejected with SQLSTATE 22023'
);

-- 2. Decimal counted_quantity on decimal-allowed unit (kg) succeeds
SELECT lives_ok(
  $$UPDATE public.stock_count_items
    SET counted_quantity = 5.5
    WHERE id = '30000000-0000-4000-8000-000000001102'$$,
  'Decimal counted_quantity on decimal-allowed unit (kg) succeeds'
);

-- 3. Integer counted_quantity matching system snapshot (zero-variance opname) succeeds
SELECT lives_ok(
  $$UPDATE public.stock_count_items
    SET counted_quantity = 10
    WHERE id = '30000000-0000-4000-8000-000000001101'$$,
  'Whole number counted_quantity on integer-only unit succeeds'
);

-- 4. Draft stock count cannot set post_idempotency_key directly (constraint blocks)
SELECT throws_ok(
  $$UPDATE public.stock_counts
    SET post_idempotency_key = '90000000-0000-4000-8000-000000001101'
    WHERE id = '20000000-0000-4000-8000-000000001101'$$,
  '23514',
  NULL,
  'Direct client write of post_idempotency_key on open stock_count is rejected'
);

-- 5. Zero-variance posting records post_idempotency_key and succeeds
SELECT is(
  (public.rpc_post_stock_count(
    '20000000-0000-4000-8000-000000001101'::uuid,
    '90000000-0000-4000-8000-000000001101'::uuid,
    'Zero variance check'
  )->>'idempotent_replay')::boolean,
  false,
  'Initial zero-variance stock count posting returns idempotent_replay = false'
);

-- 6. Retrying the SAME zero-variance stock count with SAME idempotency_key returns idempotent replay
SELECT is(
  (public.rpc_post_stock_count(
    '20000000-0000-4000-8000-000000001101'::uuid,
    '90000000-0000-4000-8000-000000001101'::uuid,
    'Zero variance check'
  )->>'idempotent_replay')::boolean,
  true,
  'Retrying zero-variance stock count with identical idempotency_key succeeds as idempotent replay'
);

SELECT is(
  (public.rpc_post_stock_count(
    '20000000-0000-4000-8000-000000001101'::uuid,
    '90000000-0000-4000-8000-000000001101'::uuid,
    'Zero variance check'
  )->>'posted_transaction_id'),
  NULL,
  'Zero-variance idempotent replay preserves posted_transaction_id = NULL'
);

-- 7. Reusing the same idempotency_key with a DIFFERENT payload raises 23505
SELECT throws_ok(
  $$SELECT public.rpc_post_stock_count(
    '20000000-0000-4000-8000-000000001101'::uuid,
    '90000000-0000-4000-8000-000000001101'::uuid,
    'Different notes payload'
  )$$,
  '23505',
  NULL,
  'Reusing zero-variance post_idempotency_key with different payload raises 23505'
);

-- 8. Non-zero variance posting, safe idempotent replay, and double-post protection with different key
INSERT INTO public.stock_counts (id, count_number, location_id, status, created_by)
VALUES (
  '20000000-0000-4000-8000-000000001102',
  'SO-TEST-001100-B',
  '00000000-0000-4000-8000-000000000201',
  'counting',
  '44444444-4444-4444-8444-444444444444'
);

INSERT INTO public.stock_count_items (id, stock_count_id, product_id, system_quantity_snapshot, counted_quantity, balance_version_snapshot)
SELECT
  '30000000-0000-4000-8000-000000001103',
  '20000000-0000-4000-8000-000000001102',
  ib.product_id,
  ib.quantity_on_hand,
  8, -- variance -2 pcs
  ib.version
FROM public.inventory_balances AS ib
WHERE ib.product_id = '00000000-0000-4000-8000-000000001101';

SELECT is(
  (public.rpc_post_stock_count(
    '20000000-0000-4000-8000-000000001102'::uuid,
    '90000000-0000-4000-8000-000000001102'::uuid,
    'Non-zero variance post'
  )->>'idempotent_replay')::boolean,
  false,
  'Initial non-zero variance stock count posting returns idempotent_replay = false'
);

SELECT is(
  (public.rpc_post_stock_count(
    '20000000-0000-4000-8000-000000001102'::uuid,
    '90000000-0000-4000-8000-000000001102'::uuid,
    'Non-zero variance post'
  )->>'idempotent_replay')::boolean,
  true,
  'Retrying non-zero variance stock count with same key/payload returns idempotent replay'
);

SELECT is(
  (SELECT quantity_on_hand FROM public.inventory_balances WHERE product_id = '00000000-0000-4000-8000-000000001101'),
  8.0000::numeric(18,4),
  'Idempotent replay does not double-apply stock variance (balance stays 8 pcs)'
);

SELECT throws_ok(
  $$SELECT public.rpc_post_stock_count(
    '20000000-0000-4000-8000-000000001102'::uuid,
    '90000000-0000-4000-8000-000000001199'::uuid,
    'Concurrent second key attempt'
  )$$,
  '23514',
  NULL,
  'Second posting attempt with a different idempotency key is rejected because session is already posted'
);

SELECT is(
  (SELECT quantity_on_hand FROM public.inventory_balances WHERE product_id = '00000000-0000-4000-8000-000000001101'),
  8.0000::numeric(18,4),
  'Rejected duplicate posting leaves inventory balance unchanged at 8 pcs'
);

-- 9. Immutability trigger trg_stock_counts_protect_final remains active on posted & cancelled rows
RESET ROLE;

INSERT INTO public.stock_counts (id, count_number, location_id, status, created_by)
VALUES (
  '20000000-0000-4000-8000-000000001103',
  'SO-TEST-001100-C',
  '00000000-0000-4000-8000-000000000201',
  'cancelled',
  '44444444-4444-4444-8444-444444444444'
);

SELECT throws_ok(
  $$UPDATE public.stock_counts SET notes = 'Tampered posted' WHERE id = '20000000-0000-4000-8000-000000001102'$$,
  '42501',
  NULL,
  'Posted stock count remains strictly immutable under trg_stock_counts_protect_final'
);

SELECT throws_ok(
  $$UPDATE public.stock_counts SET notes = 'Tampered cancelled' WHERE id = '20000000-0000-4000-8000-000000001103'$$,
  '42501',
  NULL,
  'Cancelled stock count remains strictly immutable under trg_stock_counts_protect_final'
);

-- 10. Reconciliation invariant remains 100% consistent
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"44444444-4444-4444-8444-444444444444","role":"authenticated"}', true);

SELECT is(
  (public.rpc_reconcile_inventory_balance()->>'is_consistent')::boolean,
  true,
  'Inventory balance reconciliation remains consistent after opname hardening checks'
);

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
