-- =============================================================================
-- pgTAP Suite 16: M4 Phase 4D — Opening Stock Import Validation & Atomic Commit
-- Covers:
--   1. Least-privilege grants (authenticated ONLY, private helpers revoked),
--      Owner authorization, import_export disabled, maintenance active, and
--      expiry_tracking disabled.
--   2. Per-row validation: missing/archived product (never creates products),
--      independent unit resolution & product unit conversion, allows_decimal,
--      positive quantity & non-negative cost, expiry-tracked batch/expiry/mfg
--      rules, non-expiry batch metadata rejection.
--   3. Group-level invariants: duplicate (sku, batch_number), conflicting expiry
--      within file, duplicate non-expiry SKU in file, atomic group failure
--      propagation (GROUP_HAS_INVALID_ROWS), 101-row group hard limit rejection,
--      and 100-row group acceptance.
--   4. Core invariant: ONE inventory transaction per product group (3 batches
--      for Product A -> exactly 1 opening_stock transaction, 3 stock_batches,
--      3 stock_movements, exact moving weighted average = 10700.0000, and ALL 3
--      import_job_rows share the exact same created_transaction_id).
--   5. Bounded chunking (p_max_groups / p_max_rows without splitting a product
--      group), unit conversion posting, independent group isolation on engine
--      commit failure (savepoint rollback leaves zero orphan batches/movements),
--      duplicate opening stock protection (reject & skip), deterministic UUIDv5
--      idempotency key, stale lease rejection, ON DELETE RESTRICT provenance,
--      rpc_reconcile_inventory_balance = true, and Products Import compatibility.
-- =============================================================================

BEGIN;

SELECT plan(105);

-- -----------------------------------------------------------------------------
-- 1. Seed isolated Owner, Non-Owner, active/archived/expiry products, units & conversions
-- -----------------------------------------------------------------------------
INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('d1000000-0000-4000-8000-000000000001', 'owner-s16@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('d1000000-0000-4000-8000-000000000002', 'other-s16@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now());

INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
VALUES ('d1000000-0000-4000-8000-000000000001', 'Owner Suite 16', 'owner', 'id');

UPDATE public.business_settings
SET
  business_name = 'Toko Suite 16 Opening Stock',
  default_unit_id = '00000000-0000-4000-8000-000000000101',
  onboarding_step = 5,
  onboarding_completed = true,
  onboarding_completed_at = now()
WHERE id = 1;

-- Seed an inactive unit
INSERT INTO public.units (id, code, name, symbol, dimension, allows_decimal, is_active)
VALUES
  ('d1000000-0000-4000-8000-000000000301', 'inact16', 'Inactive Unit 16', 'in16', 'count', false, false)
ON CONFLICT (id) DO NOTHING;

-- Seed products:
--   P_EXP_A: expiry-tracked (pcs, integer-only) — for 3-batch single-transaction test
--   P_EXP_B: expiry-tracked (kg, allows_decimal=true) — for decimal + group error test
--   P_NON_C: non-expiry (pcs, integer-only) with box=12 pcs conversion
--   P_ARCH:  archived/inactive product
--   P_EXIST: active non-expiry product that ALREADY has an active opening_stock
--   P_CAP:   expiry-tracked product for 101-row rejection & 100-row acceptance
--   P_RACE:  non-expiry product for commit-time engine failure savepoint rollback
--   P_OK2:   non-expiry product sibling of P_RACE
INSERT INTO public.products (id, sku, name, base_unit_id, tracks_expiry, is_active, archived_at)
VALUES
  ('d1000000-0000-4000-8000-000000000101', 'OS16-EXP-A',  'Susu Batch A',   '00000000-0000-4000-8000-000000000101', true,  true,  NULL),
  ('d1000000-0000-4000-8000-000000000102', 'OS16-EXP-B',  'Keju Batch B',   '00000000-0000-4000-8000-000000000104', true,  true,  NULL),
  ('d1000000-0000-4000-8000-000000000103', 'OS16-NON-C',  'Minyak NonExp',  '00000000-0000-4000-8000-000000000101', false, true,  NULL),
  ('d1000000-0000-4000-8000-000000000104', 'OS16-ARCH',   'Produk Arsip',   '00000000-0000-4000-8000-000000000101', false, false, now()),
  ('d1000000-0000-4000-8000-000000000105', 'OS16-EXIST',  'Sudah Opening',  '00000000-0000-4000-8000-000000000101', false, true,  NULL),
  ('d1000000-0000-4000-8000-000000000106', 'OS16-CAP',    'Uji Batas 100',  '00000000-0000-4000-8000-000000000101', true,  true,  NULL),
  ('d1000000-0000-4000-8000-000000000107', 'OS16-RACE',   'Uji Savepoint',  '00000000-0000-4000-8000-000000000101', false, true,  NULL),
  ('d1000000-0000-4000-8000-000000000108', 'OS16-OK2',    'Sibling Sukses', '00000000-0000-4000-8000-000000000101', false, true,  NULL);

-- Unit conversion: 1 box (00000000-0000-4000-8000-000000000102) = 12 pcs for OS16-NON-C
INSERT INTO public.product_unit_conversions (product_id, from_unit_id, conversion_factor)
VALUES ('d1000000-0000-4000-8000-000000000103', '00000000-0000-4000-8000-000000000102', 12.000000);

CREATE TEMP TABLE _s16 (
  job_main      UUID,
  job_val       UUID,
  job_skip      UUID,
  job_cap_over  UUID,
  job_cap_ok    UUID,
  job_race      UUID,
  job_no_exp    UUID,
  job_prod_reg  UUID,
  job_mid       UUID,
  lease_mid     UUID,
  lease_main    UUID,
  lease_skip    UUID,
  lease_race    UUID,
  lease_prod    UUID,
  tx_a          UUID,
  tx_c          UUID,
  tx_ok2        UUID,
  val_res       JSONB,
  commit_res    JSONB,
  commit_res2   JSONB
) ON COMMIT DROP;
INSERT INTO _s16 DEFAULT VALUES;
GRANT ALL ON _s16 TO authenticated;

-- -----------------------------------------------------------------------------
-- 2. Security & Least-Privilege Grants
-- -----------------------------------------------------------------------------
SELECT ok(
  NOT has_function_privilege('anon', 'public.rpc_finalize_import_validation(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.rpc_finalize_import_validation(uuid)', 'EXECUTE')
  AND has_function_privilege('authenticated', 'public.rpc_finalize_import_validation(uuid)', 'EXECUTE'),
  'rpc_finalize_import_validation grants EXECUTE to authenticated only'
);

