-- =============================================================================
-- pgTAP Test Suite 02: RLS, Explicit Grants, Owner Authorization & Maintenance Lock
-- =============================================================================

BEGIN;

SELECT plan(53);

-- -----------------------------------------------------------------------------
-- 1. Verify RLS is enabled on ALL 26 tables (22 public + 4 private)
-- -----------------------------------------------------------------------------
SELECT is(
  (
    SELECT count(*)::int
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
      AND c.relrowsecurity = true
  ),
  22,
  'RLS is enabled on all 22 public business tables'
);

SELECT is(
  (
    SELECT count(*)::int
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'private'
      AND c.relkind = 'r'
      AND c.relrowsecurity = true
  ),
  4,
  'RLS is enabled on all 4 private internal tables'
);

-- Seed test Auth users: one Owner + one non-Owner authenticated user
INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('10000000-0000-4000-8000-000000000001', 'owner@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('10000000-0000-4000-8000-000000000002', 'stranger@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now());

INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
VALUES ('10000000-0000-4000-8000-000000000001', 'Pemilik Toko', 'owner', 'id');

INSERT INTO public.products (id, sku, name, base_unit_id)
VALUES ('20000000-0000-4000-8000-000000000001', 'RLS-TEST-01', 'Beras 5kg', '00000000-0000-4000-8000-000000000104');

-- -----------------------------------------------------------------------------
-- 2. Verify ANON role has ZERO access to business tables, private schema, or helpers
-- -----------------------------------------------------------------------------
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claims', '{}', true);

SELECT throws_ok(
  $$SELECT private.is_owner()$$,
  '42501',
  NULL,
  'anon cannot execute private.is_owner()'
);

SELECT throws_ok(
  $$SELECT * FROM public.business_settings$$,
  '42501',
  NULL,
  'anon is denied SELECT on public.business_settings'
);

SELECT throws_ok(
  $$SELECT * FROM public.products$$,
  '42501',
  NULL,
  'anon is denied SELECT on public.products'
);

SELECT throws_ok(
  $$SELECT * FROM public.inventory_balances$$,
  '42501',
  NULL,
  'anon is denied SELECT on public.inventory_balances'
);

SELECT throws_ok(
  $$SELECT * FROM public.stock_movements$$,
  '42501',
  NULL,
  'anon is denied SELECT on public.stock_movements'
);

SELECT throws_ok(
  $$INSERT INTO public.categories (name) VALUES ('Anon Category')$$,
  '42501',
  NULL,
  'anon is denied INSERT on public.categories'
);

SELECT throws_ok(
  $$SELECT * FROM private.system_operations$$,
  '42501',
  NULL,
  'anon is denied access to private.system_operations'
);

RESET ROLE;

-- -----------------------------------------------------------------------------
-- 3. Verify AUTHENTICATED NON-OWNER has zero visibility and zero write access
-- -----------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000002', true);
SELECT set_config('request.jwt.claims', '{"sub":"10000000-0000-4000-8000-000000000002","role":"authenticated"}', true);

SELECT is(private.is_owner(), false, 'Non-Owner authenticated user gets private.is_owner() = false');

SELECT throws_ok(
  $$SELECT private.require_owner()$$,
  '42501',
  NULL,
  'Non-Owner authenticated user is denied direct EXECUTE on private.require_owner()'
);

SELECT is((SELECT count(*)::int FROM public.business_settings), 0, 'Non-Owner sees 0 rows in business_settings');
SELECT is((SELECT count(*)::int FROM public.products), 0, 'Non-Owner sees 0 rows in products');
SELECT is((SELECT count(*)::int FROM public.profiles), 0, 'Non-Owner sees 0 rows in profiles');
SELECT is((SELECT count(*)::int FROM public.feature_flags), 0, 'Non-Owner sees 0 rows in feature_flags');

SELECT throws_ok(
  $$INSERT INTO public.categories (name) VALUES ('Unauthorized Category')$$,
  '42501',
  NULL,
  'Non-Owner is blocked by RLS from inserting into public.categories'
);

SELECT throws_ok(
  $$SELECT * FROM private.system_operations$$,
  '42501',
  NULL,
  'Non-Owner is denied direct access to private.system_operations'
);

RESET ROLE;

-- -----------------------------------------------------------------------------
-- 4. Verify AUTHENTICATED OWNER has allowed access AND is blocked from direct
--    mutations on balances, ledger, feature_flags, audit_logs, and private tables
-- -----------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"10000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT is(private.is_owner(), true, 'Owner authenticated user gets private.is_owner() = true');

SELECT throws_ok(
  $$SELECT private.require_owner()$$,
  '42501',
  NULL,
  'Owner authenticated user is denied direct EXECUTE on private.require_owner()'
);

SELECT throws_ok(
  $$SELECT private.assert_not_in_maintenance()$$,
  '42501',
  NULL,
  'Owner authenticated user is denied direct EXECUTE on private.assert_not_in_maintenance()'
);

