-- =============================================================================
-- pgTAP Test Suite 05: FEFO Batch Allocation, Expiry Policy, Reversal &
--                      Ledger Reconciliation Discrepancy Detection
-- =============================================================================

BEGIN;

SELECT plan(26);

INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES ('60000000-0000-4000-8000-000000000001', 'fefo-owner@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now());

INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
VALUES ('60000000-0000-4000-8000-000000000001', 'Owner FEFO', 'owner', 'id');

INSERT INTO public.products (id, sku, name, base_unit_id, tracks_expiry)
VALUES ('61000000-0000-4000-8000-000000000001', 'EXP-MILK-01', 'Susu Segar 1L', '00000000-0000-4000-8000-000000000101', true);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '60000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"60000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- 1. Expiry-tracked product blocked when expiry_tracking feature is disabled
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in',
      '62000000-0000-4000-8000-000000000001',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', '61000000-0000-4000-8000-000000000001',
          'entered_quantity', '5',
          'unit_cost', '15000',
          'batch_number', 'B-EARLY',
          'expiry_date', (CURRENT_DATE + 10)::text
        )
      )
    )$$,
  '23514',
  NULL,
  'Expiry-tracked stock_in is rejected while expiry_tracking feature flag is disabled'
);

-- Enable expiry_tracking via audited RPC
SELECT is(
  (public.rpc_set_feature_enabled('expiry_tracking', true)->>'enabled')::boolean,
  true,
  'Owner enables expiry_tracking via rpc_set_feature_enabled'
);

-- Receive 4 batches: 1 expired, 2 with same earliest valid expiry (tie-break by received_at), 1 later expiry
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in',
      '62000000-0000-4000-8000-000000000002',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', '61000000-0000-4000-8000-000000000001',
          'entered_quantity', '5',
          'unit_cost', '10000',
          'batch_number', 'B-EXPIRED',
          'expiry_date', (CURRENT_DATE - 5)::text
        )
      )
    )$$,
  'Receive expired batch B-EXPIRED (qty 5)'
);

SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in',
      '62000000-0000-4000-8000-000000000003',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', '61000000-0000-4000-8000-000000000001',
          'entered_quantity', '4',
          'unit_cost', '12000',
          'batch_number', 'B-TIE-1',
          'expiry_date', (CURRENT_DATE + 10)::text
        )
      )
    )$$,
  'Receive earliest valid batch B-TIE-1 (qty 4)'
);

-- Force distinct received_at for deterministic tie-break check
RESET ROLE;
UPDATE public.stock_batches
SET received_at = now() - INTERVAL '2 hours'
WHERE batch_number = 'B-TIE-1';
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '60000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"60000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in',
      '62000000-0000-4000-8000-000000000004',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', '61000000-0000-4000-8000-000000000001',
          'entered_quantity', '6',
          'unit_cost', '12000',
          'batch_number', 'B-TIE-2',
          'expiry_date', (CURRENT_DATE + 10)::text
        )
      )
    )$$,
  'Receive second batch with identical expiry_date B-TIE-2 (qty 6)'
);

SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in',
      '62000000-0000-4000-8000-000000000005',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', '61000000-0000-4000-8000-000000000001',
          'entered_quantity', '10',
          'unit_cost', '14000',
          'batch_number', 'B-LATER',
          'expiry_date', (CURRENT_DATE + 45)::text
        )
      )
    )$$,
  'Receive later expiry batch B-LATER (qty 10)'
);

-- Conflicting expiry_date on existing batch_number is rejected
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in',
      '62000000-0000-4000-8000-000000000006',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', '61000000-0000-4000-8000-000000000001',
          'entered_quantity', '1',
          'unit_cost', '14000',
          'batch_number', 'B-LATER',
          'expiry_date', (CURRENT_DATE + 90)::text
        )
      )
    )$$,
  '23514',
  NULL,
  'Re-receiving existing batch_number with conflicting expiry_date is rejected'
);

