-- =============================================================================
-- pgTAP Suite 11: Expired Stock Disposal Enforcement & Invariants (M4 Phase 2)
-- =============================================================================

BEGIN;

SELECT plan(30);

-- Setup Owner session
INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) VALUES (
  '00000000-0000-0000-0000-000000000000',
  'a1000000-0000-4000-8000-000000000001',
  'authenticated', 'authenticated', 'owner-exp@stockwise.local',
  '$2a$10$aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  now(), '{"provider":"email","providers":["email"]}'::jsonb,
  '{"full_name":"Expiry Owner"}'::jsonb, now(), now()
);

INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
VALUES ('a1000000-0000-4000-8000-000000000001', 'Expiry Owner', 'owner', 'id');

-- Create expiry-tracked product & non-expiry-tracked product
INSERT INTO public.products (id, sku, name, base_unit_id, purchase_price, selling_price, tracks_expiry)
VALUES
  (
    'a2000000-0000-4000-8000-000000000001',
    'EXP-TRACK-01',
    'Susu Segar UHT',
    '00000000-0000-4000-8000-000000000101',
    10000.0000, 15000.0000, true
  ),
  (
    'a2000000-0000-4000-8000-000000000002',
    'NON-EXP-01',
    'Piring Keramik',
    '00000000-0000-4000-8000-000000000101',
    20000.0000, 30000.0000, false
  );

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'a1000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"a1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- Enable expiry_tracking
SELECT lives_ok(
  $$SELECT public.rpc_set_feature_enabled('expiry_tracking', true, '{}'::jsonb)$$,
  'Enable expiry_tracking feature flag'
);

-- Seed 3 batches for EXP-TRACK-01:
--   1. B-PAST:   expiry = today - 2 (genuinely expired), qty 5
--   2. B-TODAY:  expiry = today     (due today, NOT expired), qty 4
--   3. B-FUTURE: expiry = today + 10 (not expired), qty 6
-- Plus opening stock for NON-EXP-01: qty 10
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in',
      'a3000000-0000-4000-8000-000000000001',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', 'a2000000-0000-4000-8000-000000000001',
          'entered_quantity', '5',
          'unit_cost', '10000',
          'batch_number', 'B-PAST',
          'expiry_date', to_char(((now() AT TIME ZONE 'Asia/Jakarta')::date - 2), 'YYYY-MM-DD')
        ),
        jsonb_build_object(
          'product_id', 'a2000000-0000-4000-8000-000000000001',
          'entered_quantity', '4',
          'unit_cost', '10000',
          'batch_number', 'B-TODAY',
          'expiry_date', to_char((now() AT TIME ZONE 'Asia/Jakarta')::date, 'YYYY-MM-DD')
        ),
        jsonb_build_object(
          'product_id', 'a2000000-0000-4000-8000-000000000001',
          'entered_quantity', '6',
          'unit_cost', '10000',
          'batch_number', 'B-FUTURE',
          'expiry_date', to_char(((now() AT TIME ZONE 'Asia/Jakarta')::date + 10), 'YYYY-MM-DD')
        ),
        jsonb_build_object(
          'product_id', 'a2000000-0000-4000-8000-000000000002',
          'entered_quantity', '10',
          'unit_cost', '20000'
        )
      ),
      NULL, NULL, 'SEED-EXP-01', NULL, 'Seed batches for expired disposal tests'
    )$$,
  'Seed past, today, future batches and non-expiry stock'
);

-- Baseline counts before invalid attempts
SELECT is(
  (SELECT count(*)::int FROM public.inventory_transactions),
  1,
  'Baseline transaction count is 1 before invalid disposal tests'
);

-- 1. Missing batch_id fails (22023)
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      'a3000000-0000-4000-8000-000000000002',
      '[{"product_id":"a2000000-0000-4000-8000-000000000001","entered_quantity":"2"}]'::jsonb,
      NULL, NULL, 'DISP-NO-BATCH', 'expired', 'Missing explicit batch'
    )$$,
  '22023',
  NULL,
  'Expired disposal without explicit batch_id is rejected'
);

