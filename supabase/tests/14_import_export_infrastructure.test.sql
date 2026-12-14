-- =============================================================================
-- pgTAP Suite 14: M4 Phase 4B Import/Export Infrastructure, Leases, Immutability,
--                 Traceability, Structured Engine Codes & Storage Scope
-- =============================================================================

BEGIN;

SELECT plan(70);

-- -----------------------------------------------------------------------------
-- 1. Least-privilege RPC grants (authenticated ONLY; NO PUBLIC, anon, service_role)
-- -----------------------------------------------------------------------------
SELECT is(
  (
    SELECT pg_catalog.count(*)::integer
    FROM (
      VALUES
        ('public.rpc_create_import_job(text,text,text,bigint,text,uuid)'),
        ('public.rpc_mark_import_source_verified(uuid,bigint,text)'),
        ('public.rpc_fail_import_source_verification(uuid,text,jsonb)'),
        ('public.rpc_stage_import_rows(uuid,jsonb)'),
        ('public.rpc_finalize_import_validation(uuid)'),
        ('public.rpc_start_import_processing(uuid,integer)'),
        ('public.rpc_heartbeat_import_lease(uuid,uuid,integer)'),
        ('public.rpc_commit_import_chunk(uuid,uuid,integer,integer)'),
        ('public.rpc_cancel_or_finalize_import_job(uuid,text)'),
        ('public.rpc_expire_stale_import_jobs(integer)'),
        ('public.rpc_mark_import_storage_cleaned(uuid[])'),
        ('public.rpc_get_import_job_errors(uuid,integer,integer,text[])')
    ) AS f(sig)
    WHERE has_function_privilege('authenticated', f.sig, 'EXECUTE') = true
      AND has_function_privilege('anon', f.sig, 'EXECUTE') = false
      AND has_function_privilege('public', f.sig, 'EXECUTE') = false
      AND has_function_privilege('service_role', f.sig, 'EXECUTE') = false
  ),
  12,
  'All 12 public import RPCs grant EXECUTE to authenticated ONLY (not PUBLIC, anon, or service_role)'
);

SELECT is(
  has_function_privilege('authenticated', 'public.rpc_create_and_post_inventory_transaction(text,uuid,jsonb,uuid,uuid,text,text,text)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.rpc_create_and_post_inventory_transaction(text,uuid,jsonb,uuid,uuid,text,text,text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.rpc_create_and_post_inventory_transaction(text,uuid,jsonb,uuid,uuid,text,text,text)', 'EXECUTE'),
  true,
  'M2 rpc_create_and_post_inventory_transaction preserves existing grants'
);

SELECT is(
  has_table_privilege('authenticated', 'private.import_job_rows', 'SELECT'),
  false,
  'authenticated still has NO direct SELECT privilege on private.import_job_rows'
);

SELECT is(
  has_table_privilege('authenticated', 'public.import_jobs', 'INSERT')
  OR has_table_privilege('authenticated', 'public.import_jobs', 'UPDATE')
  OR has_table_privilege('authenticated', 'public.import_jobs', 'DELETE'),
  false,
  'authenticated remains SELECT-only on public.import_jobs'
);

-- -----------------------------------------------------------------------------
-- 2. Genuine RFC 4122 UUIDv5 & Opening Stock deterministic key derivation
-- -----------------------------------------------------------------------------
SELECT is(
  private.uuid_v5('6ba7b810-9dad-11d1-80b4-00c04fd430c8'::uuid, 'python.org'),
  '886313e1-3b8a-5372-9b90-0c9aee199e5d'::uuid,
  'private.uuid_v5 matches official RFC 4122 DNS test vector for python.org'
);

SELECT is(
  private.uuid_v5('6ba7b810-9dad-11d1-80b4-00c04fd430c8'::uuid, 'www.example.com'),
  '2ed6657d-e927-568b-95e1-2665a8aea6a2'::uuid,
  'private.uuid_v5 matches official RFC 4122 DNS test vector for www.example.com'
);

SELECT is(
  private.opening_stock_group_idempotency_key(
    '10000000-0000-4000-8000-000000000001'::uuid,
    '20000000-0000-4000-8000-000000000001'::uuid
  ),
  '50203198-4a54-5233-a6ec-c46913a58fcf'::uuid,
  'private.opening_stock_group_idempotency_key matches pinned cross-runtime StockWise custom-namespace UUIDv5 vector'
);

