-- =============================================================================
-- pgTAP Test Suite 07: Reversal Valuation Integrity, Exact-Inverse Ledger &
--                      Adversarial Reconciliation Regression Suite
-- =============================================================================

BEGIN;

SELECT plan(78);

INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES ('80000000-0000-4000-8000-000000000001', 'rev-audit-owner@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now());

INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
VALUES ('80000000-0000-4000-8000-000000000001', 'Owner Reversal Audit', 'owner', 'id');

INSERT INTO public.products (id, sku, name, base_unit_id, tracks_expiry)
VALUES
  ('81000000-0000-4000-8000-000000000001', 'REV-NEG-VAL',   'Item Negative Val Test',        '00000000-0000-4000-8000-000000000101', false),
  ('81000000-0000-4000-8000-000000000002', 'REV-ZERO-RES',  'Item Zero Residual Test',       '00000000-0000-4000-8000-000000000101', false),
  ('81000000-0000-4000-8000-000000000003', 'REV-EXP-VAL',   'Item Expiry Batch Test',        '00000000-0000-4000-8000-000000000101', true),
  ('81000000-0000-4000-8000-000000000004', 'REV-ADJ',       'Item Adjustment Test',          '00000000-0000-4000-8000-000000000101', false),
  ('81000000-0000-4000-8000-000000000005', 'REV-FREE',      'Item Zero Cost Test',           '00000000-0000-4000-8000-000000000101', false),
  ('81000000-0000-4000-8000-000000000006', 'REV-DUST-POS',  'Item +0.0001 Residual Test',    '00000000-0000-4000-8000-000000000101', false),
  ('81000000-0000-4000-8000-000000000007', 'REV-DUST-NEG',  'Item -0.0001 Residual Test',    '00000000-0000-4000-8000-000000000101', false),
  ('81000000-0000-4000-8000-000000000008', 'REV-ADV-VAL',   'Item Adv Altered Value Test',   '00000000-0000-4000-8000-000000000101', false),
  ('81000000-0000-4000-8000-000000000009', 'REV-ADV-COMP',  'Item Adv Compensating Test',    '00000000-0000-4000-8000-000000000101', false),
  ('81000000-0000-4000-8000-000000000010', 'REV-ADV-COST',  'Item Adv Altered Cost Test',    '00000000-0000-4000-8000-000000000101', false),
  ('81000000-0000-4000-8000-000000000011', 'REV-ADV-BATCH', 'Item Adv Wrong Batch Test',     '00000000-0000-4000-8000-000000000101', true),
  ('81000000-0000-4000-8000-000000000012', 'REV-NET-QTY',   'Item 2-Phase Net Qty Test',     '00000000-0000-4000-8000-000000000101', false),
  ('81000000-0000-4000-8000-000000000013', 'REV-NET-VAL',   'Item 2-Phase Net Val Test',     '00000000-0000-4000-8000-000000000101', false),
  ('81000000-0000-4000-8000-000000000014', 'REV-NET-OPN',   'Item 2-Phase Opname Test',      '00000000-0000-4000-8000-000000000101', true);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '80000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"80000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- Enable expiry_tracking for expiry batch scenarios
SELECT is(
  (public.rpc_set_feature_enabled('expiry_tracking', true)->>'enabled')::boolean,
  true,
  'Enable expiry_tracking for reversal regression tests'
);

-- =============================================================================
-- 1. Negative valuation rejection on qty > 0 (Audit Example A) + full rollback counts
-- =============================================================================
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000001',
      '[{"product_id":"81000000-0000-4000-8000-000000000001","entered_quantity":"10","unit_cost":"1000"}]'::jsonb
    )$$,
  'Example A T1: Stock In 10 @ 1000'
);

SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000002',
      '[{"product_id":"81000000-0000-4000-8000-000000000001","entered_quantity":"10","unit_cost":"3000"}]'::jsonb
    )$$,
  'Example A T2: Stock In 10 @ 3000 (qty=20, val=40000, avg=2000)'
);

SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out', '82000000-0000-4000-8000-000000000003',
      '[{"product_id":"81000000-0000-4000-8000-000000000001","entered_quantity":"8"}]'::jsonb,
      NULL, NULL, 'EX-A-OUT', 'sale', 'Out 8 @ 2000'
    )$$,
  'Example A T3: Stock Out 8 @ 2000 (qty=12, val=24000, avg=2000)'
);

-- Capture exact before counts across movements, items, allocations, audit_logs, and balance version
SELECT set_config('pgtap.before_mv_count',    (SELECT count(*)::text FROM public.stock_movements), true);
SELECT set_config('pgtap.before_item_count',  (SELECT count(*)::text FROM public.inventory_transaction_items), true);
SELECT set_config('pgtap.before_alloc_count', (SELECT count(*)::text FROM public.inventory_transaction_item_allocations), true);
SELECT set_config('pgtap.before_audit_count', (SELECT count(*)::text FROM public.audit_logs), true);
SELECT set_config('pgtap.before_bal_ver',     (SELECT version::text FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000001'), true);

-- Reversing T2 (-30000) against remaining value 24000 would yield -6000 -> MUST reject
SELECT throws_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000002'),
      '82000000-0000-4000-8000-000000000004',
      'test_neg_val',
      'Must reject negative valuation'
    )$$,
  '23514',
  NULL,
  'Reversing Stock In T2 when resulting total_value would be negative (-6000) is rejected (23514)'
);

SELECT is(
  (
    SELECT (
      (SELECT (quantity_on_hand = 12 AND total_value = 24000 AND average_unit_cost = 2000 AND version = current_setting('pgtap.before_bal_ver')::bigint)
       FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000001')
      AND (SELECT count(*)::int FROM public.inventory_transaction_item_allocations) = current_setting('pgtap.before_alloc_count')::int
    )
  ),
  true,
  'Atomic rollback left Example A balance values/version (qty=12, val=24000, avg=2000) and allocations intact'
);

SELECT is(
  (SELECT count(*)::int FROM public.inventory_transactions
   WHERE reversal_of_transaction_id = (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000002')),
  0,
  'Atomic rollback left zero reversal transaction headers for T2'
);

SELECT is(
  (SELECT count(*)::int FROM public.stock_movements),
  current_setting('pgtap.before_mv_count')::int,
  'Rejected reversal left stock_movements row count completely unchanged'
);

SELECT is(
  (SELECT count(*)::int FROM public.inventory_transaction_items),
  current_setting('pgtap.before_item_count')::int,
  'Rejected reversal left inventory_transaction_items row count completely unchanged'
);

SELECT is(
  (SELECT count(*)::int FROM public.audit_logs),
  current_setting('pgtap.before_audit_count')::int,
  'Rejected reversal left audit_logs row count completely unchanged'
);

-- =============================================================================
-- 2. Sequential reversal success (reverse Out T3 first, then reverse In T2)
-- =============================================================================
SELECT lives_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000003'),
      '82000000-0000-4000-8000-000000000005',
      'reverse_out_first',
      'Reverse T3 before reversing T2'
    )$$,
  'Sequential reversal step 1: reversing Stock Out T3 succeeds'
);

SELECT is(
  (SELECT (quantity_on_hand = 20 AND total_value = 40000 AND average_unit_cost = 2000)
   FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000001'),
  true,
  'Reversing T3 restored balance to qty=20, val=40000, avg=2000'
);

SELECT lives_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000002'),
      '82000000-0000-4000-8000-000000000006',
      'reverse_in_after_out',
      'Now T2 reversal succeeds cleanly'
    )$$,
  'Sequential reversal step 2: reversing Stock In T2 succeeds after T3 is reversed'
);