SELECT ok(
  NOT has_function_privilege('anon', 'public.rpc_commit_import_chunk(uuid, uuid, integer, integer)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'public.rpc_commit_import_chunk(uuid, uuid, integer, integer)', 'EXECUTE')
  AND has_function_privilege('authenticated', 'public.rpc_commit_import_chunk(uuid, uuid, integer, integer)', 'EXECUTE'),
  'rpc_commit_import_chunk grants EXECUTE to authenticated only'
);

SELECT ok(
  NOT has_function_privilege('authenticated', 'private.validate_opening_stock_import_job(uuid, public.import_jobs, boolean)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'private.commit_opening_stock_import_chunk(uuid, public.import_jobs, integer, integer)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'private.assert_import_feature_flags_locked()', 'EXECUTE'),
  'Private Opening Stock worker functions are revoked from authenticated'
);

-- Enable features & post pre-existing opening stock for OS16-EXIST as Owner
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"d1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT lives_ok($$SELECT public.rpc_set_feature_enabled('import_export', true)$$, 'Enable import_export');
SELECT lives_ok($$SELECT public.rpc_set_feature_enabled('expiry_tracking', true)$$, 'Enable expiry_tracking');

SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'opening_stock',
      gen_random_uuid(),
      jsonb_build_array(jsonb_build_object(
        'product_id', 'd1000000-0000-4000-8000-000000000105',
        'entered_quantity', '5',
        'unit_cost', '1000'
      ))
    )$$,
  'Seed pre-existing opening_stock for OS16-EXIST'
);