SELECT is(
  private.opening_stock_group_idempotency_key(
    '10000000-0000-4000-8000-000000000001'::uuid,
    '20000000-0000-4000-8000-000000000001'::uuid
  ),
  private.opening_stock_group_idempotency_key(
    '10000000-0000-4000-8000-000000000001'::uuid,
    '20000000-0000-4000-8000-000000000001'::uuid
  ),
  'Opening Stock group idempotency key is stable across repeated calls'
);

SELECT isnt(
  private.opening_stock_group_idempotency_key(
    '10000000-0000-4000-8000-000000000001'::uuid,
    '20000000-0000-4000-8000-000000000001'::uuid
  ),
  private.opening_stock_group_idempotency_key(
    '10000000-0000-4000-8000-000000000001'::uuid,
    '20000000-0000-4000-8000-000000000002'::uuid
  ),
  'Different product groups in the same job yield distinct idempotency keys'
);

SELECT isnt(
  private.opening_stock_group_idempotency_key(
    '10000000-0000-4000-8000-000000000001'::uuid,
    '20000000-0000-4000-8000-000000000001'::uuid
  ),
  private.opening_stock_group_idempotency_key(
    '10000000-0000-4000-8000-000000000002'::uuid,
    '20000000-0000-4000-8000-000000000001'::uuid
  ),
  'Same product across different import jobs yields distinct idempotency keys'
);

-- -----------------------------------------------------------------------------
-- 3. Independent unit code vs unit name resolution (ambiguity rejection)
-- -----------------------------------------------------------------------------
INSERT INTO public.units (id, name, code, symbol, dimension, allows_decimal, is_active)
VALUES
  ('00000000-0000-4000-8000-000000000401', 'Kotak Khusus', 'ambig_u', 'amb1', 'count', false, true),
  ('00000000-0000-4000-8000-000000000402', 'ambig_u', 'ktk_khusus', 'amb2', 'count', false, true),
  ('00000000-0000-4000-8000-000000000403', 'Unit Nonaktif', 'inact_u', 'ina', 'count', false, false);

SELECT is(
  (SELECT unit_code FROM private.resolve_active_unit_strict('  PCS  ')),
  'pcs',
  'resolve_active_unit_strict resolves unambiguous unit code case-insensitively'
);

SELECT is(
  (SELECT unit_code FROM private.resolve_active_unit_strict('Kilogram')),
  'kg',
  'resolve_active_unit_strict resolves unambiguous unit name case-insensitively'
);

SELECT is(
  (SELECT error_code FROM private.resolve_active_unit_strict('AMBIG_U')),
  'AMBIGUOUS_UNIT_REFERENCE',
  'resolve_active_unit_strict rejects input matching code of one unit and name of another'
);

SELECT is(
  (SELECT error_code FROM private.resolve_active_unit_strict('inact_u')),
  'UNIT_INACTIVE',
  'resolve_active_unit_strict returns UNIT_INACTIVE for inactive units'
);

SELECT is(
  (SELECT error_code FROM private.resolve_active_unit_strict('nonexistent_unit_xyz')),
  'UNIT_NOT_FOUND',
  'resolve_active_unit_strict returns UNIT_NOT_FOUND for unknown units'
);

-- -----------------------------------------------------------------------------
-- 4. Seed test Owner, non-Owner, and test products inside rolled-back TX
-- -----------------------------------------------------------------------------
INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('77777777-7777-4777-8777-777777777777', 'owner-4b@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('88888888-8888-4888-8888-888888888888', 'other-4b@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now());

INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
VALUES ('77777777-7777-4777-8777-777777777777', 'Owner Phase 4B', 'owner', 'id');

INSERT INTO public.products (id, sku, name, base_unit_id, tracks_expiry, is_active, archived_at)
VALUES
  ('00000000-0000-4000-8000-000000000501', 'SKU-4B-EXP', 'Susu 4B', '00000000-0000-4000-8000-000000000101', true, true, NULL),
  ('00000000-0000-4000-8000-000000000502', 'SKU-4B-ARC', 'Arsip 4B', '00000000-0000-4000-8000-000000000101', false, false, now());

-- -----------------------------------------------------------------------------
-- 5. Structured DETAIL codes on M2 rpc_create_and_post_inventory_transaction
-- -----------------------------------------------------------------------------
SELECT is(
  private.extract_stockwise_error_code(NULL),
  NULL::text,
  'extract_stockwise_error_code handles NULL safely'
);

-- Verify engine emits machine-readable stockwise_code in PG_EXCEPTION_DETAIL
DO $$
DECLARE
  v_detail TEXT;
  v_code   TEXT;