SELECT is(
  (SELECT (quantity_on_hand = 10 AND total_value = 10000 AND average_unit_cost = 1000)
   FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000001'),
  true,
  'Sequential reversal restored exact pre-T2 balance (qty=10, val=10000, avg=1000)'
);

-- Exact-inverse ledger assertion on T2 reversal movement
SELECT is(
  (
    SELECT (
      rev.quantity_delta = -orig.quantity_delta
      AND rev.value_delta = -orig.value_delta
      AND rev.unit_cost_snapshot = orig.unit_cost_snapshot
      AND rev.value_delta = -30000.0000::numeric(20,4)
    )
    FROM public.stock_movements AS orig
    JOIN public.inventory_transactions AS orig_tx ON orig_tx.id = orig.transaction_id
    JOIN public.inventory_transactions AS rev_tx ON rev_tx.reversal_of_transaction_id = orig_tx.id
    JOIN public.stock_movements AS rev ON rev.transaction_id = rev_tx.id
    WHERE orig_tx.idempotency_key = '82000000-0000-4000-8000-000000000002'
  ),
  true,
  'T2 reversal stock_movement is exact inverse (-10 qty, 3000 unit_cost_snapshot, -30000 value_delta)'
);

-- =============================================================================
-- 3. Zero-quantity non-zero residual valuation rejection (Audit Examples B1 & B2)
-- =============================================================================
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000011',
      '[{"product_id":"81000000-0000-4000-8000-000000000002","entered_quantity":"10","unit_cost":"1000"}]'::jsonb
    )$$,
  'Example B T1: Stock In 10 @ 1000'
);

SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000012',
      '[{"product_id":"81000000-0000-4000-8000-000000000002","entered_quantity":"10","unit_cost":"3000"}]'::jsonb
    )$$,
  'Example B T2: Stock In 10 @ 3000'
);

SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out', '82000000-0000-4000-8000-000000000013',
      '[{"product_id":"81000000-0000-4000-8000-000000000002","entered_quantity":"10"}]'::jsonb,
      NULL, NULL, 'EX-B-OUT', 'sale', 'Out 10 @ 2000'
    )$$,
  'Example B T3: Stock Out 10 @ 2000 (qty=10, val=20000)'
);

-- Example B1: Reverse T2 (-30000) -> qty=0, val=-10000 -> MUST reject
SELECT throws_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000012'),
      '82000000-0000-4000-8000-000000000014',
      'zero_qty_deficit',
      'Must reject negative residual at zero qty'
    )$$,
  '23514',
  NULL,
  'Zero-quantity reversal with negative value deficit (-10000) is rejected (23514)'
);

-- Example B2: Reverse T1 (-10000) -> qty=0, val=+10000 -> MUST reject (no silent rewrite!)
SELECT throws_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000011'),
      '82000000-0000-4000-8000-000000000015',
      'zero_qty_surplus',
      'Must reject positive residual at zero qty'
    )$$,
  '23514',
  NULL,
  'Zero-quantity reversal with positive value residual (+10000) is rejected (23514)'
);

SELECT is(
  (SELECT (quantity_on_hand = 10 AND total_value = 20000 AND average_unit_cost = 2000)
   FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000002'),
  true,
  'Atomic rollback preserved Example B balance (qty=10, val=20000, avg=2000)'
);

-- Reverse T3 -> T2 -> T1 sequentially reaches exact (qty=0, val=0, avg=0) cleanly
SELECT lives_ok(
  $$
    SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000013'),
      '82000000-0000-4000-8000-000000000016', 'seq_1', 'Reverse T3'
    );
    SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000012'),
      '82000000-0000-4000-8000-000000000017', 'seq_2', 'Reverse T2'
    );
    SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000011'),
      '82000000-0000-4000-8000-000000000018', 'seq_3', 'Reverse T1'
    );
  $$,
  'Sequential reversal T3 -> T2 -> T1 reaches exact zero quantity and exact zero value'
);

SELECT is(
  (SELECT (quantity_on_hand = 0 AND total_value = 0 AND average_unit_cost = 0)
   FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000002'),
  true,
  'Final Example B balance is exactly qty=0, val=0, avg=0'
);

-- =============================================================================
-- 3B. Exact NUMERIC(20,4) zero-quantity residual rejection at 0.0001 precision (+0.0001 & -0.0001)
-- =============================================================================
-- Positive +0.0001 residual:
--   T1: In 2 @ 10.0000 (+20.0000)
--   T2: In 1 @ 10.0002 (+10.0002) -> qty=3, val=30.0002, avg=10.0001
--   T3: Out 1 @ 10.0001 (-10.0001) -> qty=2, val=20.0001, avg=10.0001
--   Reverse T1 (-2 qty, -20.0000 val) -> qty=0, val=+0.0001 -> MUST REJECT (no silent dust absorption!)
SELECT lives_ok(
  $$
    SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000051',
      '[{"product_id":"81000000-0000-4000-8000-000000000006","entered_quantity":"2","unit_cost":"10.0000"}]'::jsonb
    );
    SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000052',
      '[{"product_id":"81000000-0000-4000-8000-000000000006","entered_quantity":"1","unit_cost":"10.0002"}]'::jsonb
    );
    SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out', '82000000-0000-4000-8000-000000000053',
      '[{"product_id":"81000000-0000-4000-8000-000000000006","entered_quantity":"1"}]'::jsonb,
      NULL, NULL, 'DUST-POS-OUT', 'sale', 'Leaves qty=2, val=20.0001'
    );
  $$,
  'Setup +0.0001 zero-quantity residual scenario (qty=2, val=20.0001)'
);

SELECT set_config('pgtap.dust_mv_count',   (SELECT count(*)::text FROM public.stock_movements), true);
SELECT set_config('pgtap.dust_item_count', (SELECT count(*)::text FROM public.inventory_transaction_items), true);
SELECT set_config('pgtap.dust_audit_count',(SELECT count(*)::text FROM public.audit_logs), true);

SELECT throws_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000051'),
      '82000000-0000-4000-8000-000000000054',
      'dust_pos_reject',
      'Must reject +0.0001 residual at qty=0'
    )$$,
  '23514',
  NULL,
  'Zero-quantity reversal leaving exact +0.0001 NUMERIC(20,4) residual is rejected (23514)'
);

SELECT is(
  (
    SELECT (
      (SELECT count(*)::int FROM public.stock_movements) = current_setting('pgtap.dust_mv_count')::int
      AND (SELECT count(*)::int FROM public.inventory_transaction_items) = current_setting('pgtap.dust_item_count')::int
      AND (SELECT count(*)::int FROM public.audit_logs) = current_setting('pgtap.dust_audit_count')::int
      AND (SELECT total_value FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000006') = 20.0001::numeric(20,4)
    )
  ),
  true,
  'Rejected +0.0001 residual reversal left movements, items, audit_logs, and balance untouched'
);

-- Negative -0.0001 residual:
--   T1: In 1 @ 10.0000 (+10.0000)
--   T2: In 2 @ 10.0001 (+20.0002) -> qty=3, val=30.0002, avg=10.0001
--   T3: Out 1 @ 10.0001 (-10.0001) -> qty=2, val=20.0001, avg=10.0001
--   Reverse T2 (-2 qty, -20.0002 val) -> qty=0, val=-0.0001 -> MUST REJECT!
SELECT lives_ok(
  $$
    SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000055',
      '[{"product_id":"81000000-0000-4000-8000-000000000007","entered_quantity":"1","unit_cost":"10.0000"}]'::jsonb
    );
    SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000056',
      '[{"product_id":"81000000-0000-4000-8000-000000000007","entered_quantity":"2","unit_cost":"10.0001"}]'::jsonb
    );
    SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out', '82000000-0000-4000-8000-000000000057',
      '[{"product_id":"81000000-0000-4000-8000-000000000007","entered_quantity":"1"}]'::jsonb,
      NULL, NULL, 'DUST-NEG-OUT', 'sale', 'Leaves qty=2, val=20.0001'
    );
  $$,
  'Setup -0.0001 zero-quantity residual scenario (qty=2, val=20.0001)'
);