SELECT throws_ok(
  $$SELECT private.write_audit_log('10000000-0000-4000-8000-000000000001', 'forged', 'product')$$,
  '42501',
  NULL,
  'Owner authenticated user is denied direct EXECUTE on private.write_audit_log()'
);

SELECT is((SELECT count(*)::int FROM public.business_settings), 1, 'Owner can SELECT business_settings');
SELECT is((SELECT count(*)::int FROM public.feature_flags), 4, 'Owner can SELECT feature_flags');
SELECT is((SELECT count(*)::int FROM public.products), 1, 'Owner can SELECT products');

SELECT lives_ok(
  $$INSERT INTO public.categories (name) VALUES ('Sembako')$$,
  'Owner can INSERT master data into public.categories'
);

SELECT lives_ok(
  $$UPDATE public.profiles SET preferred_language = 'en' WHERE user_id = '10000000-0000-4000-8000-000000000001'$$,
  'Owner can UPDATE own preferred_language on public.profiles'
);

-- Direct mutations to sensitive/ledger/balance tables MUST fail
SELECT throws_ok(
  $$INSERT INTO public.inventory_balances (product_id, location_id, quantity_on_hand)
    VALUES ('20000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000201', 100)$$,
  '42501',
  NULL,
  'Owner is denied direct INSERT on public.inventory_balances'
);

SELECT throws_ok(
  $$INSERT INTO public.batch_inventory_balances (product_id, location_id, batch_id, quantity_on_hand)
    VALUES ('20000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000201', gen_random_uuid(), 50)$$,
  '42501',
  NULL,
  'Owner is denied direct INSERT on public.batch_inventory_balances'
);

SELECT throws_ok(
  $$INSERT INTO public.stock_movements (allocation_id, transaction_id, product_id, location_id, quantity_delta, unit_cost_snapshot, value_delta)
    VALUES (gen_random_uuid(), gen_random_uuid(), '20000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000201', 10, 1000, 10000)$$,
  '42501',
  NULL,
  'Owner is denied direct INSERT on public.stock_movements'
);

SELECT throws_ok(
  $$INSERT INTO public.inventory_transactions (transaction_number, transaction_type, created_by, posted_by, idempotency_key, request_hash)
    VALUES ('DIRECT-01', 'stock_in', '10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', gen_random_uuid(), '1234567890abcdef')$$,
  '42501',
  NULL,
  'Owner is denied direct INSERT on public.inventory_transactions'
);

SELECT throws_ok(
  $$UPDATE public.feature_flags SET enabled = true WHERE feature_key = 'expiry_tracking'$$,
  '42501',
  NULL,
  'Owner is denied direct UPDATE on public.feature_flags (must use RPC)'
);

SELECT throws_ok(
  $$INSERT INTO public.audit_logs (actor_id, action, entity_type) VALUES ('10000000-0000-4000-8000-000000000001', 'forged', 'product')$$,
  '42501',
  NULL,
  'Owner is denied direct INSERT on public.audit_logs'
);

SELECT throws_ok(
  $$DELETE FROM public.products WHERE id = '20000000-0000-4000-8000-000000000001'$$,
  '42501',
  NULL,
  'Owner is denied direct DELETE on public.products (archive only)'
);

SELECT throws_ok(
  $$UPDATE public.profiles SET role = 'owner' WHERE user_id = '10000000-0000-4000-8000-000000000001'$$,
  '42501',
  NULL,
  'Owner is denied column-level UPDATE on profiles.role'
);

SELECT throws_ok(
  $$INSERT INTO public.stock_counts (count_number, location_id, status, created_by, posted_by, completed_at)
    VALUES ('FORGED-POST', '00000000-0000-4000-8000-000000000201', 'posted', '10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', now())$$,
  '42501',
  NULL,
  'Owner cannot directly insert a stock_count with status = posted'
);

-- Private schema tables remain completely inaccessible even to Owner
SELECT throws_ok(
  $$SELECT * FROM private.system_operations$$,
  '42501',
  NULL,
  'Owner is denied direct access to private.system_operations'
);

SELECT throws_ok(
  $$SELECT * FROM private.import_job_rows$$,
  '42501',
  NULL,
  'Owner is denied direct access to private.import_job_rows'
);

SELECT throws_ok(
  $$SELECT * FROM private.restore_sessions$$,
  '42501',
  NULL,
  'Owner is denied direct access to private.restore_sessions'
);

SELECT throws_ok(
  $$SELECT * FROM private.restore_staging_records$$,
  '42501',
  NULL,
  'Owner is denied direct access to private.restore_staging_records'
);

RESET ROLE;

-- -----------------------------------------------------------------------------
-- 5. Verify maintenance lock blocks Owner business writes while permitting reads
-- -----------------------------------------------------------------------------
UPDATE private.system_operations
SET
  operation_id = gen_random_uuid(),
  operation_type = 'backup',
  state = 'active',
  owner_id = '10000000-0000-4000-8000-000000000001',
  fencing_token = fencing_token + 1,
  started_at = now(),
  heartbeat_at = now(),
  lease_expires_at = now() + INTERVAL '5 minutes'