BEGIN
  BEGIN
    PERFORM set_config('role', 'authenticated', true);
    PERFORM set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated"}', true);
    PERFORM public.rpc_create_and_post_inventory_transaction(
      'opening_stock',
      '90000000-0000-4000-8000-000000000001'::uuid,
      jsonb_build_array(
        jsonb_build_object(
          'product_id', '00000000-0000-4000-8000-000000000502',
          'entered_quantity', 5,
          'unit_cost', 1000
        )
      )
    );
    RAISE EXCEPTION 'Expected PRODUCT_ARCHIVED exception was not raised';
  EXCEPTION WHEN OTHERS THEN
    RESET ROLE;
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    v_code := private.extract_stockwise_error_code(v_detail);
    IF v_code <> 'PRODUCT_ARCHIVED' THEN
      RAISE EXCEPTION 'Expected stockwise_code=PRODUCT_ARCHIVED, got detail=%', v_detail;
    END IF;
  END;

  BEGIN
    PERFORM set_config('role', 'authenticated', true);
    PERFORM set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated"}', true);
    PERFORM public.rpc_create_and_post_inventory_transaction(
      'opening_stock',
      '90000000-0000-4000-8000-000000000002'::uuid,
      jsonb_build_array(
        jsonb_build_object(
          'product_id', '00000000-0000-4000-8000-000000000501',
          'entered_quantity', 5,
          'unit_cost', 1000,
          'batch_number', 'B1',
          'expiry_date', '2027-01-01'
        )
      )
    );
    RAISE EXCEPTION 'Expected EXPIRY_TRACKING_DISABLED exception was not raised';
  EXCEPTION WHEN OTHERS THEN
    RESET ROLE;
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    v_code := private.extract_stockwise_error_code(v_detail);
    IF v_code <> 'EXPIRY_TRACKING_DISABLED' THEN
      RAISE EXCEPTION 'Expected stockwise_code=EXPIRY_TRACKING_DISABLED, got detail=%', v_detail;
    END IF;
  END;
  RESET ROLE;
END;
$$;

SELECT pass('M2 rpc_create_and_post_inventory_transaction emits machine-readable stockwise_code DETAIL');

-- -----------------------------------------------------------------------------
-- 6. Authorization, feature gate, maintenance gate & M4 categories rejection
-- -----------------------------------------------------------------------------
SET LOCAL ROLE anon;
SELECT throws_ok(
  $$SELECT public.rpc_create_import_job('products', 'csv', 'a.csv', 100, 'reject', gen_random_uuid())$$,
  '42501',
  NULL,
  'anon cannot execute rpc_create_import_job'
);
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"88888888-8888-4888-8888-888888888888","role":"authenticated"}', true);
SELECT throws_ok(
  $$SELECT public.rpc_create_import_job('products', 'csv', 'a.csv', 100, 'reject', gen_random_uuid())$$,
  '42501',
  NULL,
  'non-Owner authenticated user is rejected by rpc_create_import_job'
);

-- Switch to Owner: import_export is disabled by default in seed.sql
SELECT set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated"}', true);
SELECT throws_ok(
  $$SELECT public.rpc_create_import_job('products', 'csv', 'a.csv', 100, 'reject', gen_random_uuid())$$,
  '23514',
  NULL,
  'rpc_create_import_job rejects when import_export feature flag is disabled'
);

-- Enable import_export and expiry_tracking via authoritative RPC
SELECT lives_ok(
  $$SELECT public.rpc_set_feature_enabled('import_export', true)$$,
  'Owner enables import_export via rpc_set_feature_enabled'
);
SELECT lives_ok(
  $$SELECT public.rpc_set_feature_enabled('expiry_tracking', true)$$,
  'Owner enables expiry_tracking via rpc_set_feature_enabled'
);

-- Categories import is rejected at both RPC and CHECK constraint level
SELECT throws_ok(
  $$SELECT public.rpc_create_import_job('categories', 'csv', 'cats.csv', 100, 'reject', gen_random_uuid())$$,
  '22023',
  NULL,
  'rpc_create_import_job rejects deferred categories import_type'
);

RESET ROLE;
SELECT throws_ok(
  $$INSERT INTO public.import_jobs (
      import_type, file_format, original_filename, storage_path, idempotency_key, created_by
    ) VALUES (
      'categories', 'csv', 'cats.csv',
      'imports/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.csv',
      gen_random_uuid(), '77777777-7777-4777-8777-777777777777'
    )$$,
  '23514',
  NULL,
  'chk_import_jobs_m4_import_type rejects categories at database CHECK level'
);

-- -----------------------------------------------------------------------------
-- 7. Create job idempotency, storage RLS predicate, source verification & staging
-- -----------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated"}', true);