SELECT throws_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000056'),
      '82000000-0000-4000-8000-000000000058',
      'dust_neg_reject',
      'Must reject -0.0001 residual at qty=0'
    )$$,
  '23514',
  NULL,
  'Zero-quantity reversal leaving exact -0.0001 NUMERIC(20,4) deficit is rejected (23514)'
);

-- =============================================================================
-- 4. Expiry-tracked batch Stock In reversal rejection on negative value (Audit Example C)
-- =============================================================================
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000021',
      jsonb_build_array(jsonb_build_object(
        'product_id','81000000-0000-4000-8000-000000000003','entered_quantity','10','unit_cost','1000',
        'batch_number','EXP-B1','expiry_date',(CURRENT_DATE + 10)::text
      ))
    )$$,
  'Example C T1: Stock In EXP-B1 10 @ 1000'
);

SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000022',
      jsonb_build_array(jsonb_build_object(
        'product_id','81000000-0000-4000-8000-000000000003','entered_quantity','10','unit_cost','3000',
        'batch_number','EXP-B2','expiry_date',(CURRENT_DATE + 60)::text
      ))
    )$$,
  'Example C T2: Stock In EXP-B2 10 @ 3000'
);

SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out', '82000000-0000-4000-8000-000000000023',
      '[{"product_id":"81000000-0000-4000-8000-000000000003","entered_quantity":"8"}]'::jsonb,
      NULL, NULL, 'EX-C-FEFO', 'sale', 'FEFO consumes 8 from EXP-B1'
    )$$,
  'Example C T3: FEFO Stock Out 8 from EXP-B1 (EXP-B1=2, EXP-B2=10, agg val=24000)'
);

-- Capture exact before state across ALL 7 tables (including aggregate & batch balance values/versions)
SELECT set_config('pgtap.exp_tx_count',    (SELECT count(*)::text FROM public.inventory_transactions), true);
SELECT set_config('pgtap.exp_item_count',  (SELECT count(*)::text FROM public.inventory_transaction_items), true);
SELECT set_config('pgtap.exp_alloc_count', (SELECT count(*)::text FROM public.inventory_transaction_item_allocations), true);
SELECT set_config('pgtap.exp_mv_count',    (SELECT count(*)::text FROM public.stock_movements), true);
SELECT set_config('pgtap.exp_audit_count', (SELECT count(*)::text FROM public.audit_logs), true);
SELECT set_config('pgtap.exp_agg_ver',     (SELECT version::text FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000003'), true);
SELECT set_config('pgtap.exp_b1_ver',      (SELECT bib.version::text FROM public.batch_inventory_balances bib JOIN public.stock_batches sb ON sb.id = bib.batch_id WHERE sb.batch_number = 'EXP-B1'), true);
SELECT set_config('pgtap.exp_b2_ver',      (SELECT bib.version::text FROM public.batch_inventory_balances bib JOIN public.stock_batches sb ON sb.id = bib.batch_id WHERE sb.batch_number = 'EXP-B2'), true);

-- Even though EXP-B2 still has 10 units physically, reversing T2 (-30000) makes agg value -6000 -> MUST reject
SELECT throws_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000022'),
      '82000000-0000-4000-8000-000000000024',
      'exp_neg_val',
      'Must reject batch Stock In reversal causing negative aggregate value'
    )$$,
  '23514',
  NULL,
  'Expiry batch Stock In reversal causing negative aggregate valuation is rejected even when batch qty is intact'
);

SELECT is(
  (
    SELECT (
      (SELECT count(*)::int FROM public.inventory_transactions) = current_setting('pgtap.exp_tx_count')::int
      AND (SELECT count(*)::int FROM public.inventory_transaction_items) = current_setting('pgtap.exp_item_count')::int
      AND (SELECT count(*)::int FROM public.inventory_transaction_item_allocations) = current_setting('pgtap.exp_alloc_count')::int
      AND (SELECT count(*)::int FROM public.stock_movements) = current_setting('pgtap.exp_mv_count')::int
      AND (SELECT count(*)::int FROM public.audit_logs) = current_setting('pgtap.exp_audit_count')::int
      AND (SELECT (quantity_on_hand = 12 AND total_value = 24000 AND average_unit_cost = 2000 AND version = current_setting('pgtap.exp_agg_ver')::bigint)
           FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000003')
      AND (SELECT (bib.quantity_on_hand = 2 AND bib.version = current_setting('pgtap.exp_b1_ver')::bigint)
           FROM public.batch_inventory_balances bib JOIN public.stock_batches sb ON sb.id = bib.batch_id WHERE sb.batch_number = 'EXP-B1')
      AND (SELECT (bib.quantity_on_hand = 10 AND bib.version = current_setting('pgtap.exp_b2_ver')::bigint)
           FROM public.batch_inventory_balances bib JOIN public.stock_batches sb ON sb.id = bib.batch_id WHERE sb.batch_number = 'EXP-B2')
    )
  ),
  true,
  'Atomic rollback preserved all 7 tables and exact aggregate/batch balance values & versions (EXP-B1=2, EXP-B2=10, agg=12/24000/2000)'
);

-- =============================================================================
-- 5. Positive & Negative Adjustment Reversal
-- =============================================================================
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'opening_stock', '82000000-0000-4000-8000-000000000031',
      '[{"product_id":"81000000-0000-4000-8000-000000000004","entered_quantity":"10","unit_cost":"1000"}]'::jsonb
    )$$,
  'Adjustment scenario: opening_stock 10 @ 1000'
);

SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'adjustment', '82000000-0000-4000-8000-000000000032',
      '[{"product_id":"81000000-0000-4000-8000-000000000004","entered_quantity":"10","movement_direction":1,"unit_cost":"3000"}]'::jsonb,
      NULL, NULL, NULL, 'found', 'Positive adjustment +10 @ 3000'
    )$$,
  'Adjustment scenario: positive adjustment +10 @ 3000 (qty=20, val=40000, avg=2000)'
);

SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'adjustment', '82000000-0000-4000-8000-000000000033',
      '[{"product_id":"81000000-0000-4000-8000-000000000004","entered_quantity":"8","movement_direction":-1}]'::jsonb,
      NULL, NULL, NULL, 'damaged', 'Negative adjustment -8 @ 2000'
    )$$,
  'Adjustment scenario: negative adjustment -8 @ 2000 (qty=12, val=24000, avg=2000)'
);

SELECT throws_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000032'),
      '82000000-0000-4000-8000-000000000034',
      'adj_pos_neg_val',
      'Must reject positive adjustment reversal causing negative value'
    )$$,
  '23514',
  NULL,
  'Positive adjustment reversal causing negative valuation is rejected (23514)'
);

SELECT lives_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000033'),
      '82000000-0000-4000-8000-000000000035',
      'rev_neg_adj',
      'Reverse negative adjustment first'
    )$$,
  'Negative adjustment reversal succeeds and restores qty=20, val=40000'
);

SELECT lives_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000032'),
      '82000000-0000-4000-8000-000000000036',
      'rev_pos_adj',
      'Now positive adjustment reversal succeeds'
    )$$,
  'Positive adjustment reversal succeeds sequentially after negative adjustment reversal'
);