-- Non-Owner rejected on validation & commit
SELECT set_config('request.jwt.claims', '{"sub":"d1000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
SELECT throws_ok(
  $$SELECT public.rpc_finalize_import_validation(gen_random_uuid())$$,
  '42501', NULL,
  'Non-Owner rejected by rpc_finalize_import_validation'
);
SELECT throws_ok(
  $$SELECT public.rpc_commit_import_chunk(gen_random_uuid(), gen_random_uuid(), 25, 100)$$,
  '42501', NULL,
  'Non-Owner rejected by rpc_commit_import_chunk'
);

-- Switch back to Owner
SELECT set_config('request.jwt.claims', '{"sub":"d1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- -----------------------------------------------------------------------------
-- 3. Core Invariant: ONE Transaction Per Product Group (3 batches -> 1 tx)
--    + Multiple Products + Unit Conversion + Bounded Chunking (never splits group)
-- -----------------------------------------------------------------------------
UPDATE _s16 SET job_main = (
  public.rpc_create_import_job('opening_stock', 'csv', 'os-main.csv', 4096, 'reject', gen_random_uuid())->>'job_id'
)::uuid;
SELECT lives_ok($$SELECT public.rpc_mark_import_source_verified((SELECT job_main FROM _s16), 4096, repeat('a', 64))$$, 'Verify job_main');

-- Product A (3 batches: 50@10000, 30@11000, 20@12000 -> total 100, weighted avg 10700.0000)
-- Product C (non-expiry, 2 box = 24 pcs @ 5000/pcs -> total value 120000.0000)
-- Interleaved row order proves DB groups by target_product_id regardless of file row interleaving!
SELECT lives_ok(
  $$SELECT public.rpc_stage_import_rows(
      (SELECT job_main FROM _s16),
      jsonb_build_array(
        jsonb_build_object('row_number', 1, 'raw_payload', jsonb_build_object('sku', 'os16-exp-a', 'quantity', '50', 'unit', 'pcs', 'unit_cost', '10000', 'batch_number', 'A1', 'expiry_date', '2027-06-30', 'manufactured_date', '2026-12-01')),
        jsonb_build_object('row_number', 2, 'raw_payload', jsonb_build_object('sku', 'OS16-NON-C', 'quantity', '2', 'unit', 'box', 'unit_cost', '5000')),
        jsonb_build_object('row_number', 3, 'raw_payload', jsonb_build_object('sku', 'OS16-EXP-A', 'quantity', '30', 'unit', 'pcs', 'unit_cost', '11000', 'batch_number', 'A2', 'expiry_date', '2027-07-31')),
        jsonb_build_object('row_number', 4, 'raw_payload', jsonb_build_object('sku', 'OS16-EXP-A', 'quantity', '20', 'unit', 'pcs', 'unit_cost', '12000', 'batch_number', 'A3', 'expiry_date', '2027-08-31'))
      )
    )$$,
  'Stage interleaved multi-batch Opening Stock rows'
);

UPDATE _s16 SET val_res = public.rpc_finalize_import_validation((SELECT job_main FROM _s16));

SELECT is((SELECT (val_res->>'valid_rows')::integer FROM _s16), 4, 'All 4 staged rows validated');
SELECT is((SELECT (val_res->>'valid_groups')::integer FROM _s16), 2, '4 rows grouped into exactly 2 product groups');
SELECT is((SELECT (val_res->>'invalid_rows')::integer FROM _s16), 0, 'Zero invalid rows in job_main');

-- Idempotent validation replay preserves group counts
SELECT is(
  (public.rpc_finalize_import_validation((SELECT job_main FROM _s16))->>'idempotent_replay')::boolean,
  true,
  'Second rpc_finalize_import_validation returns idempotent_replay=true'
);

-- Start processing lease
UPDATE _s16 SET lease_main = (
  public.rpc_start_import_processing((SELECT job_main FROM _s16), 120)->>'lease_token'
)::uuid;

-- Stale/wrong lease token rejected
SELECT throws_ok(
  $$SELECT public.rpc_commit_import_chunk((SELECT job_main FROM _s16), gen_random_uuid(), 1, 100)$$,
  '23514', NULL,
  'rpc_commit_import_chunk rejects invalid lease token'
);

-- Commit chunk 1 with p_max_groups=1, p_max_rows=2 -> MUST NOT split Product A's 3-batch group!
UPDATE _s16 SET commit_res = public.rpc_commit_import_chunk((SELECT job_main FROM _s16), (SELECT lease_main FROM _s16), 1, 2);

SELECT is((SELECT (commit_res->>'chunk_groups_succeeded')::integer FROM _s16), 1, 'Chunk 1 commits 1 complete product group (Product A)');
SELECT is((SELECT (commit_res->>'chunk_succeeded')::integer FROM _s16), 3, 'All 3 batch rows of Product A committed together (never split despite p_max_rows=2)');
SELECT is((SELECT (commit_res->>'transactions_created')::integer FROM _s16), 1, '3 batch rows produced exactly 1 inventory transaction');
SELECT is((SELECT (commit_res->>'remaining_valid_rows')::integer FROM _s16), 1, '1 valid row (Product C) remains for chunk 2');
SELECT is((SELECT (commit_res->>'done')::boolean FROM _s16), false, 'Job not yet done after chunk 1');

-- Commit chunk 2 -> commits Product C (2 box = 24 pcs) and finishes job
UPDATE _s16 SET commit_res2 = public.rpc_commit_import_chunk((SELECT job_main FROM _s16), (SELECT lease_main FROM _s16), 25, 100);

SELECT is((SELECT (commit_res2->>'status') FROM _s16), 'completed', 'Job finishes as completed after chunk 2');
SELECT is((SELECT (commit_res2->>'transactions_created')::integer FROM _s16), 2, 'Total 2 inventory transactions created for 2 product groups');
SELECT is((SELECT (commit_res2->>'done')::boolean FROM _s16), true, 'done=true on final chunk');

-- Inspect DB directly as superuser to verify exact transaction count, UUIDv5 key, valuation, batches, and provenance
RESET ROLE;

UPDATE _s16 SET
  tx_a = (SELECT DISTINCT created_transaction_id FROM private.import_job_rows WHERE import_job_id = (SELECT job_main FROM _s16) AND target_product_id = 'd1000000-0000-4000-8000-000000000101'),
  tx_c = (SELECT DISTINCT created_transaction_id FROM private.import_job_rows WHERE import_job_id = (SELECT job_main FROM _s16) AND target_product_id = 'd1000000-0000-4000-8000-000000000103');

SELECT is(
  (SELECT count(DISTINCT created_transaction_id)::integer FROM private.import_job_rows WHERE import_job_id = (SELECT job_main FROM _s16) AND target_product_id = 'd1000000-0000-4000-8000-000000000101'),
  1,
  'All 3 batch rows of Product A share the EXACT SAME created_transaction_id'
);

SELECT is(
  (SELECT idempotency_key FROM public.inventory_transactions WHERE id = (SELECT tx_a FROM _s16)),
  private.opening_stock_group_idempotency_key((SELECT job_main FROM _s16), 'd1000000-0000-4000-8000-000000000101'::uuid),
  'Inventory transaction idempotency_key matches deterministic RFC 4122 UUIDv5 group key'
);

SELECT is(
  (SELECT count(*)::integer FROM public.stock_batches WHERE product_id = 'd1000000-0000-4000-8000-000000000101'),
  3,
  'Exactly 3 stock_batches created for Product A'
);

SELECT is(
  (SELECT count(*)::integer FROM public.stock_movements WHERE transaction_id = (SELECT tx_a FROM _s16)),
  3,
  'Exactly 3 stock_movements linked to Product A single transaction'
);

SELECT is(
  (SELECT quantity_on_hand FROM public.inventory_balances WHERE product_id = 'd1000000-0000-4000-8000-000000000101'),
  100.0000::numeric(18,4),
  'Product A inventory_balance quantity_on_hand = 100.0000'
);

SELECT is(
  (SELECT average_unit_cost FROM public.inventory_balances WHERE product_id = 'd1000000-0000-4000-8000-000000000101'),
  10700.0000::numeric(18,4),
  'Product A moving weighted average = (50*10000 + 30*11000 + 20*12000)/100 = 10700.0000'
);

SELECT is(
  (SELECT total_value FROM public.inventory_balances WHERE product_id = 'd1000000-0000-4000-8000-000000000101'),
  1070000.0000::numeric(20,4),
  'Product A total_value = 1070000.0000'
);

SELECT is(
  (SELECT quantity_on_hand FROM public.inventory_balances WHERE product_id = 'd1000000-0000-4000-8000-000000000103'),
  24.0000::numeric(18,4),
  'Product C unit conversion (2 box * 12) = 24.0000 base pcs'
);

SELECT is(
  (SELECT total_value FROM public.inventory_balances WHERE product_id = 'd1000000-0000-4000-8000-000000000103'),
  120000.0000::numeric(20,4),
  'Product C total_value = 24 * 5000 = 120000.0000'
);

-- Provenance & inventory history immutability checks
SELECT throws_ok(
  $$DELETE FROM public.products WHERE id = 'd1000000-0000-4000-8000-000000000101'$$,
  '42501', NULL,
  'Product with posted opening_stock transaction cannot be physically deleted (history protection)'
);

-- Verify rpc_get_import_job_errors returns enriched target_product_sku & created_transaction_number
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"d1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT ok(
  (
    SELECT (elem->>'target_product_sku') = 'OS16-EXP-A'
       AND (elem->>'created_transaction_id') = (SELECT tx_a::text FROM _s16)
       AND (elem->>'created_transaction_number') LIKE 'TRX-OPN-%'
    FROM jsonb_array_elements(
      public.rpc_get_import_job_errors((SELECT job_main FROM _s16), 0, 10, ARRAY['processed']::text[])->'rows'
    ) AS elem
    WHERE (elem->>'row_number')::integer = 1
  ),
  'rpc_get_import_job_errors returns resolved target_product_sku & created_transaction_number'
);

-- -----------------------------------------------------------------------------
-- 4. Validation Rules: Missing/Archived Product, Unit, Decimal, Negative Qty/Cost,
--    Expiry Rules, Duplicate Batch, Conflicting Expiry, Group Atomicity
-- -----------------------------------------------------------------------------
UPDATE _s16 SET job_val = (
  public.rpc_create_import_job('opening_stock', 'csv', 'os-val.csv', 4096, 'reject', gen_random_uuid())->>'job_id'
)::uuid;
SELECT lives_ok($$SELECT public.rpc_mark_import_source_verified((SELECT job_val FROM _s16), 4096, repeat('b', 64))$$, 'Verify job_val');

SELECT lives_ok(
  $$SELECT public.rpc_stage_import_rows(
      (SELECT job_val FROM _s16),
      jsonb_build_array(
        -- Row 1: Missing product (must NOT create product)
        jsonb_build_object('row_number', 1, 'raw_payload', jsonb_build_object('sku', 'NO-SUCH-SKU', 'quantity', '5', 'unit', 'pcs', 'unit_cost', '1000')),
        -- Row 2: Archived product
        jsonb_build_object('row_number', 2, 'raw_payload', jsonb_build_object('sku', 'OS16-ARCH', 'quantity', '5', 'unit', 'pcs', 'unit_cost', '1000')),
        -- Row 3: Already has opening_stock (reject policy)
        jsonb_build_object('row_number', 3, 'raw_payload', jsonb_build_object('sku', 'OS16-EXIST', 'quantity', '5', 'unit', 'pcs', 'unit_cost', '1000')),
        -- Row 4: Valid sibling row of OS16-EXP-B (will become invalid via GROUP_HAS_INVALID_ROWS because row 5 & 6 fail!)
        jsonb_build_object('row_number', 4, 'raw_payload', jsonb_build_object('sku', 'OS16-EXP-B', 'quantity', '2.5000', 'unit', 'kg', 'unit_cost', '25000', 'batch_number', 'B-DUP', 'expiry_date', '2027-05-01')),
        -- Row 5: Duplicate batch B-DUP with CONFLICTING expiry date!
        jsonb_build_object('row_number', 5, 'raw_payload', jsonb_build_object('sku', 'OS16-EXP-B', 'quantity', '1.2500', 'unit', 'kg', 'unit_cost', '25000', 'batch_number', 'B-DUP', 'expiry_date', '2027-09-01')),
        -- Row 6: Missing batch & expiry for expiry-tracked product
        jsonb_build_object('row_number', 6, 'raw_payload', jsonb_build_object('sku', 'OS16-EXP-B', 'quantity', '-3', 'unit', 'kg', 'unit_cost', '-10')),
        -- Row 7: Non-expiry product with disallowed batch metadata + decimal on integer unit + unknown conversion
        jsonb_build_object('row_number', 7, 'raw_payload', jsonb_build_object('sku', 'OS16-OK2', 'quantity', '1.5', 'unit', 'pcs', 'unit_cost', '1000', 'batch_number', 'ILLEGAL-B', 'expiry_date', '2027-01-01')),
        -- Row 8: Inactive unit + impossible calendar date
        jsonb_build_object('row_number', 8, 'raw_payload', jsonb_build_object('sku', 'OS16-EXP-B', 'quantity', '1', 'unit', 'inact16', 'unit_cost', '1000', 'batch_number', 'B-BADDATE', 'expiry_date', '2026-02-30'))
      )
    )$$,
  'Stage comprehensive negative validation cases'
);

UPDATE _s16 SET val_res = public.rpc_finalize_import_validation((SELECT job_val FROM _s16));

SELECT is((SELECT (val_res->>'valid_rows')::integer FROM _s16), 0, 'All 8 rows rejected (including sibling row 4 via group atomicity)');
SELECT is((SELECT (val_res->>'invalid_rows')::integer FROM _s16), 8, 'invalid_rows = 8');

RESET ROLE;

SELECT is(
  (SELECT count(*)::integer FROM public.products WHERE sku = 'NO-SUCH-SKU'),
  0,
  'Opening Stock validation never creates missing products'
);

SELECT ok(
  EXISTS (SELECT 1 FROM private.import_job_rows r, jsonb_array_elements(r.error_messages) e WHERE r.import_job_id = (SELECT job_val FROM _s16) AND r.row_number = 1 AND e->>'code' = 'PRODUCT_NOT_FOUND'),
  'Row 1 recorded PRODUCT_NOT_FOUND'
);

SELECT ok(
  EXISTS (SELECT 1 FROM private.import_job_rows r, jsonb_array_elements(r.error_messages) e WHERE r.import_job_id = (SELECT job_val FROM _s16) AND r.row_number = 2 AND e->>'code' = 'PRODUCT_ARCHIVED'),
  'Row 2 recorded PRODUCT_ARCHIVED'
);

SELECT ok(
  EXISTS (SELECT 1 FROM private.import_job_rows r, jsonb_array_elements(r.error_messages) e WHERE r.import_job_id = (SELECT job_val FROM _s16) AND r.row_number = 3 AND e->>'code' = 'OPENING_STOCK_ALREADY_EXISTS'),
  'Row 3 recorded OPENING_STOCK_ALREADY_EXISTS'
);

SELECT ok(
  EXISTS (SELECT 1 FROM private.import_job_rows r, jsonb_array_elements(r.error_messages) e WHERE r.import_job_id = (SELECT job_val FROM _s16) AND r.row_number = 4 AND e->>'code' = 'GROUP_HAS_INVALID_ROWS'),
  'Row 4 sibling marked invalid via GROUP_HAS_INVALID_ROWS (atomic group validation)'
);

SELECT ok(
  EXISTS (SELECT 1 FROM private.import_job_rows r, jsonb_array_elements(r.error_messages) e WHERE r.import_job_id = (SELECT job_val FROM _s16) AND r.row_number = 5 AND e->>'code' = 'DUPLICATE_BATCH_IN_FILE')
  AND EXISTS (SELECT 1 FROM private.import_job_rows r, jsonb_array_elements(r.error_messages) e WHERE r.import_job_id = (SELECT job_val FROM _s16) AND r.row_number = 5 AND e->>'code' = 'CONFLICTING_BATCH_EXPIRY_IN_FILE'),
  'Row 5 recorded both DUPLICATE_BATCH_IN_FILE and CONFLICTING_BATCH_EXPIRY_IN_FILE'
);

SELECT ok(
  EXISTS (SELECT 1 FROM private.import_job_rows r, jsonb_array_elements(r.error_messages) e WHERE r.import_job_id = (SELECT job_val FROM _s16) AND r.row_number = 6 AND e->>'code' = 'INVALID_QUANTITY')
  AND EXISTS (SELECT 1 FROM private.import_job_rows r, jsonb_array_elements(r.error_messages) e WHERE r.import_job_id = (SELECT job_val FROM _s16) AND r.row_number = 6 AND e->>'code' = 'INVALID_UNIT_COST')
  AND EXISTS (SELECT 1 FROM private.import_job_rows r, jsonb_array_elements(r.error_messages) e WHERE r.import_job_id = (SELECT job_val FROM _s16) AND r.row_number = 6 AND e->>'code' = 'BATCH_NUMBER_REQUIRED')
  AND EXISTS (SELECT 1 FROM private.import_job_rows r, jsonb_array_elements(r.error_messages) e WHERE r.import_job_id = (SELECT job_val FROM _s16) AND r.row_number = 6 AND e->>'code' = 'EXPIRY_DATE_REQUIRED'),
  'Row 6 recorded INVALID_QUANTITY, INVALID_UNIT_COST, BATCH_NUMBER_REQUIRED, and EXPIRY_DATE_REQUIRED'
);

SELECT ok(
  EXISTS (SELECT 1 FROM private.import_job_rows r, jsonb_array_elements(r.error_messages) e WHERE r.import_job_id = (SELECT job_val FROM _s16) AND r.row_number = 7 AND e->>'code' = 'INTEGER_UNIT_REQUIRED')
  AND EXISTS (SELECT 1 FROM private.import_job_rows r, jsonb_array_elements(r.error_messages) e WHERE r.import_job_id = (SELECT job_val FROM _s16) AND r.row_number = 7 AND e->>'code' = 'BATCH_NOT_ALLOWED_FOR_NON_EXPIRY'),
  'Row 7 recorded INTEGER_UNIT_REQUIRED and BATCH_NOT_ALLOWED_FOR_NON_EXPIRY'
);

SELECT ok(
  EXISTS (SELECT 1 FROM private.import_job_rows r, jsonb_array_elements(r.error_messages) e WHERE r.import_job_id = (SELECT job_val FROM _s16) AND r.row_number = 8 AND e->>'code' = 'UNIT_INACTIVE')
  AND EXISTS (SELECT 1 FROM private.import_job_rows r, jsonb_array_elements(r.error_messages) e WHERE r.import_job_id = (SELECT job_val FROM _s16) AND r.row_number = 8 AND e->>'code' = 'INVALID_EXPIRY_DATE'),
  'Row 8 recorded UNIT_INACTIVE and INVALID_EXPIRY_DATE'
);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"d1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT lives_ok($$SELECT public.rpc_cancel_or_finalize_import_job((SELECT job_val FROM _s16), 'done')$$, 'Cancel job_val');

-- -----------------------------------------------------------------------------
-- 5. Group Hard Limit: 101 rows for 1 product REJECTED; 100 rows ACCEPTED
-- -----------------------------------------------------------------------------
UPDATE _s16 SET job_cap_over = (
  public.rpc_create_import_job('opening_stock', 'csv', 'os-101.csv', 8192, 'reject', gen_random_uuid())->>'job_id'
)::uuid;
SELECT lives_ok($$SELECT public.rpc_mark_import_source_verified((SELECT job_cap_over FROM _s16), 8192, repeat('c', 64))$$, 'Verify job_cap_over');

SELECT lives_ok(
  $$SELECT public.rpc_stage_import_rows(
      (SELECT job_cap_over FROM _s16),
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'row_number', g,
            'raw_payload', jsonb_build_object(
              'sku', 'OS16-CAP',
              'quantity', '1',
              'unit', 'pcs',
              'unit_cost', '500',
              'batch_number', 'B-' || g,
              'expiry_date', '2027-12-31'
            )
          )
          ORDER BY g
        )
        FROM generate_series(1, 101) AS g
      )
    )$$,
  'Stage 101 batch rows for 1 product'
);