CREATE TEMP TABLE _t_state (
  job1_id      UUID,
  job1_path    TEXT,
  job2_id      UUID,
  job3_id      UUID,
  lease_token  UUID,
  tx_id        UUID
) ON COMMIT DROP;

WITH created AS (
  SELECT public.rpc_create_import_job(
    'opening_stock', 'csv', 'opening.csv', 1024, 'reject',
    'a1111111-1111-4111-8111-111111111111'::uuid
  ) AS res
)
INSERT INTO _t_state (job1_id, job1_path)
SELECT (res->>'job_id')::uuid, res->>'storage_path' FROM created;

SELECT ok(
  (SELECT job1_path ~ '^imports/[0-9a-f-]{36}/[0-9a-f-]{36}\.csv$' FROM _t_state),
  'rpc_create_import_job generates immutable random path under imports/<job_id>/<uuid>.csv'
);

SELECT is(
  (
    SELECT (
      public.rpc_create_import_job(
        'opening_stock', 'csv', 'opening.csv', 1024, 'reject',
        'a1111111-1111-4111-8111-111111111111'::uuid
      )->>'idempotent_replay'
    )::boolean
  ),
  true,
  'rpc_create_import_job replays idempotently for identical key and payload'
);

SELECT throws_ok(
  $$SELECT public.rpc_create_import_job(
      'opening_stock', 'csv', 'different.csv', 1024, 'reject',
      'a1111111-1111-4111-8111-111111111111'::uuid
    )$$,
  '23505',
  NULL,
  'rpc_create_import_job rejects same idempotency_key with different payload'
);

-- Storage RLS predicate allows active reserved path and denies arbitrary unreserved path
SELECT is(
  (SELECT private.can_write_import_storage(job1_path) FROM _t_state),
  true,
  'can_write_import_storage permits reserved uploaded unverified job path'
);

SELECT is(
  private.can_write_import_storage('imports/00000000-0000-4000-8000-000000000000/fake.csv'),
  false,
  'can_write_import_storage denies arbitrary path without reserved job'
);

-- Cannot stage before source verification
SELECT throws_ok(
  $$SELECT public.rpc_stage_import_rows(
      (SELECT job1_id FROM _t_state),
      '[{"row_number":1,"raw_payload":{"sku":"A1"}}]'::jsonb
    )$$,
  '23514',
  NULL,
  'rpc_stage_import_rows rejects staging before source verification'
);

-- Source verification succeeds and locks out further uploads/overwrites via RLS
SELECT is(
  (
    SELECT (
      public.rpc_mark_import_source_verified(
        (SELECT job1_id FROM _t_state),
        1024,
        repeat('a', 64)
      )->>'idempotent_replay'
    )::boolean
  ),
  false,
  'rpc_mark_import_source_verified verifies source file and records SHA-256'
);

SELECT is(
  (SELECT private.can_write_import_storage(job1_path) FROM _t_state),
  false,
  'can_write_import_storage denies further upload/overwrite after source_verified_at is set'
);

SELECT is(
  (
    SELECT (
      public.rpc_mark_import_source_verified(
        (SELECT job1_id FROM _t_state),
        1024,
        repeat('a', 64)
      )->>'idempotent_replay'
    )::boolean
  ),
  true,
  'rpc_mark_import_source_verified replays idempotently with same size and SHA-256'
);

SELECT throws_ok(
  $$SELECT public.rpc_mark_import_source_verified(
      (SELECT job1_id FROM _t_state),
      1024,
      repeat('b', 64)
    )$$,
  '23505',
  NULL,
  'rpc_mark_import_source_verified rejects mismatched SHA-256 after verification'
);

-- Staging rows: insert, idempotent replay, conflict rejection, chunk > 500 rejection
SELECT is(
  (
    SELECT (
      public.rpc_stage_import_rows(
        (SELECT job1_id FROM _t_state),
        '[
          {"row_number":1,"raw_payload":{"sku":"SKU-001","name":"Kopi"}},
          {"row_number":2,"raw_payload":{"sku":"SKU-002","name":"Teh"}}
        ]'::jsonb
      )->>'inserted_rows'
    )::integer
  ),
  2,
  'rpc_stage_import_rows inserts valid staging chunk'
);

SELECT is(
  (
    SELECT (
      public.rpc_stage_import_rows(
        (SELECT job1_id FROM _t_state),
        '[{"row_number":1,"raw_payload":{"sku":"SKU-001","name":"Kopi"}}]'::jsonb
      )->>'replayed_rows'
    )::integer
  ),
  1,
  'rpc_stage_import_rows replays identical row_number + raw_payload idempotently'
);

