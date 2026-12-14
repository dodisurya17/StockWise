BEGIN;
SELECT plan(18);

-- -----------------------------------------------------------------------------
-- 1. Function existence & least-privilege grants
-- -----------------------------------------------------------------------------
SELECT has_function(
  'public',
  'rpc_get_system_operation_status',
  ARRAY[]::text[],
  'public.rpc_get_system_operation_status() exists'
);

SELECT is(
  has_function_privilege('public', 'public.rpc_get_system_operation_status()', 'EXECUTE'),
  false,
  'PUBLIC role cannot execute public.rpc_get_system_operation_status()'
);

SELECT is(
  has_function_privilege('anon', 'public.rpc_get_system_operation_status()', 'EXECUTE'),
  false,
  'anon role cannot execute public.rpc_get_system_operation_status()'
);

SELECT is(
  has_function_privilege('authenticated', 'public.rpc_get_system_operation_status()', 'EXECUTE'),
  true,
  'authenticated role has EXECUTE privilege on public.rpc_get_system_operation_status()'
);

SELECT is(
  has_table_privilege('authenticated', 'private.system_operations', 'SELECT'),
  false,
  'authenticated role still has NO direct SELECT privilege on private.system_operations'
);

-- -----------------------------------------------------------------------------
-- 2. Seed Owner & non-Owner test users inside rolled-back transaction
-- -----------------------------------------------------------------------------
INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('44444444-4444-4444-8444-444444444444', 'owner-maint@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('55555555-5555-4555-8555-555555555555', 'other-maint@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now());

INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
VALUES ('44444444-4444-4444-8444-444444444444', 'Owner Maintenance Test', 'owner', 'id');

-- -----------------------------------------------------------------------------
-- 3. Authorization checks (anon & non-Owner authenticated rejected)
-- -----------------------------------------------------------------------------
SET LOCAL ROLE anon;
SELECT throws_ok(
  $$SELECT public.rpc_get_system_operation_status()$$,
  '42501',
  NULL,
  'anon execution of rpc_get_system_operation_status() is rejected'
);
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"55555555-5555-4555-8555-555555555555","role":"authenticated"}', true);
SELECT throws_ok(
  $$SELECT public.rpc_get_system_operation_status()$$,
  '42501',
  NULL,
  'non-Owner authenticated execution of rpc_get_system_operation_status() is rejected'
);

-- -----------------------------------------------------------------------------
-- 4. Authoritative status reads for authenticated Owner
-- -----------------------------------------------------------------------------
SELECT set_config('request.jwt.claims', '{"sub":"44444444-4444-4444-8444-444444444444","role":"authenticated"}', true);

SELECT is(
  (public.rpc_get_system_operation_status())->>'state',
  'idle',
  'Owner reads idle state by default'
);

SELECT is(
  (public.rpc_get_system_operation_status())->>'operation_type',
  NULL::text,
  'Owner reads NULL operation_type when idle'
);

RESET ROLE;

-- Simulate active backup maintenance state
UPDATE private.system_operations
SET
  state            = 'active',
  operation_id     = '66666666-6666-4666-8666-666666666666',
  operation_type   = 'backup',
  owner_id         = '44444444-4444-4444-8444-444444444444',
  fencing_token    = fencing_token + 1,
  started_at       = now(),
  heartbeat_at     = now(),
  lease_expires_at = now() + interval '5 minutes'
WHERE id = 1;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"44444444-4444-4444-8444-444444444444","role":"authenticated"}', true);

SELECT is(
  (public.rpc_get_system_operation_status())->>'state',
  'active',
  'Owner reads authoritative active maintenance state'
);

SELECT is(
  (public.rpc_get_system_operation_status())->>'operation_type',
  'backup',
  'Owner reads authoritative operation_type when active'
);

SELECT ok(
  ((public.rpc_get_system_operation_status()) ? 'fencing_token') = false,
  'Read-only status RPC does not expose internal fencing_token'
);

SELECT ok(
  ((public.rpc_get_system_operation_status()) ? 'operation_id') = false,
  'Read-only status RPC does not expose internal operation_id'
);

SELECT ok(
  ((public.rpc_get_system_operation_status()) ? 'owner_id') = false,
  'Read-only status RPC does not expose internal owner_id'
);

SELECT ok(
  ((public.rpc_get_system_operation_status()) ? 'recovery_metadata') = false,
  'Read-only status RPC does not expose internal recovery_metadata'
);

SELECT is(
  (
    SELECT array_agg(k ORDER BY k)
    FROM jsonb_object_keys(public.rpc_get_system_operation_status()) AS k
  ),
  ARRAY['heartbeat_at', 'lease_expires_at', 'operation_type', 'started_at', 'state']::text[],
  'Read-only status RPC returns only the minimum approved status fields'
);

RESET ROLE;

-- Simulate recovery_required restore state
UPDATE private.system_operations
SET
  state          = 'recovery_required',
  operation_type = 'restore'
WHERE id = 1;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"44444444-4444-4444-8444-444444444444","role":"authenticated"}', true);

SELECT is(
  (public.rpc_get_system_operation_status())->>'state',
  'recovery_required',
  'Owner reads authoritative recovery_required state'
);

SELECT is(
  (public.rpc_get_system_operation_status())->>'operation_type',
  'restore',
  'Owner reads authoritative restore operation_type during recovery_required'
);

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