UPDATE _s16 SET val_res = public.rpc_finalize_import_validation((SELECT job_cap_over FROM _s16));
SELECT is((SELECT (val_res->>'invalid_rows')::integer FROM _s16), 101, '101-row product group rejected completely (never split)');
SELECT ok(
  (SELECT (val_res->'error_summary'->0->>'code') = 'OPENING_STOCK_GROUP_TOO_LARGE' FROM _s16),
  '101-row rejection reports OPENING_STOCK_GROUP_TOO_LARGE'
);
SELECT lives_ok($$SELECT public.rpc_cancel_or_finalize_import_job((SELECT job_cap_over FROM _s16), 'done')$$, 'Cancel job_cap_over');

UPDATE _s16 SET job_cap_ok = (
  public.rpc_create_import_job('opening_stock', 'csv', 'os-100.csv', 8192, 'reject', gen_random_uuid())->>'job_id'
)::uuid;
SELECT lives_ok($$SELECT public.rpc_mark_import_source_verified((SELECT job_cap_ok FROM _s16), 8192, repeat('d', 64))$$, 'Verify job_cap_ok');
SELECT lives_ok(
  $$SELECT public.rpc_stage_import_rows(
      (SELECT job_cap_ok FROM _s16),
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'row_number', g,
            'raw_payload', jsonb_build_object(
              'sku', 'OS16-CAP',
              'quantity', '1',
              'unit', 'pcs',
              'unit_cost', '500',
              'batch_number', 'OK-' || g,
              'expiry_date', '2027-12-31'
            )
          )
          ORDER BY g
        )
        FROM generate_series(1, 100) AS g
      )
    )$$,
  'Stage exactly 100 batch rows for 1 product'
);
SELECT is(
  (public.rpc_finalize_import_validation((SELECT job_cap_ok FROM _s16))->>'valid_rows')::integer,
  100,
  'Exactly 100 batch rows for 1 product accepted'
);
SELECT lives_ok($$SELECT public.rpc_cancel_or_finalize_import_job((SELECT job_cap_ok FROM _s16), 'done')$$, 'Cancel job_cap_ok');