-- 2. FEFO normal Stock Out (reason = sale, qty = 12): must skip B-EXPIRED and take 4(B-TIE-1) + 6(B-TIE-2) + 2(B-LATER)
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      '62000000-0000-4000-8000-000000000007',
      '[{"product_id":"61000000-0000-4000-8000-000000000001","entered_quantity":"12"}]'::jsonb,
      NULL, NULL, 'FEFO-SALE-01', 'sale', 'Normal FEFO sale'
    )$$,
  'Normal FEFO stock_out of 12 units spans 3 non-expired batches'
);

SELECT is(
  (
    SELECT bib.quantity_on_hand
    FROM public.batch_inventory_balances AS bib
    JOIN public.stock_batches AS sb ON sb.id = bib.batch_id
    WHERE sb.batch_number = 'B-EXPIRED'
  ),
  5.0000::numeric(18,4),
  'FEFO normal sale excluded expired batch B-EXPIRED (remained 5)'
);

SELECT is(
  (
    SELECT bib.quantity_on_hand
    FROM public.batch_inventory_balances AS bib
    JOIN public.stock_batches AS sb ON sb.id = bib.batch_id
    WHERE sb.batch_number = 'B-TIE-1'
  ),
  0.0000::numeric(18,4),
  'FEFO consumed earliest tie-break batch B-TIE-1 completely (0 remaining)'
);

SELECT is(
  (
    SELECT bib.quantity_on_hand
    FROM public.batch_inventory_balances AS bib
    JOIN public.stock_batches AS sb ON sb.id = bib.batch_id
    WHERE sb.batch_number = 'B-TIE-2'
  ),
  0.0000::numeric(18,4),
  'FEFO consumed second tie-break batch B-TIE-2 completely (0 remaining)'
);

SELECT is(
  (
    SELECT bib.quantity_on_hand
    FROM public.batch_inventory_balances AS bib
    JOIN public.stock_batches AS sb ON sb.id = bib.batch_id
    WHERE sb.batch_number = 'B-LATER'
  ),
  8.0000::numeric(18,4),
  'FEFO consumed 2 units from B-LATER (8 remaining)'
);

-- Normal sale requesting 9 units MUST fail because only 8 non-expired remain (even though 5 expired exist)
SELECT throws_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      '62000000-0000-4000-8000-000000000008',
      '[{"product_id":"61000000-0000-4000-8000-000000000001","entered_quantity":"9"}]'::jsonb,
      NULL, NULL, 'FEFO-SALE-02', 'sale', 'Must reject using expired batch'
    )$$,
  '23514',
  NULL,
  'Normal sale rejects allocation when only expired batch stock remains to cover shortfall'
);

-- Disposal with reason_code = expired successfully allocates explicitly selected B-EXPIRED
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out',
      '62000000-0000-4000-8000-000000000009',
      jsonb_build_array(
        jsonb_build_object(
          'product_id', '61000000-0000-4000-8000-000000000001',
          'entered_quantity', '5',
          'batch_id', (SELECT id FROM public.stock_batches WHERE product_id = '61000000-0000-4000-8000-000000000001' AND batch_number = 'B-EXPIRED')
        )
      ),
      NULL, NULL, 'DISP-EXP-01', 'expired', 'Pemusnahan batch kadaluarsa'
    )$$,
  'Disposal stock_out with reason_code=expired allocates explicitly selected expired batch B-EXPIRED'
);

SELECT is(
  (
    SELECT bib.quantity_on_hand
    FROM public.batch_inventory_balances AS bib
    JOIN public.stock_batches AS sb ON sb.id = bib.batch_id
    WHERE sb.batch_number = 'B-EXPIRED'
  ),
  0.0000::numeric(18,4),
  'Expired disposal reduced B-EXPIRED balance to 0'
);