SELECT throws_ok(
  $$SELECT public.rpc_stage_import_rows(
      (SELECT job1_id FROM _t_state),
      '[{"row_number":1,"raw_payload":{"sku":"SKU-CHANGED","name":"Kopi"}}]'::jsonb
    )$$,
  '23505',
  NULL,
  'rpc_stage_import_rows rejects same row_number with conflicting raw_payload'
);

SELECT throws_ok(
  $$SELECT public.rpc_stage_import_rows(
      (SELECT job1_id FROM _t_state),
      (
        SELECT jsonb_agg(jsonb_build_object('row_number', g, 'raw_payload', jsonb_build_object('sku', 'S' || g)))
        FROM generate_series(1, 501) AS g
      )
    )$$,
  '22023',
  NULL,
  'rpc_stage_import_rows rejects chunk larger than 500 rows'
);

SELECT throws_ok(
  $$SELECT public.rpc_stage_import_rows(
      (SELECT job1_id FROM _t_state),
      jsonb_build_array(
        jsonb_build_object(
          'row_number', 3,
          'raw_payload', jsonb_build_object('blob', repeat('x', 1050000))
        )
      )
    )$$,
  '22023',
  NULL,
  'rpc_stage_import_rows rejects serialized JSON chunk exceeding 1 MB (1048576 bytes)'
);

SELECT is(
  (SELECT total_rows FROM public.import_jobs WHERE id = (SELECT job1_id FROM _t_state)),
  2,
  'Rejected oversized staging chunk inserts zero rows'
);

-- -----------------------------------------------------------------------------
-- 8. Fail-closed validation dispatcher in Phase 4B
-- -----------------------------------------------------------------------------
SELECT throws_ok(
  $$SELECT public.rpc_finalize_import_validation((SELECT job1_id FROM _t_state))$$,
  '0A000',
  NULL,
  'rpc_finalize_import_validation fails closed with IMPORT_WORKER_NOT_READY in Phase 4B'
);

SELECT is(
  (SELECT status FROM public.import_jobs WHERE id = (SELECT job1_id FROM _t_state)),
  'staging',
  'Failed-closed validation leaves job in staging (never marks unvalidated data validated)'
);

-- -----------------------------------------------------------------------------
-- 9. Structured error CHECK, payload immutability, lease lifecycle & commit fail-closed
-- -----------------------------------------------------------------------------
RESET ROLE;

-- Structured error CHECK rejects unstructured string array
SELECT throws_ok(
  $$UPDATE private.import_job_rows
    SET error_messages = '["plain text error"]'::jsonb
    WHERE import_job_id = (SELECT job1_id FROM _t_state) AND row_number = 1$$,
  '23514',
  NULL,
  'chk_import_job_rows_structured_errors rejects free-text string arrays'
);

-- Transition job1 to validated directly as postgres to test post-validation immutability & lease RPCs
UPDATE private.import_job_rows
SET
  validation_status  = 'valid',
  normalized_payload = raw_payload,
  group_key          = row_number::text
WHERE import_job_id = (SELECT job1_id FROM _t_state);

UPDATE public.import_jobs
SET
  status       = 'validated',
  valid_rows   = 2,
  invalid_rows = 0,
  validated_at = now()
WHERE id = (SELECT job1_id FROM _t_state);

-- Immutability tests after validated_at IS NOT NULL
SELECT throws_ok(
  $$UPDATE private.import_job_rows
    SET raw_payload = '{"sku":"TAMPERED"}'::jsonb
    WHERE import_job_id = (SELECT job1_id FROM _t_state) AND row_number = 1$$,
  '42501',
  NULL,
  'Post-validation immutability trigger blocks mutating raw_payload'
);

SELECT throws_ok(
  $$UPDATE private.import_job_rows
    SET normalized_payload = '{"sku":"TAMPERED"}'::jsonb
    WHERE import_job_id = (SELECT job1_id FROM _t_state) AND row_number = 1$$,
  '42501',
  NULL,
  'Post-validation immutability trigger blocks mutating normalized_payload'
);

SELECT throws_ok(
  $$INSERT INTO private.import_job_rows (import_job_id, row_number, raw_payload)
    VALUES ((SELECT job1_id FROM _t_state), 3, '{"sku":"LATE"}'::jsonb)$$,
  '42501',
  NULL,
  'Post-validation immutability trigger blocks inserting rows after validation'
);

SELECT throws_ok(
  $$DELETE FROM private.import_job_rows
    WHERE import_job_id = (SELECT job1_id FROM _t_state) AND row_number = 1$$,
  '42501',
  NULL,
  'Post-validation immutability trigger blocks deleting validated staging rows'
);