-- Verify FK ON DELETE RESTRICT on private.import_job_rows.target_product_id for product with no inventory history
RESET ROLE;
SELECT throws_ok(
  $$DELETE FROM public.products WHERE id = 'd1000000-0000-4000-8000-000000000106'$$,
  '23503', NULL,
  'ON DELETE RESTRICT blocks deleting product referenced by private.import_job_rows.target_product_id'
);
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"d1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- -----------------------------------------------------------------------------
-- 6. Duplicate Policy = 'skip' & Commit-Time Engine Failure Savepoint Isolation
-- -----------------------------------------------------------------------------
UPDATE _s16 SET job_skip = (
  public.rpc_create_import_job('opening_stock', 'csv', 'os-skip.csv', 1024, 'skip', gen_random_uuid())->>'job_id'
)::uuid;
SELECT lives_ok($$SELECT public.rpc_mark_import_source_verified((SELECT job_skip FROM _s16), 1024, repeat('e', 64))$$, 'Verify job_skip');
SELECT lives_ok(
  $$SELECT public.rpc_stage_import_rows(
      (SELECT job_skip FROM _s16),
      jsonb_build_array(
        jsonb_build_object('row_number', 1, 'raw_payload', jsonb_build_object('sku', 'OS16-EXIST', 'quantity', '99', 'unit', 'pcs', 'unit_cost', '9999'))
      )
    )$$,
  'Stage duplicate opening stock under skip policy'
);
UPDATE _s16 SET val_res = public.rpc_finalize_import_validation((SELECT job_skip FROM _s16));
SELECT is((SELECT (val_res->>'duplicate_skip_rows')::integer FROM _s16), 1, 'skip policy classifies existing opening_stock as duplicate_skip_rows=1');
UPDATE _s16 SET lease_skip = (public.rpc_start_import_processing((SELECT job_skip FROM _s16), 120)->>'lease_token')::uuid;
UPDATE _s16 SET commit_res = public.rpc_commit_import_chunk((SELECT job_skip FROM _s16), (SELECT lease_skip FROM _s16), 25, 100);
SELECT is((SELECT (commit_res->>'skipped_rows')::integer FROM _s16), 1, 'skip policy transitions duplicate opening_stock row to skipped without touching inventory');