-- 3. Reversal: reverse the 12-unit FEFO sale and confirm exact batch + aggregate restoration
SELECT lives_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '62000000-0000-4000-8000-000000000007'),
      '62000000-0000-4000-8000-000000000010',
      'input_error',
      'Pembatalan salah input penjualan'
    )$$,
  'Reversing multi-batch FEFO stock_out succeeds'
);

SELECT is(
  (SELECT quantity_on_hand FROM public.inventory_balances WHERE product_id = '61000000-0000-4000-8000-000000000001'),
  20.0000::numeric(18,4),
  'Reversal restored aggregate balance to 20 (8 + 12)'
);

SELECT is(
  (
    SELECT bib.quantity_on_hand
    FROM public.batch_inventory_balances AS bib
    JOIN public.stock_batches AS sb ON sb.id = bib.batch_id
    WHERE sb.batch_number = 'B-TIE-1'
  ),
  4.0000::numeric(18,4),
  'Reversal restored exact original batch allocation for B-TIE-1 (4)'
);

SELECT is(
  (
    SELECT bib.quantity_on_hand
    FROM public.batch_inventory_balances AS bib
    JOIN public.stock_batches AS sb ON sb.id = bib.batch_id
    WHERE sb.batch_number = 'B-LATER'
  ),
  10.0000::numeric(18,4),
  'Reversal restored exact original batch allocation for B-LATER (10)'
);

-- Reversal idempotent replay
SELECT is(
  (
    public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '62000000-0000-4000-8000-000000000007'),
      '62000000-0000-4000-8000-000000000010',
      'input_error',
      'Pembatalan salah input penjualan'
    )->>'idempotent_replay'
  )::boolean,
  true,
  'Reversal idempotent replay returns idempotent_replay = true'
);

-- Second reversal with new idempotency key is rejected
SELECT throws_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '62000000-0000-4000-8000-000000000007'),
      '62000000-0000-4000-8000-000000000011',
      'duplicate_attempt',
      'Should fail'
    )$$,
  '23505',
  NULL,
  'Double reversal of the same transaction is rejected (23505)'
);

-- Reversing a reversal transaction is rejected
SELECT throws_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '62000000-0000-4000-8000-000000000010'),
      '62000000-0000-4000-8000-000000000012',
      'reverse_reversal',
      'Should fail'
    )$$,
  '22023',
  NULL,
  'Reversing a reversal transaction is rejected (22023)'
);

-- Reversing stock_in B-EXPIRED (which was already disposed to 0) would cause negative batch stock -> rejected!
SELECT throws_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '62000000-0000-4000-8000-000000000002'),
      '62000000-0000-4000-8000-000000000013',
      'negative_check',
      'Must reject negative batch'
    )$$,
  '23514',
  NULL,
  'Reversal that would cause negative batch stock is rejected (23514)'
);

-- 4. Reconciliation confirms 100% ledger/balance/batch/value consistency
SELECT is(
  (public.rpc_reconcile_inventory_balance('61000000-0000-4000-8000-000000000001')->>'is_consistent')::boolean,
  true,
  'rpc_reconcile_inventory_balance confirms 100% consistency after FEFO + disposal + reversal'
);

-- Tamper balance directly as postgres to prove reconciliation detects aggregate & batch drift
RESET ROLE;
UPDATE public.inventory_balances
SET quantity_on_hand = quantity_on_hand + 1
WHERE product_id = '61000000-0000-4000-8000-000000000001';

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '60000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"60000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT is(
  (public.rpc_reconcile_inventory_balance('61000000-0000-4000-8000-000000000001')->>'is_consistent')::boolean,
  false,
  'rpc_reconcile_inventory_balance detects artificial balance drift (is_consistent = false)'
);

SELECT ok(
  (public.rpc_reconcile_inventory_balance('61000000-0000-4000-8000-000000000001')->>'discrepancy_count')::int >= 2,
  'rpc_reconcile_inventory_balance reports both aggregate ledger mismatch and expiry batch-sum mismatch'
);

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