-- Switch back to Owner: start processing lease, test active-lease rejection, heartbeat & fail-closed commit
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated"}', true);

UPDATE _t_state
SET lease_token = (
  public.rpc_start_import_processing((SELECT job1_id FROM _t_state), 120)->>'lease_token'
)::uuid;

SELECT is(
  (SELECT status FROM public.import_jobs WHERE id = (SELECT job1_id FROM _t_state)),
  'processing',
  'rpc_start_import_processing transitions validated job to processing with lease'
);

SELECT throws_ok(
  $$SELECT public.rpc_start_import_processing((SELECT job1_id FROM _t_state), 120)$$,
  '55P03',
  NULL,
  'Second concurrent rpc_start_import_processing is blocked while lease is active'
);

SELECT lives_ok(
  $$SELECT public.rpc_heartbeat_import_lease(
      (SELECT job1_id FROM _t_state),
      (SELECT lease_token FROM _t_state),
      120
    )$$,
  'rpc_heartbeat_import_lease extends active lease with matching token'
);

SELECT throws_ok(
  $$SELECT public.rpc_heartbeat_import_lease(
      (SELECT job1_id FROM _t_state),
      gen_random_uuid(),
      120
    )$$,
  '23514',
  NULL,
  'rpc_heartbeat_import_lease rejects mismatched lease token'
);

SELECT throws_ok(
  $$SELECT public.rpc_commit_import_chunk(
      (SELECT job1_id FROM _t_state),
      (SELECT lease_token FROM _t_state),
      25,
      100
    )$$,
  '0A000',
  NULL,
  'rpc_commit_import_chunk fails closed with IMPORT_WORKER_NOT_READY in Phase 4B'
);

-- Expire lease -> verify stale lease takeover issues new token & invalidates old token
RESET ROLE;
UPDATE public.import_jobs
SET processing_lease_expires_at = now() - interval '5 minutes'
WHERE id = (SELECT job1_id FROM _t_state);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated"}', true);

WITH resumed AS (
  SELECT public.rpc_start_import_processing((SELECT job1_id FROM _t_state), 120) AS res
)
SELECT is(
  (SELECT (res->>'resumed')::boolean FROM resumed),
  true,
  'Expired processing lease can be safely taken over via rpc_start_import_processing'
);

SELECT throws_ok(
  $$SELECT public.rpc_heartbeat_import_lease(
      (SELECT job1_id FROM _t_state),
      (SELECT lease_token FROM _t_state),
      120
    )$$,
  '23514',
  NULL,
  'Old zombie lease token is rejected after stale lease takeover'
);

-- -----------------------------------------------------------------------------
-- 10. Traceability (created_transaction_id ON DELETE RESTRICT) & Partial Completion Preservation
-- -----------------------------------------------------------------------------
-- Compute deterministic RFC 4122 UUIDv5 key as postgres, then post multi-batch Opening Stock as Owner
RESET ROLE;
ALTER TABLE _t_state ADD COLUMN IF NOT EXISTS group_idem_key UUID;
UPDATE _t_state
SET group_idem_key = private.opening_stock_group_idempotency_key(
  job1_id,
  '00000000-0000-4000-8000-000000000501'::uuid
);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated"}', true);

UPDATE _t_state
SET tx_id = (
  public.rpc_create_and_post_inventory_transaction(
    'opening_stock',
    (SELECT group_idem_key FROM _t_state),
    jsonb_build_array(
      jsonb_build_object(
        'product_id', '00000000-0000-4000-8000-000000000501',
        'entered_quantity', 10,
        'unit_cost', 5000,
        'batch_number', 'B4B-1',
        'expiry_date', '2027-06-01'
      ),
      jsonb_build_object(
        'product_id', '00000000-0000-4000-8000-000000000501',
        'entered_quantity', 5,
        'unit_cost', 5200,
        'batch_number', 'B4B-2',
        'expiry_date', '2027-09-01'
      )
    )
  )->>'transaction_id'
)::uuid;

-- Create job2 (opening_stock) with 2 committed batch rows sharing 1 created_transaction_id + 2 remaining rows
UPDATE _t_state
SET job2_id = (
  public.rpc_create_import_job(
    'opening_stock', 'xlsx', 'opening.xlsx', 2048, 'reject',
    'a2222222-2222-4222-8222-222222222222'::uuid
  )->>'job_id'
)::uuid;

SELECT lives_ok(
  $$SELECT public.rpc_mark_import_source_verified((SELECT job2_id FROM _t_state), 2048, repeat('c', 64))$$,
  'Verify job2 source file'
);