-- Commit-time savepoint isolation: validate OS16-RACE & OS16-OK2 cleanly, THEN post manual opening_stock
-- on OS16-RACE before commit -> OS16-RACE fails inside savepoint while OS16-OK2 commits cleanly!
UPDATE _s16 SET job_race = (
  public.rpc_create_import_job('opening_stock', 'csv', 'os-race.csv', 1024, 'reject', gen_random_uuid())->>'job_id'
)::uuid;
SELECT lives_ok($$SELECT public.rpc_mark_import_source_verified((SELECT job_race FROM _s16), 1024, repeat('f', 64))$$, 'Verify job_race');
SELECT lives_ok(
  $$SELECT public.rpc_stage_import_rows(
      (SELECT job_race FROM _s16),
      jsonb_build_array(
        jsonb_build_object('row_number', 1, 'raw_payload', jsonb_build_object('sku', 'OS16-RACE', 'quantity', '10', 'unit', 'pcs', 'unit_cost', '2000')),
        jsonb_build_object('row_number', 2, 'raw_payload', jsonb_build_object('sku', 'OS16-OK2', 'quantity', '7', 'unit', 'pcs', 'unit_cost', '3000'))
      )
    )$$,
  'Stage OS16-RACE and OS16-OK2'
);
SELECT is((public.rpc_finalize_import_validation((SELECT job_race FROM _s16))->>'valid_groups')::integer, 2, 'Both groups valid at validation time');

-- Race: post manual opening_stock on OS16-RACE after validation, before commit
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'opening_stock',
      gen_random_uuid(),
      jsonb_build_array(jsonb_build_object('product_id', 'd1000000-0000-4000-8000-000000000107', 'entered_quantity', '3', 'unit_cost', '1500'))
    )$$,
  'Post concurrent manual opening_stock on OS16-RACE'
);

UPDATE _s16 SET lease_race = (public.rpc_start_import_processing((SELECT job_race FROM _s16), 120)->>'lease_token')::uuid;
UPDATE _s16 SET commit_res = public.rpc_commit_import_chunk((SELECT job_race FROM _s16), (SELECT lease_race FROM _s16), 25, 100);

SELECT is((SELECT (commit_res->>'status') FROM _s16), 'completed_with_errors', 'Partial group failure finishes as completed_with_errors');
SELECT is((SELECT (commit_res->>'failed_rows')::integer FROM _s16), 1, 'OS16-RACE group failed atomically inside savepoint');
SELECT is((SELECT (commit_res->>'succeeded_rows')::integer FROM _s16), 1, 'Independent sibling group OS16-OK2 succeeded');
SELECT is((SELECT (commit_res->>'transactions_created')::integer FROM _s16), 1, 'Only OS16-OK2 created an import transaction');

RESET ROLE;
SELECT is(
  (SELECT quantity_on_hand FROM public.inventory_balances WHERE product_id = 'd1000000-0000-4000-8000-000000000107'),
  3.0000::numeric(18,4),
  'Failed OS16-RACE savepoint left zero partial balance changes (remains manual qty 3)'
);
SELECT is(
  (SELECT quantity_on_hand FROM public.inventory_balances WHERE product_id = 'd1000000-0000-4000-8000-000000000108'),
  7.0000::numeric(18,4),
  'Independent OS16-OK2 balance updated accurately to 7.0000'
);

-- -----------------------------------------------------------------------------
-- 6b. Mid-group engine failure: batch 2 of 3 fails INSIDE the engine after batch 1
--     was already written -> the ENTIRE group (all batches, movements, balance
--     deltas, transaction header) must roll back atomically.
-- -----------------------------------------------------------------------------
INSERT INTO public.products (id, sku, name, base_unit_id, tracks_expiry, is_active, archived_at)
VALUES ('d1000000-0000-4000-8000-000000000109', 'OS16-MID', 'Uji Atomik Batch', '00000000-0000-4000-8000-000000000101', true, true, NULL);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"d1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

UPDATE _s16 SET job_mid = (
  public.rpc_create_import_job('opening_stock', 'csv', 'os-mid.csv', 1024, 'reject', gen_random_uuid())->>'job_id'
)::uuid;
SELECT lives_ok($$SELECT public.rpc_mark_import_source_verified((SELECT job_mid FROM _s16), 1024, repeat('9', 64))$$, 'Verify job_mid');
SELECT lives_ok(
  $$SELECT public.rpc_stage_import_rows(
      (SELECT job_mid FROM _s16),
      jsonb_build_array(
        jsonb_build_object('row_number', 1, 'raw_payload', jsonb_build_object('sku', 'OS16-MID', 'quantity', '10', 'unit', 'pcs', 'unit_cost', '100', 'batch_number', 'M1', 'expiry_date', '2027-01-31')),
        jsonb_build_object('row_number', 2, 'raw_payload', jsonb_build_object('sku', 'OS16-MID', 'quantity', '20', 'unit', 'pcs', 'unit_cost', '200', 'batch_number', 'M2', 'expiry_date', '2027-02-28')),
        jsonb_build_object('row_number', 3, 'raw_payload', jsonb_build_object('sku', 'OS16-MID', 'quantity', '30', 'unit', 'pcs', 'unit_cost', '300', 'batch_number', 'M3', 'expiry_date', '2027-03-31'))
      )
    )$$,
  'Stage 3-batch OS16-MID group'
);
SELECT is((public.rpc_finalize_import_validation((SELECT job_mid FROM _s16))->>'valid_groups')::integer, 1, 'OS16-MID group valid at validation time');