SELECT is(
  (SELECT (quantity_on_hand = 10 AND total_value = 10000 AND average_unit_cost = 1000)
   FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000004'),
  true,
  'Adjustment reversals restored exact original balance (qty=10, val=10000, avg=1000)'
);

-- =============================================================================
-- 6. Legitimate zero-cost inventory remains supported (no Guard 5)
-- =============================================================================
SELECT lives_ok(
  $$
    SELECT public.rpc_create_and_post_inventory_transaction(
      'opening_stock', '82000000-0000-4000-8000-000000000041',
      '[{"product_id":"81000000-0000-4000-8000-000000000005","entered_quantity":"5","unit_cost":"0"}]'::jsonb
    );
    SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000042',
      '[{"product_id":"81000000-0000-4000-8000-000000000005","entered_quantity":"5","unit_cost":"1000"}]'::jsonb
    );
    SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000042'),
      '82000000-0000-4000-8000-000000000043',
      'rev_paid_in',
      'Leaves 5 legitimate zero-cost units'
    );
  $$,
  'Reversing paid Stock In leaving legitimate zero-cost inventory succeeds'
);

SELECT is(
  (SELECT (quantity_on_hand = 5 AND total_value = 0 AND average_unit_cost = 0)
   FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000005'),
  true,
  'Legitimate zero-cost inventory keeps qty=5, total_value=0, average_unit_cost=0'
);

-- =============================================================================
-- 6B. 2-Phase Net-Effect Reversal: Normal Multi-Item Adjustment (+8 then -12)
--     Initial +10 @ 10000 -> Adjustment [+8 @ 10000, -12] -> qty=6, val=60000
--     Reversal has intermediate -2 qty if checked per-row, but valid net +4 -> 10!
-- =============================================================================
SELECT lives_ok(
  $$
    SELECT public.rpc_create_and_post_inventory_transaction(
      'opening_stock', '82000000-0000-4000-8000-000000000101',
      '[{"product_id":"81000000-0000-4000-8000-000000000012","entered_quantity":"10","unit_cost":"10000"}]'::jsonb
    );
    SELECT public.rpc_create_and_post_inventory_transaction(
      'adjustment', '82000000-0000-4000-8000-000000000102',
      '[
        {"product_id":"81000000-0000-4000-8000-000000000012","entered_quantity":"8","movement_direction":1,"unit_cost":"10000"},
        {"product_id":"81000000-0000-4000-8000-000000000012","entered_quantity":"12","movement_direction":-1}
      ]'::jsonb,
      NULL, NULL, 'ADJ-NET-QTY', 'recount', 'Multi-item opposite-direction adjustment (+8, -12)'
    );
  $$,
  '6B setup: initial +10 @ 10000 and multi-item adjustment [+8, -12]'
);

SELECT is(
  (SELECT (quantity_on_hand = 6 AND total_value = 60000 AND average_unit_cost = 10000)
   FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000012'),
  true,
  '6B pre-reversal balance is qty=6, val=60000, avg=10000'
);

SELECT set_config(
  'pgtap.net_qty_ver_before',
  (SELECT version::text FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000012'),
  true
);

SELECT lives_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000102'),
      '82000000-0000-4000-8000-000000000103',
      'rev_multi_dir_qty',
      '2-phase reversal succeeds despite intermediate -2 qty'
    )$$,
  '6B: 2-phase reversal of [+8, -12] adjustment succeeds cleanly'
);

SELECT is(
  (SELECT (quantity_on_hand = 10 AND total_value = 100000 AND average_unit_cost = 10000)
   FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000012'),
  true,
  '6B: reversal restored exact pre-adjustment balance (qty=10, val=100000, avg=10000)'
);

SELECT is(
  (SELECT version FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000012'),
  current_setting('pgtap.net_qty_ver_before')::bigint + 1,
  '6B: Phase 2 applied aggregate balance update exactly ONCE (version + 1)'
);

SELECT is(
  (
    WITH orig AS (
      SELECT
        row_number() OVER (
          ORDER BY sm.product_id, sm.location_id, sm.batch_id NULLS FIRST, sm.quantity_delta, sm.value_delta, sm.unit_cost_snapshot
        ) AS rn,
        sm.product_id, sm.location_id, sm.batch_id,
        sm.quantity_delta, sm.value_delta, sm.unit_cost_snapshot, a.allocated_quantity
      FROM public.inventory_transactions AS tx
      JOIN public.inventory_transaction_items AS iti ON iti.transaction_id = tx.id
      JOIN public.inventory_transaction_item_allocations AS a ON a.transaction_item_id = iti.id
      JOIN public.stock_movements AS sm ON sm.allocation_id = a.id
      WHERE tx.idempotency_key = '82000000-0000-4000-8000-000000000102'
    ),
    rev AS (
      SELECT
        row_number() OVER (
          ORDER BY sm.product_id, sm.location_id, sm.batch_id NULLS FIRST, (-sm.quantity_delta), (-sm.value_delta), sm.unit_cost_snapshot
        ) AS rn,
        sm.product_id, sm.location_id, sm.batch_id,
        sm.quantity_delta, sm.value_delta, sm.unit_cost_snapshot, a.allocated_quantity
      FROM public.inventory_transactions AS tx
      JOIN public.inventory_transaction_items AS iti ON iti.transaction_id = tx.id
      JOIN public.inventory_transaction_item_allocations AS a ON a.transaction_item_id = iti.id
      JOIN public.stock_movements AS sm ON sm.allocation_id = a.id
      WHERE tx.idempotency_key = '82000000-0000-4000-8000-000000000103'
    )
    SELECT (
      (SELECT count(*) FROM orig) = 2
      AND (SELECT count(*) FROM rev) = 2
      AND NOT EXISTS (
        SELECT 1
        FROM orig o
        FULL OUTER JOIN rev r ON r.rn = o.rn
        WHERE o.rn IS NULL OR r.rn IS NULL
           OR r.product_id <> o.product_id
           OR r.location_id <> o.location_id
           OR r.batch_id IS DISTINCT FROM o.batch_id
           OR r.allocated_quantity <> o.allocated_quantity
           OR r.quantity_delta <> -o.quantity_delta
           OR r.value_delta <> -o.value_delta
           OR r.unit_cost_snapshot <> o.unit_cost_snapshot
      )
    )
  ),
  true,
  '6B: both reversal movements match 1:1 exact inverse (product, location, batch, allocation, qty, val, cost)'
);

SELECT is(
  (
    public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000102'),
      '82000000-0000-4000-8000-000000000103',
      'rev_multi_dir_qty',
      '2-phase reversal succeeds despite intermediate -2 qty'
    )->>'idempotent_replay'
  )::boolean,
  true,
  '6B: idempotent replay of 2-phase reversal returns idempotent_replay = true'
);

SELECT throws_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000102'),
      '82000000-0000-4000-8000-000000000104',
      'double_rev',
      'Must reject second reversal'
    )$$,
  '23505',
  NULL,
  '6B: double reversal remains blocked (23505)'
);