-- 2. Future (not yet expired) batch fails (23514)
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      'a3000000-0000-4000-8000-000000000003',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', 'a2000000-0000-4000-8000-000000000001',
          'entered_quantity', '2',
          'batch_id', (SELECT id FROM public.stock_batches WHERE product_id = 'a2000000-0000-4000-8000-000000000001' AND batch_number = 'B-FUTURE')
        )
      ),
      NULL, NULL, 'DISP-FUTURE', 'expired', 'Attempt to dispose non-expired future batch'
    )$$,
  '23514',
  NULL,
  'Expired disposal rejects future non-expired batch'
);

-- 3. Current-day (expiring today) batch fails (23514)
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      'a3000000-0000-4000-8000-000000000004',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', 'a2000000-0000-4000-8000-000000000001',
          'entered_quantity', '2',
          'batch_id', (SELECT id FROM public.stock_batches WHERE product_id = 'a2000000-0000-4000-8000-000000000001' AND batch_number = 'B-TODAY')
        )
      ),
      NULL, NULL, 'DISP-TODAY', 'expired', 'Attempt to dispose batch expiring today'
    )$$,
  '23514',
  NULL,
  'Expired disposal rejects current-day (expiring today) batch'
);

-- 4. Product without tracks_expiry fails (23514)
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      'a3000000-0000-4000-8000-000000000005',
      '[{"product_id":"a2000000-0000-4000-8000-000000000002","entered_quantity":"2"}]'::jsonb,
      NULL, NULL, 'DISP-NON-EXP', 'expired', 'Attempt expired disposal on non-expiry product'
    )$$,
  '23514',
  NULL,
  'Expired disposal rejects product with tracks_expiry=false'
);

-- 5. Wrong transaction type (adjustment) with reason_code=expired fails (22023)
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'adjustment',
      'a3000000-0000-4000-8000-000000000006',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', 'a2000000-0000-4000-8000-000000000001',
          'entered_quantity', '2',
          'movement_direction', -1,
          'batch_id', (SELECT id FROM public.stock_batches WHERE product_id = 'a2000000-0000-4000-8000-000000000001' AND batch_number = 'B-PAST')
        )
      ),
      NULL, NULL, 'ADJ-EXP', 'expired', 'Attempt expired reason on adjustment'
    )$$,
  '22023',
  NULL,
  'reason_code=expired is rejected for adjustment transaction_type'
);

-- 6. Wrong transaction type (stock_in) with reason_code=expired fails (22023)
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in',
      'a3000000-0000-4000-8000-000000000007',
      '[{"product_id":"a2000000-0000-4000-8000-000000000002","entered_quantity":"1","unit_cost":"20000"}]'::jsonb,
      NULL, NULL, 'IN-EXP', 'expired', 'Attempt expired reason on stock_in'
    )$$,
  '22023',
  NULL,
  'reason_code=expired is rejected for stock_in transaction_type'
);

-- 7. Excess quantity (> batch balance 5) fails (23514)
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      'a3000000-0000-4000-8000-000000000008',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', 'a2000000-0000-4000-8000-000000000001',
          'entered_quantity', '6',
          'batch_id', (SELECT id FROM public.stock_batches WHERE product_id = 'a2000000-0000-4000-8000-000000000001' AND batch_number = 'B-PAST')
        )
      ),
      NULL, NULL, 'DISP-EXCESS', 'expired', 'Quantity exceeds expired batch balance'
    )$$,
  '23514',
  NULL,
  'Expired disposal rejects quantity exceeding batch balance'
);

-- 8. Ordinary Stock Out (sale) still rejects expired batch (explicit or FEFO shortfall)
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      'a3000000-0000-4000-8000-000000000009',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', 'a2000000-0000-4000-8000-000000000001',
          'entered_quantity', '2',
          'batch_id', (SELECT id FROM public.stock_batches WHERE product_id = 'a2000000-0000-4000-8000-000000000001' AND batch_number = 'B-PAST')
        )
      ),
      NULL, NULL, 'SALE-EXP-EXPLICIT', 'sale', 'Ordinary sale targeting expired batch'
    )$$,
  '23514',
  NULL,
  'Ordinary Stock Out explicitly targeting expired batch is rejected'
);

SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      'a3000000-0000-4000-8000-000000000010',
      '[{"product_id":"a2000000-0000-4000-8000-000000000001","entered_quantity":"11"}]'::jsonb,
      NULL, NULL, 'SALE-EXP-FEFO', 'sale', 'Ordinary sale exceeding non-expired 10 units'
    )$$,
  '23514',
  NULL,
  'Ordinary Stock Out FEFO skips expired batch and rejects shortfall beyond 10 eligible units'
);

-- 9. Invalid disposal attempts left ledger & balances completely unchanged
SELECT is(
  (SELECT count(*)::int FROM public.inventory_transactions),
  1,
  'All invalid disposal attempts left inventory_transactions count unchanged at 1'
);

SELECT is(
  (SELECT quantity_on_hand FROM public.inventory_balances WHERE product_id = 'a2000000-0000-4000-8000-000000000001'),
  15.0000::numeric(18,4),
  'Aggregate balance remained intact at 15 after all invalid attempts'
);

SELECT is(
  (
    SELECT bib.quantity_on_hand
    FROM public.batch_inventory_balances AS bib
    JOIN public.stock_batches AS sb ON sb.id = bib.batch_id
    WHERE sb.product_id = 'a2000000-0000-4000-8000-000000000001' AND sb.batch_number = 'B-PAST'
  ),
  5.0000::numeric(18,4),
  'B-PAST batch balance remained intact at 5 after all invalid attempts'
);

-- 10. Partial disposal (qty 3 of 5) with explicit expired batch_id succeeds
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      'a3000000-0000-4000-8000-000000000011',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', 'a2000000-0000-4000-8000-000000000001',
          'entered_quantity', '3',
          'batch_id', (SELECT id FROM public.stock_batches WHERE product_id = 'a2000000-0000-4000-8000-000000000001' AND batch_number = 'B-PAST')
        )
      ),
      NULL, NULL, 'DISP-PARTIAL-01', 'expired', 'Valid partial disposal of expired batch B-PAST'
    )$$,
  'Valid partial expired disposal (3 of 5) with explicit expired batch_id succeeds'
);

SELECT is(
  (
    SELECT bib.quantity_on_hand
    FROM public.batch_inventory_balances AS bib
    JOIN public.stock_batches AS sb ON sb.id = bib.batch_id
    WHERE sb.product_id = 'a2000000-0000-4000-8000-000000000001' AND sb.batch_number = 'B-PAST'
  ),
  2.0000::numeric(18,4),
  'B-PAST batch balance reduced from 5 to 2 after partial disposal of 3'
);

SELECT is(
  (SELECT count(*)::int FROM public.stock_movements),
  5,
  'Stock movement count before partial disposal replay is exactly 5 (4 seed + 1 partial disposal)'
);

-- 11. Partial disposal idempotent replay when remaining balance (2) < original requested quantity (3)
SELECT is(
  (
    SELECT (public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      'a3000000-0000-4000-8000-000000000011',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', 'a2000000-0000-4000-8000-000000000001',
          'entered_quantity', '3',
          'batch_id', (SELECT id FROM public.stock_batches WHERE product_id = 'a2000000-0000-4000-8000-000000000001' AND batch_number = 'B-PAST')
        )
      ),
      NULL, NULL, 'DISP-PARTIAL-01', 'expired', 'Valid partial disposal of expired batch B-PAST'
    )->>'idempotent_replay')::boolean
  ),
  true,
  'Replaying partial disposal (qty 3) with same key when remaining balance is 2 returns idempotent_replay=true'
);