-- After validation, a stock_in creates batch M2 with a DIFFERENT expiry -> engine will raise
-- BATCH_EXPIRY_MISMATCH on item #2, after item #1 (M1) has already been inserted.
SELECT lives_ok(
  $$SELECT public.rpc_create_and_post_inventory_transaction(
      'stock_in',
      gen_random_uuid(),
      jsonb_build_array(jsonb_build_object('product_id', 'd1000000-0000-4000-8000-000000000109', 'entered_quantity', '5', 'unit_cost', '150', 'batch_number', 'M2', 'expiry_date', '2027-12-31'))
    )$$,
  'Post conflicting stock_in batch M2 after validation'
);

-- Non-transactional write probes: nextval() is NOT rolled back, so these counters prove the engine
-- really inserted the opening_stock header, batch M1 and its movement INSIDE the group transaction
-- before failing on M2 (the end-state checks below then prove those writes were rolled back).
-- Created AFTER the stock_in above so only the import commit is counted. Rolled back with the suite.
RESET ROLE;
CREATE SEQUENCE public._s16_probe_hdr;
CREATE SEQUENCE public._s16_probe_batch;
CREATE SEQUENCE public._s16_probe_move;
CREATE FUNCTION public._s16_probe() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF TG_TABLE_NAME = 'inventory_transactions' THEN
    IF NEW.transaction_type = 'opening_stock'
       AND NEW.idempotency_key = private.opening_stock_group_idempotency_key(
             (SELECT job_mid FROM pg_temp._s16), 'd1000000-0000-4000-8000-000000000109') THEN
      PERFORM pg_catalog.nextval('public._s16_probe_hdr');
    END IF;
  ELSIF NEW.product_id = 'd1000000-0000-4000-8000-000000000109' THEN
    IF TG_TABLE_NAME = 'stock_batches' THEN
      PERFORM pg_catalog.nextval('public._s16_probe_batch');
    ELSE
      PERFORM pg_catalog.nextval('public._s16_probe_move');
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER _s16_probe AFTER INSERT ON public.inventory_transactions FOR EACH ROW EXECUTE FUNCTION public._s16_probe();
CREATE TRIGGER _s16_probe AFTER INSERT ON public.stock_batches FOR EACH ROW EXECUTE FUNCTION public._s16_probe();
CREATE TRIGGER _s16_probe AFTER INSERT ON public.stock_movements FOR EACH ROW EXECUTE FUNCTION public._s16_probe();
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"d1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

UPDATE _s16 SET lease_mid = (public.rpc_start_import_processing((SELECT job_mid FROM _s16), 120)->>'lease_token')::uuid;
UPDATE _s16 SET commit_res = public.rpc_commit_import_chunk((SELECT job_mid FROM _s16), (SELECT lease_mid FROM _s16), 25, 100);

SELECT is((SELECT (commit_res->>'failed_rows')::integer FROM _s16), 3, 'All 3 OS16-MID batch rows failed together');
SELECT is((SELECT (commit_res->>'transactions_created')::integer FROM _s16), 0, 'Mid-group failure created zero import transactions');
SELECT is((SELECT commit_res->>'status' FROM _s16), 'failed', 'Job with only a failed group finishes as failed');

SELECT throws_ok(
  $$SELECT public.rpc_commit_import_chunk((SELECT job_mid FROM _s16), (SELECT lease_mid FROM _s16), 25, 100)$$,
  '23514', NULL,
  'Re-committing a finished job is rejected (lease released) and cannot double-post'
);

RESET ROLE;
SELECT is(
  (SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM public._s16_probe_hdr),
  1::bigint,
  'Probe: engine inserted the OS16-MID opening_stock header inside the group transaction'
);
SELECT is(
  (SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM public._s16_probe_batch),
  1::bigint,
  'Probe: engine inserted batch M1 (item #1) before failing on M2 (item #2)'
);
SELECT is(
  (SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM public._s16_probe_move),
  1::bigint,
  'Probe: engine inserted the M1 stock movement before failing on M2'
);
DROP TRIGGER _s16_probe ON public.inventory_transactions;
DROP TRIGGER _s16_probe ON public.stock_batches;
DROP TRIGGER _s16_probe ON public.stock_movements;
SELECT is(
  (SELECT count(*)::integer FROM public.inventory_transactions
   WHERE idempotency_key = private.opening_stock_group_idempotency_key((SELECT job_mid FROM _s16), 'd1000000-0000-4000-8000-000000000109')),
  0,
  'Persisted state: the probed opening_stock header was rolled back'
);
SELECT is(
  (SELECT count(*)::integer FROM public.stock_batches
   WHERE product_id = 'd1000000-0000-4000-8000-000000000109' AND batch_number IN ('M1', 'M3')),
  0,
  'Batch M1 (written before the failing item) was rolled back; M3 never created'
);
SELECT is(
  (SELECT count(*)::integer FROM public.inventory_transaction_items AS iti
   JOIN public.inventory_transactions AS it ON it.id = iti.transaction_id
   WHERE iti.product_id = 'd1000000-0000-4000-8000-000000000109' AND it.transaction_type = 'opening_stock'),
  0,
  'Zero opening_stock transaction items persisted for OS16-MID'
);
SELECT is(
  (SELECT count(*)::integer FROM public.stock_movements WHERE product_id = 'd1000000-0000-4000-8000-000000000109'),
  1,
  'Only the stock_in movement exists for OS16-MID (no partial opening movements)'
);
SELECT is(
  (SELECT quantity_on_hand FROM public.inventory_balances WHERE product_id = 'd1000000-0000-4000-8000-000000000109'),
  5.0000::numeric(18,4),
  'OS16-MID balance unchanged by failed group (stock_in qty 5 only)'
);
SELECT is(
  (SELECT count(*)::integer FROM private.import_job_rows
   WHERE import_job_id = (SELECT job_mid FROM _s16)
     AND validation_status = 'failed'
     AND created_transaction_id IS NULL
     AND error_messages @> '[{"code":"BATCH_EXPIRY_MISMATCH"}]'::jsonb),
  3,
  'Every source row of the failed group carries BATCH_EXPIRY_MISMATCH and no transaction link'
);