-- =============================================================================
-- 6C. 2-Phase Net-Effect Reversal: Mixed-Cost Adjustment (+5 @ 30000, -8 @ 16666.6667)
--     First inverse movement temporarily yields total_value = -33333.3336 < 0,
--     but final net state is exact (qty=10, val=100000.0000, avg=10000.0000).
-- =============================================================================
SELECT lives_ok(
  $$
    SELECT public.rpc_create_and_post_inventory_transaction(
      'opening_stock', '82000000-0000-4000-8000-000000000111',
      '[{"product_id":"81000000-0000-4000-8000-000000000013","entered_quantity":"10","unit_cost":"10000"}]'::jsonb
    );
    SELECT public.rpc_create_and_post_inventory_transaction(
      'adjustment', '82000000-0000-4000-8000-000000000112',
      '[
        {"product_id":"81000000-0000-4000-8000-000000000013","entered_quantity":"5","movement_direction":1,"unit_cost":"30000"},
        {"product_id":"81000000-0000-4000-8000-000000000013","entered_quantity":"8","movement_direction":-1}
      ]'::jsonb,
      NULL, NULL, 'ADJ-NET-VAL', 'recount', 'Mixed-cost opposite-direction adjustment'
    );
  $$,
  '6C setup: initial +10 @ 10000 and mixed-cost adjustment [+5 @ 30000, -8]'
);

SELECT is(
  (SELECT (quantity_on_hand = 7 AND total_value = 116666.6664::numeric(20,4) AND average_unit_cost = 16666.6667::numeric(18,4))
   FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000013'),
  true,
  '6C pre-reversal balance is qty=7, val=116666.6664, avg=16666.6667'
);

SELECT lives_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000112'),
      '82000000-0000-4000-8000-000000000113',
      'rev_mixed_cost',
      '2-phase reversal succeeds despite intermediate negative total_value'
    )$$,
  '6C: 2-phase reversal succeeds despite intermediate -33333.3336 valuation'
);

SELECT is(
  (SELECT (quantity_on_hand = 10 AND total_value = 100000.0000::numeric(20,4) AND average_unit_cost = 10000.0000::numeric(18,4))
   FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000013'),
  true,
  '6C: reversal restored exact pre-adjustment balance (qty=10, val=100000.0000, avg=10000.0000)'
);

SELECT is(
  (
    WITH orig AS (
      SELECT
        row_number() OVER (
          ORDER BY sm.product_id, sm.location_id, sm.batch_id NULLS FIRST, sm.quantity_delta, sm.value_delta, sm.unit_cost_snapshot
        ) AS rn,
        sm.product_id, sm.location_id, sm.batch_id,
        sm.quantity_delta, sm.value_delta, sm.unit_cost_snapshot, a.allocated_quantity
      FROM public.inventory_transactions AS tx
      JOIN public.inventory_transaction_items AS iti ON iti.transaction_id = tx.id
      JOIN public.inventory_transaction_item_allocations AS a ON a.transaction_item_id = iti.id
      JOIN public.stock_movements AS sm ON sm.allocation_id = a.id
      WHERE tx.idempotency_key = '82000000-0000-4000-8000-000000000112'
    ),
    rev AS (
      SELECT
        row_number() OVER (
          ORDER BY sm.product_id, sm.location_id, sm.batch_id NULLS FIRST, (-sm.quantity_delta), (-sm.value_delta), sm.unit_cost_snapshot
        ) AS rn,
        sm.product_id, sm.location_id, sm.batch_id,
        sm.quantity_delta, sm.value_delta, sm.unit_cost_snapshot, a.allocated_quantity
      FROM public.inventory_transactions AS tx
      JOIN public.inventory_transaction_items AS iti ON iti.transaction_id = tx.id
      JOIN public.inventory_transaction_item_allocations AS a ON a.transaction_item_id = iti.id
      JOIN public.stock_movements AS sm ON sm.allocation_id = a.id
      WHERE tx.idempotency_key = '82000000-0000-4000-8000-000000000113'
    )
    SELECT (
      (SELECT count(*) FROM orig) = 2
      AND (SELECT count(*) FROM rev) = 2
      AND NOT EXISTS (
        SELECT 1
        FROM orig o
        FULL OUTER JOIN rev r ON r.rn = o.rn
        WHERE o.rn IS NULL OR r.rn IS NULL
           OR r.product_id <> o.product_id
           OR r.location_id <> o.location_id
           OR r.batch_id IS DISTINCT FROM o.batch_id
           OR r.allocated_quantity <> o.allocated_quantity
           OR r.quantity_delta <> -o.quantity_delta
           OR r.value_delta <> -o.value_delta
           OR r.unit_cost_snapshot <> o.unit_cost_snapshot
      )
    )
  ),
  true,
  '6C: mixed-cost reversal movements are 1:1 exact inverses without recomputation'
);

-- =============================================================================
-- 6D. 2-Phase Net-Effect Reversal: Expiry-Tracked stock_count_adjustment (B1/B2)
--     Audit Example 3: intermediate (qty=0, val=+0.0001), final valid (qty=2, val=6.6667, B1=0, B2=2)
-- =============================================================================
RESET ROLE;

-- Pre-create batches with deterministic UUID ordering so OPN-B1 (...0001) sorts before OPN-B2 (...0002)
INSERT INTO public.stock_batches (id, product_id, batch_number, expiry_date)
VALUES
  ('84000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000014', 'OPN-B1', CURRENT_DATE + 15),
  ('84000000-0000-4000-8000-000000000002', '81000000-0000-4000-8000-000000000014', 'OPN-B2', CURRENT_DATE + 45);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '80000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"80000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT lives_ok(
  $$
    SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000121',
      '[{"product_id":"81000000-0000-4000-8000-000000000014","entered_quantity":"1","unit_cost":"4.0000","batch_id":"84000000-0000-4000-8000-000000000001"}]'::jsonb
    );
    SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000122',
      '[{"product_id":"81000000-0000-4000-8000-000000000014","entered_quantity":"2","unit_cost":"3.0000","batch_id":"84000000-0000-4000-8000-000000000002"}]'::jsonb
    );
  $$,
  '6D setup: receive OPN-B1 (1 @ 4) and OPN-B2 (2 @ 3) -> qty=3, val=10.0000, avg=3.3333'
);

INSERT INTO public.stock_counts (id, count_number, location_id, status, created_by)
VALUES ('85000000-0000-4000-8000-000000000001', 'OPN-NET-2PHASE', '00000000-0000-4000-8000-000000000201', 'counting', '80000000-0000-4000-8000-000000000001');

INSERT INTO public.stock_count_items (stock_count_id, product_id, batch_id, system_quantity_snapshot, counted_quantity, balance_version_snapshot, counted_at)
VALUES
  (
    '85000000-0000-4000-8000-000000000001',
    '81000000-0000-4000-8000-000000000014',
    '84000000-0000-4000-8000-000000000001',
    1, 4,
    (SELECT version FROM public.batch_inventory_balances WHERE batch_id = '84000000-0000-4000-8000-000000000001'),
    now()
  ),
  (
    '85000000-0000-4000-8000-000000000001',
    '81000000-0000-4000-8000-000000000014',
    '84000000-0000-4000-8000-000000000002',
    2, 0,
    (SELECT version FROM public.batch_inventory_balances WHERE batch_id = '84000000-0000-4000-8000-000000000002'),
    now()
  );

SELECT lives_ok(
  $$
    SELECT public.rpc_post_stock_count(
      '85000000-0000-4000-8000-000000000001',
      '82000000-0000-4000-8000-000000000123',
      'Opname batch swap +3 on B1, -2 on B2'
    );
    SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out', '82000000-0000-4000-8000-000000000124',
      '[{"product_id":"81000000-0000-4000-8000-000000000014","entered_quantity":"1"}]'::jsonb,
      NULL, NULL, 'OPN-FEFO-1', 'sale', 'FEFO out 1 from OPN-B1 -> qty=3, val=10.0000'
    );
  $$,
  '6D setup: post stock_count_adjustment (+3 B1, -2 B2) then FEFO out 1 from B1'
);