SELECT lives_ok(
  $$SELECT public.rpc_stage_import_rows(
      (SELECT job2_id FROM _t_state),
      '[
        {"row_number":1,"raw_payload":{"sku":"SKU-4B-EXP","batch_number":"B4B-1"}},
        {"row_number":2,"raw_payload":{"sku":"SKU-4B-EXP","batch_number":"B4B-2"}},
        {"row_number":3,"raw_payload":{"sku":"SKU-OTHER","batch_number":"B4B-3"}},
        {"row_number":4,"raw_payload":{"sku":"SKU-BAD","batch_number":"B4B-4"}}
      ]'::jsonb
    )$$,
  'Stage 4 rows into job2'
);

RESET ROLE;
-- Mark rows 1 & 2 processed with shared created_transaction_id, row 3 valid (unprocessed), row 4 invalid
UPDATE private.import_job_rows
SET
  group_key              = 'sku-4b-exp',
  target_product_id      = '00000000-0000-4000-8000-000000000501',
  normalized_payload     = raw_payload,
  validation_status      = 'processed',
  created_transaction_id = (SELECT tx_id FROM _t_state),
  processed_at           = now()
WHERE import_job_id = (SELECT job2_id FROM _t_state)
  AND row_number IN (1, 2);

UPDATE private.import_job_rows
SET
  group_key          = 'sku-other',
  normalized_payload = raw_payload,
  validation_status  = 'valid'
WHERE import_job_id = (SELECT job2_id FROM _t_state)
  AND row_number = 3;

UPDATE private.import_job_rows
SET
  validation_status = 'invalid',
  error_messages    = jsonb_build_array(
    private.make_import_error('SKU_NOT_FOUND', 'importExport.rowErrors.skuNotFound', 'sku', '{"sku":"SKU-BAD"}'::jsonb, 'validation')
  )
WHERE import_job_id = (SELECT job2_id FROM _t_state)
  AND row_number = 4;

UPDATE public.import_jobs
SET
  status                      = 'processing',
  valid_rows                  = 3,
  invalid_rows                = 1,
  processed_rows              = 2,
  succeeded_rows              = 2,
  validated_at                = now() - interval '25 hours',
  started_at                  = now() - interval '25 hours',
  expires_at                  = now() - interval '1 hour',
  processing_lease_token      = gen_random_uuid(),
  processing_lease_expires_at = now() - interval '30 minutes'
WHERE id = (SELECT job2_id FROM _t_state);

-- Also create job3 (unprocessed, expired) to test destructive vs partial expiry
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated"}', true);

UPDATE _t_state
SET job3_id = (
  public.rpc_create_import_job(
    'products', 'csv', 'stale.csv', 512, 'reject',
    'a3333333-3333-4333-8333-333333333333'::uuid
  )->>'job_id'
)::uuid;

RESET ROLE;
UPDATE public.import_jobs
SET expires_at = now() - interval '1 hour'
WHERE id = (SELECT job3_id FROM _t_state);

-- Cancel job1 (unprocessed) -> cancelled, so we can test disabling import_export later?
-- Wait: job2 is still 'processing' so rpc_set_feature_enabled('import_export', false) MUST fail first!
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated"}', true);

SELECT is(
  (public.rpc_cancel_or_finalize_import_job((SELECT job1_id FROM _t_state), 'user abort')->>'status'),
  'cancelled',
  'rpc_cancel_or_finalize_import_job marks unprocessed job as cancelled'
);

-- Temporarily force import_export = false via postgres to prove cleanup works even when disabled
RESET ROLE;
UPDATE public.feature_flags SET enabled = false WHERE feature_key = 'import_export';

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated"}', true);

-- rpc_expire_stale_import_jobs runs cleanly while import_export = false
WITH exp AS (
  SELECT public.rpc_expire_stale_import_jobs(50) AS res
)
SELECT is(
  (SELECT (res->>'expired_count')::integer FROM exp) || ':' || (SELECT (res->>'finalized_partial_count')::integer FROM exp),
  '1:1',
  'rpc_expire_stale_import_jobs works while import_export is disabled (1 unprocessed expired, 1 partial finalized)'
);

SELECT is(
  (SELECT status FROM public.import_jobs WHERE id = (SELECT job3_id FROM _t_state)),
  'expired',
  'Unprocessed expired job becomes expired'
);

SELECT is(
  (SELECT status FROM public.import_jobs WHERE id = (SELECT job2_id FROM _t_state)),
  'completed_with_errors',
  'Partially committed expired job becomes completed_with_errors (NOT expired)'
);