SELECT is(
  (
    SELECT bib.quantity_on_hand
    FROM public.batch_inventory_balances AS bib
    JOIN public.stock_batches AS sb ON sb.id = bib.batch_id
    WHERE sb.product_id = 'a2000000-0000-4000-8000-000000000001' AND sb.batch_number = 'B-PAST'
  ),
  2.0000::numeric(18,4),
  'B-PAST remaining balance stayed 2 after partial disposal idempotent replay'
);

SELECT is(
  (SELECT count(*)::int FROM public.stock_movements),
  5,
  'Stock movement count after partial disposal replay remains identically 5 (no duplicate movement)'
);

-- 12. Same idempotency key with different payload MUST fail with SQLSTATE 23505 and create no movement
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      'a3000000-0000-4000-8000-000000000011',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', 'a2000000-0000-4000-8000-000000000001',
          'entered_quantity', '2',
          'batch_id', (SELECT id FROM public.stock_batches WHERE product_id = 'a2000000-0000-4000-8000-000000000001' AND batch_number = 'B-PAST')
        )
      ),
      NULL, NULL, 'DISP-PARTIAL-01', 'expired', 'Mutated payload reusing existing idempotency key'
    )$$,
  '23505',
  NULL,
  'Reusing same idempotency_key with a different expired disposal payload fails with 23505'
);

SELECT is(
  (SELECT count(*)::int FROM public.stock_movements),
  5,
  'Stock movement count remained 5 after 23505 idempotency conflict'
);

-- 13. Dispose remaining 2 units to deplete B-PAST to 0, then replay when balance is 0
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      'a3000000-0000-4000-8000-000000000012',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', 'a2000000-0000-4000-8000-000000000001',
          'entered_quantity', '2',
          'batch_id', (SELECT id FROM public.stock_batches WHERE product_id = 'a2000000-0000-4000-8000-000000000001' AND batch_number = 'B-PAST')
        )
      ),
      NULL, NULL, 'DISP-FINAL-01', 'expired', 'Final disposal depleting B-PAST to 0'
    )$$,
  'Disposing remaining 2 units of expired batch B-PAST succeeds'
);

SELECT is(
  (SELECT count(*)::int FROM public.stock_movements),
  6,
  'Stock movement count before full-depletion replay is 6'
);

SELECT is(
  (
    SELECT (public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      'a3000000-0000-4000-8000-000000000012',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', 'a2000000-0000-4000-8000-000000000001',
          'entered_quantity', '2',
          'batch_id', (SELECT id FROM public.stock_batches WHERE product_id = 'a2000000-0000-4000-8000-000000000001' AND batch_number = 'B-PAST')
        )
      ),
      NULL, NULL, 'DISP-FINAL-01', 'expired', 'Final disposal depleting B-PAST to 0'
    )->>'idempotent_replay')::boolean
  ),
  true,
  'Replaying full-depletion disposal with same key when batch balance is 0 returns idempotent_replay=true'
);

SELECT is(
  (SELECT count(*)::int FROM public.stock_movements),
  6,
  'Stock movement count after full-depletion replay remains identically 6'
);

SELECT is(
  (
    SELECT bib.quantity_on_hand
    FROM public.batch_inventory_balances AS bib
    JOIN public.stock_batches AS sb ON sb.id = bib.batch_id
    WHERE sb.product_id = 'a2000000-0000-4000-8000-000000000001' AND sb.batch_number = 'B-PAST'
  ),
  0.0000::numeric(18,4),
  'B-PAST batch balance reduced cleanly to 0'
);

SELECT is(
  (SELECT quantity_on_hand FROM public.inventory_balances WHERE product_id = 'a2000000-0000-4000-8000-000000000001'),
  10.0000::numeric(18,4),
  'Aggregate balance reduced to 10 (B-TODAY 4 + B-FUTURE 6 untouched)'
);

SELECT is(
  (SELECT (public.rpc_reconcile_inventory_balance()->>'is_consistent')::boolean),
  true,
  'rpc_reconcile_inventory_balance confirms 100% consistency after partial, conflict, and full-depletion replays'
);

SELECT * FROM finish();
ROLLBACK;