SELECT lives_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT posted_transaction_id FROM public.stock_counts WHERE id = '85000000-0000-4000-8000-000000000001'),
      '82000000-0000-4000-8000-000000000125',
      'rev_opname_2phase',
      '2-phase reversal succeeds despite intermediate (qty=0, val=+0.0001)'
    )$$,
  '6D: 2-phase reversal of expiry stock_count_adjustment succeeds despite intermediate zero-qty +0.0001 state'
);

SELECT is(
  (SELECT (quantity_on_hand = 2 AND total_value = 6.6667::numeric(20,4) AND average_unit_cost = 3.3334::numeric(18,4))
   FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000014'),
  true,
  '6D: final aggregate balance is exact (qty=2, val=6.6667, avg=3.3334)'
);

SELECT is(
  (
    SELECT (
      (SELECT quantity_on_hand FROM public.batch_inventory_balances WHERE batch_id = '84000000-0000-4000-8000-000000000001') = 0
      AND (SELECT quantity_on_hand FROM public.batch_inventory_balances WHERE batch_id = '84000000-0000-4000-8000-000000000002') = 2
    )
  ),
  true,
  '6D: final batch balances are exact (OPN-B1=0, OPN-B2=2)'
);

SELECT is(
  (
    WITH orig AS (
      SELECT
        row_number() OVER (
          ORDER BY sm.product_id, sm.location_id, sm.batch_id NULLS FIRST, sm.quantity_delta, sm.value_delta, sm.unit_cost_snapshot
        ) AS rn,
        sm.product_id, sm.location_id, sm.batch_id,
        sm.quantity_delta, sm.value_delta, sm.unit_cost_snapshot, a.allocated_quantity
      FROM public.stock_counts AS sc
      JOIN public.inventory_transaction_items AS iti ON iti.transaction_id = sc.posted_transaction_id
      JOIN public.inventory_transaction_item_allocations AS a ON a.transaction_item_id = iti.id
      JOIN public.stock_movements AS sm ON sm.allocation_id = a.id
      WHERE sc.id = '85000000-0000-4000-8000-000000000001'
    ),
    rev AS (
      SELECT
        row_number() OVER (
          ORDER BY sm.product_id, sm.location_id, sm.batch_id NULLS FIRST, (-sm.quantity_delta), (-sm.value_delta), sm.unit_cost_snapshot
        ) AS rn,
        sm.product_id, sm.location_id, sm.batch_id,
        sm.quantity_delta, sm.value_delta, sm.unit_cost_snapshot, a.allocated_quantity
      FROM public.inventory_transactions AS tx
      JOIN public.inventory_transaction_items AS iti ON iti.transaction_id = tx.id
      JOIN public.inventory_transaction_item_allocations AS a ON a.transaction_item_id = iti.id
      JOIN public.stock_movements AS sm ON sm.allocation_id = a.id
      WHERE tx.idempotency_key = '82000000-0000-4000-8000-000000000125'
    )
    SELECT (
      (SELECT count(*) FROM orig) = 2
      AND (SELECT count(*) FROM rev) = 2
      AND NOT EXISTS (
        SELECT 1
        FROM orig o
        FULL OUTER JOIN rev r ON r.rn = o.rn
        WHERE o.rn IS NULL OR r.rn IS NULL
           OR r.product_id <> o.product_id
           OR r.location_id <> o.location_id
           OR r.batch_id IS DISTINCT FROM o.batch_id
           OR r.allocated_quantity <> o.allocated_quantity
           OR r.quantity_delta <> -o.quantity_delta
           OR r.value_delta <> -o.value_delta
           OR r.unit_cost_snapshot <> o.unit_cost_snapshot
      )
    )
  ),
  true,
  '6D: expiry stock_count_adjustment reversal preserves 1:1 exact inverse across both batches'
);

SELECT is(
  (
    SELECT count(*)::int
    FROM public.audit_logs AS al
    WHERE al.action = 'inventory_transaction_reversed'
      AND al.entity_id = (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000125')
  ),
  1,
  '6D: audit_logs recorded inventory_transaction_reversed entry for 2-phase reversal'
);

-- =============================================================================
-- 6E. Final Invalid Net State on Multi-Item Adjustment MUST Still Be Rejected Atomically
-- =============================================================================
-- REV-NET-QTY currently has qty=10, val=100000.
-- Post multi-item adjustment [+6 @ 10000, -2] (net +4 -> qty=14), then stock_out 11 (qty=3).
-- Reversing adjustment has net -4 -> final qty = -1 < 0 -> MUST reject with zero side effects!
SELECT lives_ok(
  $$
    SELECT public.rpc_create_and_post_inventory_transaction(
      'adjustment', '82000000-0000-4000-8000-000000000131',
      '[
        {"product_id":"81000000-0000-4000-8000-000000000012","entered_quantity":"6","movement_direction":1,"unit_cost":"10000"},
        {"product_id":"81000000-0000-4000-8000-000000000012","entered_quantity":"2","movement_direction":-1}
      ]'::jsonb,
      NULL, NULL, 'ADJ-NET-FAIL', 'recount', 'Net +4 adjustment'
    );
    SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_out', '82000000-0000-4000-8000-000000000132',
      '[{"product_id":"81000000-0000-4000-8000-000000000012","entered_quantity":"11"}]'::jsonb,
      NULL, NULL, 'OUT-NET-FAIL', 'sale', 'Leaves qty=3'
    );
  $$,
  '6E setup: net +4 adjustment followed by stock_out 11 leaving qty=3'
);