-- -----------------------------------------------------------------------------
-- 7. Feature Gates (expiry_tracking disabled, import_export disabled) & Maintenance
-- -----------------------------------------------------------------------------
-- Test expiry_tracking disabled: expiry-tracked product rejected, non-expiry unaffected
UPDATE public.feature_flags SET enabled = false WHERE feature_key = 'expiry_tracking';

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"d1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

UPDATE _s16 SET job_no_exp = (
  public.rpc_create_import_job('opening_stock', 'csv', 'os-noexp.csv', 512, 'reject', gen_random_uuid())->>'job_id'
)::uuid;
SELECT lives_ok($$SELECT public.rpc_mark_import_source_verified((SELECT job_no_exp FROM _s16), 512, repeat('1', 64))$$, 'Verify job_no_exp');
SELECT lives_ok(
  $$SELECT public.rpc_stage_import_rows(
      (SELECT job_no_exp FROM _s16),
      jsonb_build_array(
        jsonb_build_object('row_number', 1, 'raw_payload', jsonb_build_object('sku', 'OS16-EXP-B', 'quantity', '2', 'unit', 'kg', 'unit_cost', '1000', 'batch_number', 'B1', 'expiry_date', '2027-01-01'))
      )
    )$$,
  'Stage expiry-tracked row while expiry_tracking=false'
);
UPDATE _s16 SET val_res = public.rpc_finalize_import_validation((SELECT job_no_exp FROM _s16));
SELECT is((SELECT (val_res->>'invalid_rows')::integer FROM _s16), 1, 'Expiry-tracked product rejected when expiry_tracking is disabled');
SELECT ok(
  (SELECT (val_res->'error_summary'->0->>'code') = 'EXPIRY_TRACKING_DISABLED' FROM _s16),
  'Reports structured EXPIRY_TRACKING_DISABLED'
);
SELECT lives_ok($$SELECT public.rpc_cancel_or_finalize_import_job((SELECT job_no_exp FROM _s16), 'done')$$, 'Cancel job_no_exp');

-- Maintenance active blocks validation & commit with 55P03
RESET ROLE;
UPDATE public.feature_flags SET enabled = true WHERE feature_key = 'expiry_tracking';
UPDATE private.system_operations
SET state = 'active', operation_id = gen_random_uuid(), operation_type = 'backup',
    owner_id = 'd1000000-0000-4000-8000-000000000001', fencing_token = fencing_token + 1,
    started_at = now(), heartbeat_at = now(), lease_expires_at = now() + interval '5 minutes'
WHERE id = 1;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"d1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT throws_ok(
  $$SELECT public.rpc_finalize_import_validation((SELECT job_main FROM _s16))$$,
  '55P03', NULL,
  'Maintenance mode blocks rpc_finalize_import_validation with 55P03'
);
SELECT throws_ok(
  $$SELECT public.rpc_commit_import_chunk((SELECT job_main FROM _s16), gen_random_uuid(), 25, 100)$$,
  '55P03', NULL,
  'Maintenance mode blocks rpc_commit_import_chunk with 55P03'
);

-- Read-only error history STILL works during maintenance
SELECT lives_ok(
  $$SELECT public.rpc_get_import_job_errors((SELECT job_main FROM _s16), 0, 10, ARRAY['processed']::text[])$$,
  'rpc_get_import_job_errors remains accessible during maintenance'
);

RESET ROLE;
UPDATE private.system_operations
SET state = 'idle', operation_id = NULL, operation_type = NULL, owner_id = NULL,
    started_at = NULL, heartbeat_at = NULL, lease_expires_at = NULL
WHERE id = 1;

-- import_export disabled blocks validation
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"d1000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT lives_ok($$SELECT public.rpc_set_feature_enabled('import_export', false)$$, 'Disable import_export when no active jobs exist');
SELECT throws_ok(
  $$SELECT public.rpc_finalize_import_validation((SELECT job_main FROM _s16))$$,
  '23514', NULL,
  'import_export disabled blocks rpc_finalize_import_validation'
);
SELECT lives_ok($$SELECT public.rpc_set_feature_enabled('import_export', true)$$, 'Re-enable import_export');

-- -----------------------------------------------------------------------------
-- 8. Full Inventory Reconciliation & Products Import Regression Compatibility
-- -----------------------------------------------------------------------------
SELECT is(
  (public.rpc_reconcile_inventory_balance()->>'is_consistent')::boolean,
  true,
  'rpc_reconcile_inventory_balance() is 100% consistent after all Opening Stock imports'
);

UPDATE _s16 SET job_prod_reg = (
  public.rpc_create_import_job('products', 'csv', 'prod-reg.csv', 256, 'reject', gen_random_uuid())->>'job_id'
)::uuid;
SELECT lives_ok($$SELECT public.rpc_mark_import_source_verified((SELECT job_prod_reg FROM _s16), 256, repeat('2', 64))$$, 'Verify Products regression job');
SELECT lives_ok(
  $$SELECT public.rpc_stage_import_rows(
      (SELECT job_prod_reg FROM _s16),
      jsonb_build_array(jsonb_build_object('row_number', 1, 'raw_payload', jsonb_build_object('product_name', 'Regresi Produk 16', 'sku', 'OS16-REG-PROD', 'base_unit', 'pcs', 'minimum_stock', '2', 'tracks_expiry', 'false')))
    )$$,
  'Stage Products regression row'
);
SELECT is((public.rpc_finalize_import_validation((SELECT job_prod_reg FROM _s16))->>'creatable_rows')::integer, 1, 'Products Import validation still works identically after Phase 4D');
UPDATE _s16 SET lease_prod = (public.rpc_start_import_processing((SELECT job_prod_reg FROM _s16), 120)->>'lease_token')::uuid;
SELECT is((public.rpc_commit_import_chunk((SELECT job_prod_reg FROM _s16), (SELECT lease_prod FROM _s16), 25, 100)->>'succeeded_rows')::integer, 1, 'Products Import commit still works identically after Phase 4D');

SELECT * FROM finish();
ROLLBACK;