WHERE id = 1;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"10000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT is((SELECT count(*)::int FROM public.products), 1, 'Reads remain allowed for Owner during active maintenance');
SELECT is((SELECT count(*)::int FROM public.profiles), 1, 'Profile reads remain allowed for Owner during active maintenance');

SELECT throws_ok(
  $$INSERT INTO public.categories (name) VALUES ('Blocked During Backup')$$,
  '55P03',
  NULL,
  'Master-data writes are blocked during active maintenance lock'
);

SELECT throws_ok(
  $$UPDATE public.profiles SET preferred_language = 'id' WHERE user_id = '10000000-0000-4000-8000-000000000001'$$,
  '55P03',
  NULL,
  'Profile writes are blocked during active maintenance lock (backup manifest metadata guard)'
);

RESET ROLE;

-- Restore maintenance state to idle before testing future RPC default privileges & protected wrapper
UPDATE private.system_operations
SET state = 'idle', operation_id = NULL, operation_type = NULL, owner_id = NULL, started_at = NULL, heartbeat_at = NULL, lease_expires_at = NULL
WHERE id = 1;

-- -----------------------------------------------------------------------------
-- 6. Verify global default privileges for future functions & protected RPC pattern
--    (All probe functions are created as actual migration owner `postgres` and
--     rolled back cleanly at the end of this pgTAP transaction.)
-- -----------------------------------------------------------------------------
CREATE FUNCTION public._pgtap_future_rpc_default()
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$ SELECT true; $$;

CREATE FUNCTION private._pgtap_future_helper_default()
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$ SELECT true; $$;

SELECT is(
  has_function_privilege('public', 'public._pgtap_future_rpc_default()', 'EXECUTE'),
  false,
  'Future public function created by postgres does NOT grant default EXECUTE to PUBLIC'
);

SELECT is(
  has_function_privilege('anon', 'public._pgtap_future_rpc_default()', 'EXECUTE'),
  false,
  'Future public function created by postgres does NOT grant default EXECUTE to anon'
);

SELECT is(
  has_function_privilege('authenticated', 'public._pgtap_future_rpc_default()', 'EXECUTE'),
  false,
  'Future public function created by postgres does NOT grant default EXECUTE to authenticated'
);

SELECT is(
  has_function_privilege('public', 'private._pgtap_future_helper_default()', 'EXECUTE'),
  false,
  'Future private helper created by postgres does NOT grant default EXECUTE to PUBLIC'
);

SELECT is(
  has_function_privilege('anon', 'private._pgtap_future_helper_default()', 'EXECUTE'),
  false,
  'Future private helper created by postgres does NOT grant default EXECUTE to anon'
);

SELECT is(
  has_function_privilege('authenticated', 'private._pgtap_future_helper_default()', 'EXECUTE'),
  false,
  'Future private helper created by postgres does NOT grant default EXECUTE to authenticated'
);

-- Simulate a Milestone 2+ protected public RPC entry point calling internal private helpers
CREATE FUNCTION public._pgtap_protected_rpc_probe()
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_owner_id UUID;
BEGIN
  v_owner_id := private.require_owner();
  PERFORM private.assert_not_in_maintenance();
  RETURN v_owner_id;
END;
$$;

REVOKE ALL ON FUNCTION public._pgtap_protected_rpc_probe() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._pgtap_protected_rpc_probe() TO authenticated;

SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claims', '{}', true);

SELECT throws_ok(
  $$SELECT public._pgtap_protected_rpc_probe()$$,
  '42501',
  NULL,
  'anon cannot execute protected public RPC entry point'
);

RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000002', true);
SELECT set_config('request.jwt.claims', '{"sub":"10000000-0000-4000-8000-000000000002","role":"authenticated"}', true);

SELECT throws_ok(
  $$SELECT public._pgtap_protected_rpc_probe()$$,
  '42501',
  NULL,
  'Non-Owner authenticated user is rejected inside protected public RPC via private.require_owner()'
);

RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"10000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT is(
  public._pgtap_protected_rpc_probe(),
  '10000000-0000-4000-8000-000000000001'::uuid,
  'Authenticated Owner succeeds calling protected public RPC which invokes private helpers securely'
);

RESET ROLE;

UPDATE private.system_operations
SET
  operation_id = gen_random_uuid(),
  operation_type = 'restore',
  state = 'active',
  owner_id = '10000000-0000-4000-8000-000000000001',
  fencing_token = fencing_token + 1,
  started_at = now(),
  heartbeat_at = now(),
  lease_expires_at = now() + INTERVAL '5 minutes'
WHERE id = 1;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"10000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

SELECT throws_ok(
  $$SELECT public._pgtap_protected_rpc_probe()$$,
  '55P03',
  NULL,
  'Protected public RPC blocks Owner mutations during active maintenance via private.assert_not_in_maintenance()'
);

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
