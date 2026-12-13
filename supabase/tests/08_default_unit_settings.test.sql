BEGIN;
SELECT plan(26);

-- -----------------------------------------------------------------------------
-- 1. Fresh seed state & column presence
-- -----------------------------------------------------------------------------
SELECT has_column(
  'public',
  'business_settings',
  'default_unit_id',
  'business_settings has default_unit_id column'
);

SELECT is(
  (SELECT default_unit_id FROM public.business_settings WHERE id = 1),
  NULL::uuid,
  'Fresh seeded business_settings starts with NULL default_unit_id before onboarding'
);

SELECT is(
  private.backfill_business_settings_default_unit(),
  'noop',
  'Backfill helper is a no-op on fresh installation where onboarding_completed = false'
);

-- -----------------------------------------------------------------------------
-- 2. Upgrade compatibility scenarios (simulated pre-001000 completed row)
-- -----------------------------------------------------------------------------
-- Temporarily restore pre-001000 constraint inside this rolled-back test transaction
-- so we can simulate legacy rows with onboarding_completed = true & default_unit_id IS NULL.
ALTER TABLE public.business_settings
  DROP CONSTRAINT chk_business_settings_onboarding_consistency;

-- 2a. Upgrade with no products yet & active canonical 'pcs' unit -> deterministic backfill to 'pcs'
UPDATE public.business_settings
SET
  business_name           = 'Toko Upgrade Canonical',
  default_unit_id         = NULL,
  onboarding_step         = 5,
  onboarding_completed    = true,
  onboarding_completed_at = now()
WHERE id = 1;

SELECT is(
  private.backfill_business_settings_default_unit(),
  'backfilled',
  'Upgrade with no products deterministically backfills active canonical pcs unit'
);

SELECT is(
  (SELECT default_unit_id FROM public.business_settings WHERE id = 1),
  '00000000-0000-4000-8000-000000000101'::uuid,
  'Canonical pcs unit (00000000-0000-4000-8000-000000000101) was selected deterministically'
);

-- 2b. Upgrade where active products all share one active base unit (kg) -> selects kg
INSERT INTO public.products (id, sku, name, base_unit_id, is_active)
VALUES ('00000000-0000-4000-8000-000000000901', 'UPG-KG-1', 'Beras Upgrade', '00000000-0000-4000-8000-000000000104', true);

UPDATE public.business_settings
SET default_unit_id = NULL, onboarding_completed = true, onboarding_completed_at = now()
WHERE id = 1;

SELECT is(
  private.backfill_business_settings_default_unit(),
  'backfilled',
  'Upgrade with single unambiguous active product unit deterministically backfills that unit'
);

SELECT is(
  (SELECT default_unit_id FROM public.business_settings WHERE id = 1),
  '00000000-0000-4000-8000-000000000104'::uuid,
  'Shared active product unit (kg) was selected without picking an arbitrary unit'
);

-- 2c. Upgrade with ambiguous multi-unit active products -> does NOT assign arbitrary unit; enters onboarding recovery
INSERT INTO public.products (id, sku, name, base_unit_id, is_active)
VALUES ('00000000-0000-4000-8000-000000000902', 'UPG-L-1', 'Minyak Upgrade', '00000000-0000-4000-8000-000000000106', true);

UPDATE public.business_settings
SET default_unit_id = NULL, onboarding_completed = true, onboarding_completed_at = now()
WHERE id = 1;

SELECT is(
  private.backfill_business_settings_default_unit(),
  'onboarding_recovery',
  'Upgrade with ambiguous multi-unit catalog transitions safely to onboarding recovery'
);

SELECT is(
  (SELECT onboarding_completed FROM public.business_settings WHERE id = 1),
  false,
  'Ambiguous upgrade sets onboarding_completed = false for explicit Owner selection'
);

SELECT is(
  (SELECT onboarding_step FROM public.business_settings WHERE id = 1),
  3::smallint,
  'Onboarding recovery directs Owner directly to Step 3 (Inventory Setup)'
);

SELECT is(
  (SELECT business_name FROM public.business_settings WHERE id = 1),
  'Toko Upgrade Canonical',
  'Onboarding recovery preserves existing business_name and catalog data intact'
);

-- 2d. Upgrade with zero active units -> safely transitions to onboarding recovery without failing constraint
DELETE FROM public.products
WHERE id IN ('00000000-0000-4000-8000-000000000901', '00000000-0000-4000-8000-000000000902');

UPDATE public.units SET is_active = false;
UPDATE public.business_settings
SET default_unit_id = NULL, onboarding_completed = true, onboarding_completed_at = now()
WHERE id = 1;

SELECT is(
  private.backfill_business_settings_default_unit(),
  'onboarding_recovery',
  'Upgrade with zero eligible active units safely enters onboarding recovery instead of failing'
);

-- 2e. Upgrade when pcs is inactive, no active products exist, and exactly ONE other unit (box) is active
UPDATE public.units
SET is_active = (id = '00000000-0000-4000-8000-000000000102');

UPDATE public.business_settings
SET default_unit_id = NULL, onboarding_completed = true, onboarding_completed_at = now()
WHERE id = 1;

SELECT is(
  private.backfill_business_settings_default_unit(),
  'backfilled',
  'Upgrade with inactive pcs and sole active unit deterministically backfills that sole active unit'
);