SELECT set_config('pgtap.e6_tx_count',    (SELECT count(*)::text FROM public.inventory_transactions), true);
SELECT set_config('pgtap.e6_item_count',  (SELECT count(*)::text FROM public.inventory_transaction_items), true);
SELECT set_config('pgtap.e6_alloc_count', (SELECT count(*)::text FROM public.inventory_transaction_item_allocations), true);
SELECT set_config('pgtap.e6_mv_count',    (SELECT count(*)::text FROM public.stock_movements), true);
SELECT set_config('pgtap.e6_audit_count', (SELECT count(*)::text FROM public.audit_logs), true);
SELECT set_config('pgtap.e6_bal_ver',     (SELECT version::text FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000012'), true);

SELECT throws_ok(
  $$SELECT public.rpc_reverse_inventory_transaction(
      (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000131'),
      '82000000-0000-4000-8000-000000000133',
      'final_net_neg',
      'Final net qty is -1 -> must reject'
    )$$,
  '23514',
  NULL,
  '6E: multi-item reversal whose FINAL net aggregate qty is negative (-1) is rejected (23514)'
);

SELECT is(
  (
    SELECT (
      (SELECT count(*)::int FROM public.inventory_transactions) = current_setting('pgtap.e6_tx_count')::int
      AND (SELECT count(*)::int FROM public.inventory_transaction_items) = current_setting('pgtap.e6_item_count')::int
      AND (SELECT count(*)::int FROM public.inventory_transaction_item_allocations) = current_setting('pgtap.e6_alloc_count')::int
      AND (SELECT count(*)::int FROM public.stock_movements) = current_setting('pgtap.e6_mv_count')::int
      AND (SELECT count(*)::int FROM public.audit_logs) = current_setting('pgtap.e6_audit_count')::int
      AND (SELECT (quantity_on_hand = 3 AND total_value = 30000 AND average_unit_cost = 10000 AND version = current_setting('pgtap.e6_bal_ver')::bigint)
           FROM public.inventory_balances WHERE product_id = '81000000-0000-4000-8000-000000000012')
    )
  ),
  true,
  '6E: rejected 2-phase reversal left transactions, items, allocations, movements, audit_logs, and balance values/version untouched'
);

-- Baseline reconciliation across all valid scenarios above MUST be 100% clean
SELECT is(
  (public.rpc_reconcile_inventory_balance()->>'is_consistent')::boolean,
  true,
  'rpc_reconcile_inventory_balance returns is_consistent = true across all valid reversal scenarios'
);

-- =============================================================================
-- 7. Isolated Adversarial Reconciliation Tests (Check #5 ONLY — balances kept in sync)
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 7A. Altered value_delta (-9000 instead of -10000) with inventory_balances synced
--     to ledger sums so checks #1-#4 produce ZERO discrepancies and ONLY check #5 triggers.
-- -----------------------------------------------------------------------------
SELECT lives_ok(
  $$
    SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000061',
      '[{"product_id":"81000000-0000-4000-8000-000000000008","entered_quantity":"1","unit_cost":"1000"}]'::jsonb
    );
    SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000062',
      '[{"product_id":"81000000-0000-4000-8000-000000000008","entered_quantity":"10","unit_cost":"1000"}]'::jsonb
    );
  $$,
  'Adversarial 7A setup: base +1 @ 1000 and T1 +10 @ 1000'
);

RESET ROLE;

INSERT INTO public.inventory_transactions (
  id, transaction_number, transaction_type, reason_code, notes, created_by, posted_by,
  idempotency_key, request_hash, reversal_of_transaction_id
)
VALUES (
  '83000000-0000-4000-8000-000000000001', 'TRX-REV-ADV-VAL', 'reversal', 'tamper_val', 'Altered value_delta',
  '80000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000001',
  gen_random_uuid(), repeat('b', 64),
  (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000062')
);

INSERT INTO public.inventory_transaction_items (
  id, transaction_id, product_id, location_id, entered_quantity, entered_unit_id,
  conversion_factor_snapshot, base_quantity, movement_direction, unit_cost
)
VALUES (
  '83000000-0000-4000-8000-000000000002', '83000000-0000-4000-8000-000000000001',
  '81000000-0000-4000-8000-000000000008', '00000000-0000-4000-8000-000000000201',
  10, '00000000-0000-4000-8000-000000000101', 1, 10, -1, 1000
);

INSERT INTO public.inventory_transaction_item_allocations (id, transaction_item_id, batch_id, allocated_quantity)
VALUES ('83000000-0000-4000-8000-000000000003', '83000000-0000-4000-8000-000000000002', NULL, 10);

INSERT INTO public.stock_movements (
  allocation_id, transaction_id, product_id, location_id, batch_id,
  quantity_delta, unit_cost_snapshot, value_delta
)
VALUES (
  '83000000-0000-4000-8000-000000000003', '83000000-0000-4000-8000-000000000001',
  '81000000-0000-4000-8000-000000000008', '00000000-0000-4000-8000-000000000201',
  NULL, -10, 1000, -9000
);

-- Sync inventory_balances to exact ledger sum (qty=1, val=2000, avg=2000) so checks #1-#4 pass cleanly
UPDATE public.inventory_balances
SET quantity_on_hand = 1, total_value = 2000, average_unit_cost = 2000
WHERE product_id = '81000000-0000-4000-8000-000000000008';

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '80000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"80000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT is(
  (public.rpc_reconcile_inventory_balance('81000000-0000-4000-8000-000000000008')->>'discrepancy_count')::int,
  1,
  'Adversarial 7A (altered value_delta, synced balance): exactly 1 discrepancy reported'
);

SELECT is(
  (public.rpc_reconcile_inventory_balance('81000000-0000-4000-8000-000000000008')->'discrepancies'->0->>'type'),
  'reversal_exact_inverse_mismatch',
  'Adversarial 7A discrepancy is isolated strictly to reversal_exact_inverse_mismatch'
);

-- -----------------------------------------------------------------------------
-- 7B. Compensating multi-row tampering:
--     Original has 2 movements: (+5, +5000, 1000) and (+5, +5000, 1000)  [count=2, sum_qty=+10, sum_val=+10000]
--     Reversal has 2 movements: (-4, -4000, 1000) and (-6, -6000, 1000)  [count=2, sum_qty=-10, sum_val=-10000]
--     Balances synced to (0, 0, 0). ONLY multiset signature comparison catches this!
-- -----------------------------------------------------------------------------
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000071',
      '[
        {"product_id":"81000000-0000-4000-8000-000000000009","entered_quantity":"5","unit_cost":"1000"},
        {"product_id":"81000000-0000-4000-8000-000000000009","entered_quantity":"5","unit_cost":"1000"}
      ]'::jsonb
    )$$,
  'Adversarial 7B setup: original tx with 2 equal movements (+5/+5000 each)'
);

RESET ROLE;

INSERT INTO public.inventory_transactions (
  id, transaction_number, transaction_type, reason_code, notes, created_by, posted_by,
  idempotency_key, request_hash, reversal_of_transaction_id
)
VALUES (
  '83000000-0000-4000-8000-000000000011', 'TRX-REV-ADV-COMP', 'reversal', 'tamper_comp', 'Compensating multi-row tamper',
  '80000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000001',
  gen_random_uuid(), repeat('c', 64),
  (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000071')
);

INSERT INTO public.inventory_transaction_items (
  id, transaction_id, product_id, location_id, entered_quantity, entered_unit_id,
  conversion_factor_snapshot, base_quantity, movement_direction, unit_cost
)
VALUES
  ('83000000-0000-4000-8000-000000000012', '83000000-0000-4000-8000-000000000011',
   '81000000-0000-4000-8000-000000000009', '00000000-0000-4000-8000-000000000201',
   4, '00000000-0000-4000-8000-000000000101', 1, 4, -1, 1000),
  ('83000000-0000-4000-8000-000000000013', '83000000-0000-4000-8000-000000000011',
   '81000000-0000-4000-8000-000000000009', '00000000-0000-4000-8000-000000000201',
   6, '00000000-0000-4000-8000-000000000101', 1, 6, -1, 1000);

INSERT INTO public.inventory_transaction_item_allocations (id, transaction_item_id, batch_id, allocated_quantity)
VALUES
  ('83000000-0000-4000-8000-000000000014', '83000000-0000-4000-8000-000000000012', NULL, 4),
  ('83000000-0000-4000-8000-000000000015', '83000000-0000-4000-8000-000000000013', NULL, 6);

INSERT INTO public.stock_movements (
  allocation_id, transaction_id, product_id, location_id, batch_id,
  quantity_delta, unit_cost_snapshot, value_delta
)
VALUES
  ('83000000-0000-4000-8000-000000000014', '83000000-0000-4000-8000-000000000011',
   '81000000-0000-4000-8000-000000000009', '00000000-0000-4000-8000-000000000201', NULL, -4, 1000, -4000),
  ('83000000-0000-4000-8000-000000000015', '83000000-0000-4000-8000-000000000011',
   '81000000-0000-4000-8000-000000000009', '00000000-0000-4000-8000-000000000201', NULL, -6, 1000, -6000);

UPDATE public.inventory_balances
SET quantity_on_hand = 0, total_value = 0, average_unit_cost = 0
WHERE product_id = '81000000-0000-4000-8000-000000000009';

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '80000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"80000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT is(
  (public.rpc_reconcile_inventory_balance('81000000-0000-4000-8000-000000000009')->>'discrepancy_count')::int,
  1,
  'Adversarial 7B (compensating -4/-6 vs +5/+5, equal count & sums): exactly 1 discrepancy reported'
);