SELECT is(
  (
    SELECT pg_catalog.count(*)::integer
    FROM (
      SELECT jsonb_array_elements(
        public.rpc_get_import_job_errors((SELECT job2_id FROM _t_state), 0, 10, ARRAY['processed']::text[])->'rows'
      ) AS r
    ) s
    WHERE (r->>'created_transaction_id')::uuid = (SELECT tx_id FROM _t_state)
  ),
  2,
  'Both committed batch rows retain their shared created_transaction_id after partial expiry'
);

-- Keyset pagination on rpc_get_import_job_errors while import_export = false
WITH page1 AS (
  SELECT public.rpc_get_import_job_errors((SELECT job2_id FROM _t_state), 0, 1, ARRAY['invalid', 'failed']::text[]) AS res
)
SELECT is(
  (SELECT (res->>'has_more')::boolean FROM page1)
  AND (SELECT (res->>'next_after_row_number')::integer FROM page1) = 3,
  true,
  'rpc_get_import_job_errors keyset page 1 returns row 3 with has_more=true while import_export is disabled'
);

WITH page2 AS (
  SELECT public.rpc_get_import_job_errors((SELECT job2_id FROM _t_state), 3, 1, ARRAY['invalid', 'failed']::text[]) AS res
)
SELECT is(
  (SELECT (res->>'has_more')::boolean FROM page2) = false
  AND (SELECT ((res->'rows'->0->>'row_number')::integer) FROM page2) = 4,
  true,
  'rpc_get_import_job_errors keyset page 2 returns row 4 with has_more=false'
);

-- Storage cleanup metadata RPC works while import_export = false
SELECT is(
  public.rpc_mark_import_storage_cleaned(ARRAY[(SELECT job2_id FROM _t_state), (SELECT job3_id FROM _t_state)]),
  2,
  'rpc_mark_import_storage_cleaned marks terminal jobs cleaned while import_export is disabled'
);

-- -----------------------------------------------------------------------------
-- 11. Maintenance Mode: writes/cleanup blocked (55P03), error history STILL readable
-- -----------------------------------------------------------------------------
RESET ROLE;
UPDATE private.system_operations
SET
  state            = 'active',
  operation_id     = gen_random_uuid(),
  operation_type   = 'backup',
  owner_id         = '77777777-7777-4777-8777-777777777777',
  fencing_token    = fencing_token + 1,
  started_at       = now(),
  heartbeat_at     = now(),
  lease_expires_at = now() + interval '5 minutes'
WHERE id = 1;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated"}', true);

SELECT throws_ok(
  $$SELECT public.rpc_expire_stale_import_jobs(10)$$,
  '55P03',
  NULL,
  'rpc_expire_stale_import_jobs respects maintenance gate (blocked with 55P03)'
);

SELECT throws_ok(
  $$SELECT public.rpc_mark_import_storage_cleaned(ARRAY[(SELECT job1_id FROM _t_state)])$$,
  '55P03',
  NULL,
  'rpc_mark_import_storage_cleaned respects maintenance gate (blocked with 55P03)'
);

SELECT is(
  (public.rpc_get_import_job_errors((SELECT job2_id FROM _t_state), 0, 10, ARRAY['invalid', 'failed']::text[])->>'total_matching')::integer,
  2,
  'Owner can still read import error history via rpc_get_import_job_errors during active maintenance'
);

-- Also verify during recovery_required
RESET ROLE;
UPDATE private.system_operations
SET state = 'recovery_required', operation_type = 'restore'
WHERE id = 1;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated"}', true);

SELECT is(
  (public.rpc_get_import_job_errors((SELECT job2_id FROM _t_state), 0, 10, ARRAY['invalid', 'failed']::text[])->>'total_matching')::integer,
  2,
  'Owner can still read import error history during recovery_required maintenance'
);

-- Non-Owner still rejected during maintenance
SELECT set_config('request.jwt.claims', '{"sub":"88888888-8888-4888-8888-888888888888","role":"authenticated"}', true);
SELECT throws_ok(
  $$SELECT public.rpc_get_import_job_errors((SELECT job2_id FROM _t_state))$$,
  '42501',
  NULL,
  'non-Owner cannot read import error history even during maintenance'
);

-- Verify inventory reconciliation remains 100% consistent
SELECT set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated"}', true);
SELECT is(
  (public.rpc_reconcile_inventory_balance()->>'is_consistent')::boolean,
  true,
  'Inventory ledger remains 100% reconciled after multi-batch Opening Stock transaction'
);

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