SELECT is(
  (SELECT default_unit_id FROM public.business_settings WHERE id = 1),
  '00000000-0000-4000-8000-000000000102'::uuid,
  'Sole active unit (box) was selected deterministically when pcs is inactive'
);

-- Restore constraint and active units to continue fresh-constraint tests
ALTER TABLE public.business_settings
  ADD CONSTRAINT chk_business_settings_onboarding_consistency CHECK (
    (NOT onboarding_completed AND onboarding_completed_at IS NULL)
    OR (
      onboarding_completed
      AND onboarding_completed_at IS NOT NULL
      AND pg_catalog.char_length(pg_catalog.btrim(business_name)) >= 1
      AND default_unit_id IS NOT NULL
    )
  );

UPDATE public.units SET is_active = true;
UPDATE public.business_settings
SET business_name = '', default_unit_id = NULL, onboarding_step = 1, onboarding_completed = false, onboarding_completed_at = NULL
WHERE id = 1;

-- -----------------------------------------------------------------------------
-- 3. Onboarding completion requires valid active default_unit_id
-- -----------------------------------------------------------------------------
SELECT throws_ok(
  $$UPDATE public.business_settings
    SET business_name = 'Toko Sumber Rejeki',
        onboarding_completed = true,
        onboarding_completed_at = now()
    WHERE id = 1$$,
  '23514',
  NULL,
  'Completing onboarding without default_unit_id is rejected'
);

-- Create an inactive unit and confirm it cannot be assigned as default_unit_id
INSERT INTO public.units (id, name, code, symbol, dimension, allows_decimal, is_active)
VALUES ('00000000-0000-4000-8000-000000000199', 'Legacy Unit', 'legacy', 'lgc', 'count', false, false);

SELECT throws_ok(
  $$UPDATE public.business_settings
    SET default_unit_id = '00000000-0000-4000-8000-000000000199'
    WHERE id = 1$$,
  '23514',
  NULL,
  'Assigning an inactive unit as default_unit_id is rejected'
);

SELECT lives_ok(
  $$UPDATE public.business_settings
    SET business_name = 'Toko Sumber Rejeki',
        default_unit_id = '00000000-0000-4000-8000-000000000101',
        onboarding_step = 5,
        onboarding_completed = true,
        onboarding_completed_at = now()
    WHERE id = 1$$,
  'Completing onboarding with business_name and active default_unit_id succeeds'
);

-- -----------------------------------------------------------------------------
-- 4. Default unit cannot be deactivated or deleted while selected
-- -----------------------------------------------------------------------------
SELECT throws_ok(
  $$UPDATE public.units
    SET is_active = false
    WHERE id = '00000000-0000-4000-8000-000000000101'$$,
  '23514',
  NULL,
  'Deactivating the currently selected default unit is blocked'
);

SELECT throws_ok(
  $$DELETE FROM public.units
    WHERE id = '00000000-0000-4000-8000-000000000101'$$,
  '23514',
  NULL,
  'Deleting the currently selected default unit is blocked'
);

-- Switching default_unit_id to another active unit unlocks deactivation of the previous unit
SELECT lives_ok(
  $$UPDATE public.business_settings
    SET default_unit_id = '00000000-0000-4000-8000-000000000102'
    WHERE id = 1$$,
  'Switching default_unit_id to another active unit succeeds'
);

SELECT lives_ok(
  $$UPDATE public.units
    SET is_active = false
    WHERE id = '00000000-0000-4000-8000-000000000101'$$,
  'Deactivating the previous default unit succeeds after switching default_unit_id'
);

-- Cannot clear default_unit_id back to NULL while onboarding_completed = true
SELECT throws_ok(
  $$UPDATE public.business_settings
    SET default_unit_id = NULL
    WHERE id = 1$$,
  '23514',
  NULL,
  'Clearing default_unit_id to NULL while onboarding_completed = true is rejected'
);

-- -----------------------------------------------------------------------------
-- 5. Security & grants verification (Owner can update default_unit_id; anon cannot)
-- -----------------------------------------------------------------------------
INSERT INTO auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES ('33333333-3333-4333-8333-333333333333', 'owner-default-unit@stockwise.test', 'authenticated', 'authenticated', '{}'::jsonb, '{}'::jsonb, now(), now());

INSERT INTO public.profiles (user_id, full_name, role, preferred_language)
VALUES ('33333333-3333-4333-8333-333333333333', 'Owner Unit Test', 'owner', 'id');

SELECT is(
  has_column_privilege('authenticated', 'public.business_settings', 'default_unit_id', 'UPDATE'),
  true,
  'authenticated role has column-level UPDATE grant on business_settings.default_unit_id'
);

SELECT is(
  has_column_privilege('anon', 'public.business_settings', 'default_unit_id', 'UPDATE'),
  false,
  'anon role has NO UPDATE privilege on business_settings.default_unit_id'
);

SELECT is(
  has_function_privilege('authenticated', 'private.backfill_business_settings_default_unit()', 'EXECUTE'),
  false,
  'authenticated cannot execute private.backfill_business_settings_default_unit()'
);

-- Verify authenticated Owner can update default_unit_id via RLS
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"33333333-3333-4333-8333-333333333333","role":"authenticated"}', true);

SELECT lives_ok(
  $$UPDATE public.business_settings
    SET default_unit_id = '00000000-0000-4000-8000-000000000103'
    WHERE id = 1$$,
  'Authenticated Owner can update business_settings.default_unit_id under RLS'
);

RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