SELECT is(
  (public.rpc_reconcile_inventory_balance('81000000-0000-4000-8000-000000000009')->'discrepancies'->0->>'type'),
  'reversal_exact_inverse_mismatch',
  'Adversarial 7B proves multiset signature detects compensating per-row tampering'
);

-- -----------------------------------------------------------------------------
-- 7C. Altered unit_cost_snapshot ONLY (same count, same qty, same value, wrong cost 999 vs 1000)
-- -----------------------------------------------------------------------------
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000081',
      '[{"product_id":"81000000-0000-4000-8000-000000000010","entered_quantity":"10","unit_cost":"1000"}]'::jsonb
    )$$,
  'Adversarial 7C setup: original tx (+10, +10000, unit_cost_snapshot=1000)'
);

RESET ROLE;

INSERT INTO public.inventory_transactions (
  id, transaction_number, transaction_type, reason_code, notes, created_by, posted_by,
  idempotency_key, request_hash, reversal_of_transaction_id
)
VALUES (
  '83000000-0000-4000-8000-000000000021', 'TRX-REV-ADV-COST', 'reversal', 'tamper_cost', 'Altered unit_cost_snapshot only',
  '80000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000001',
  gen_random_uuid(), repeat('d', 64),
  (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000081')
);

INSERT INTO public.inventory_transaction_items (
  id, transaction_id, product_id, location_id, entered_quantity, entered_unit_id,
  conversion_factor_snapshot, base_quantity, movement_direction, unit_cost
)
VALUES (
  '83000000-0000-4000-8000-000000000022', '83000000-0000-4000-8000-000000000021',
  '81000000-0000-4000-8000-000000000010', '00000000-0000-4000-8000-000000000201',
  10, '00000000-0000-4000-8000-000000000101', 1, 10, -1, 999
);

INSERT INTO public.inventory_transaction_item_allocations (id, transaction_item_id, batch_id, allocated_quantity)
VALUES ('83000000-0000-4000-8000-000000000023', '83000000-0000-4000-8000-000000000022', NULL, 10);

INSERT INTO public.stock_movements (
  allocation_id, transaction_id, product_id, location_id, batch_id,
  quantity_delta, unit_cost_snapshot, value_delta
)
VALUES (
  '83000000-0000-4000-8000-000000000023', '83000000-0000-4000-8000-000000000021',
  '81000000-0000-4000-8000-000000000010', '00000000-0000-4000-8000-000000000201',
  NULL, -10, 999, -10000
);

UPDATE public.inventory_balances
SET quantity_on_hand = 0, total_value = 0, average_unit_cost = 0
WHERE product_id = '81000000-0000-4000-8000-000000000010';

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '80000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"80000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT is(
  (public.rpc_reconcile_inventory_balance('81000000-0000-4000-8000-000000000010')->>'discrepancy_count')::int,
  1,
  'Adversarial 7C (altered unit_cost_snapshot 999 vs 1000, qty & value unchanged): exactly 1 discrepancy'
);

SELECT is(
  (public.rpc_reconcile_inventory_balance('81000000-0000-4000-8000-000000000010')->'discrepancies'->0->>'type'),
  'reversal_exact_inverse_mismatch',
  'Adversarial 7C proves unit_cost_snapshot mismatch is isolated to reversal_exact_inverse_mismatch'
);

-- -----------------------------------------------------------------------------
-- 7D. Wrong batch_id in expiry reversal movement:
--     Original T1 received ADV-B1 (+5 @ 1000), T2 received ADV-B2 (+5 @ 1000).
--     Tampered reversal of T1 deducts ADV-B2 instead of ADV-B1.
--     Aggregate & batch balances synced to ledger so ONLY check #5 triggers!
-- -----------------------------------------------------------------------------
SELECT lives_ok(
  $$
    SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000091',
      jsonb_build_array(jsonb_build_object(
        'product_id','81000000-0000-4000-8000-000000000011','entered_quantity','5','unit_cost','1000',
        'batch_number','ADV-B1','expiry_date',(CURRENT_DATE + 15)::text
      ))
    );
    SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in', '82000000-0000-4000-8000-000000000092',
      jsonb_build_array(jsonb_build_object(
        'product_id','81000000-0000-4000-8000-000000000011','entered_quantity','5','unit_cost','1000',
        'batch_number','ADV-B2','expiry_date',(CURRENT_DATE + 45)::text
      ))
    );
  $$,
  'Adversarial 7D setup: expiry batches ADV-B1 (+5) and ADV-B2 (+5)'
);

RESET ROLE;

INSERT INTO public.inventory_transactions (
  id, transaction_number, transaction_type, reason_code, notes, created_by, posted_by,
  idempotency_key, request_hash, reversal_of_transaction_id
)
VALUES (
  '83000000-0000-4000-8000-000000000031', 'TRX-REV-ADV-BATCH', 'reversal', 'tamper_batch', 'Wrong batch_id on reversal',
  '80000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000001',
  gen_random_uuid(), repeat('e', 64),
  (SELECT id FROM public.inventory_transactions WHERE idempotency_key = '82000000-0000-4000-8000-000000000091')
);

INSERT INTO public.inventory_transaction_items (
  id, transaction_id, product_id, location_id, entered_quantity, entered_unit_id,
  conversion_factor_snapshot, base_quantity, movement_direction, unit_cost
)
VALUES (
  '83000000-0000-4000-8000-000000000032', '83000000-0000-4000-8000-000000000031',
  '81000000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-000000000201',
  5, '00000000-0000-4000-8000-000000000101', 1, 5, -1, 1000
);

INSERT INTO public.inventory_transaction_item_allocations (id, transaction_item_id, batch_id, allocated_quantity)
VALUES (
  '83000000-0000-4000-8000-000000000033',
  '83000000-0000-4000-8000-000000000032',
  (SELECT id FROM public.stock_batches WHERE batch_number = 'ADV-B2'),
  5
);

INSERT INTO public.stock_movements (
  allocation_id, transaction_id, product_id, location_id, batch_id,
  quantity_delta, unit_cost_snapshot, value_delta
)
VALUES (
  '83000000-0000-4000-8000-000000000033', '83000000-0000-4000-8000-000000000031',
  '81000000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-000000000201',
  (SELECT id FROM public.stock_batches WHERE batch_number = 'ADV-B2'),
  -5, 1000, -5000
);

-- Sync aggregate & batch balances to match ledger exactly so checks #1-#4 produce ZERO discrepancies
UPDATE public.inventory_balances
SET quantity_on_hand = 5, total_value = 5000, average_unit_cost = 1000
WHERE product_id = '81000000-0000-4000-8000-000000000011';

UPDATE public.batch_inventory_balances
SET quantity_on_hand = 0
WHERE product_id = '81000000-0000-4000-8000-000000000011'
  AND batch_id = (SELECT id FROM public.stock_batches WHERE batch_number = 'ADV-B2');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '80000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"80000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT is(
  (public.rpc_reconcile_inventory_balance('81000000-0000-4000-8000-000000000011')->>'discrepancy_count')::int,
  2,
  'Adversarial 7D (wrong batch_id ADV-B2 instead of ADV-B1, synced balances): exactly 2 batch discrepancies'
);

SELECT is(
  (
    SELECT count(*)::int
    FROM jsonb_array_elements(public.rpc_reconcile_inventory_balance('81000000-0000-4000-8000-000000000011')->'discrepancies') AS d
    WHERE d->>'type' = 'reversal_exact_inverse_mismatch'
  ),
  2,
  'Adversarial 7D discrepancies are strictly reversal_exact_inverse_mismatch (missing ADV-B1 + unexpected ADV-B2)'
);

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
