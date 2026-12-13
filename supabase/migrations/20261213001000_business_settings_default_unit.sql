-- =============================================================================
-- Migration 001000: Business Settings Default Unit (M3 Forward-Only Schema Patch)
-- - Adds nullable default_unit_id to public.business_settings (FK public.units ON DELETE RESTRICT).
-- - Deterministically backfills upgraded installations where onboarding_completed = true
--   and default_unit_id IS NULL without assigning an arbitrary unit; if no unambiguous
--   eligible active unit exists, safely transitions the row to onboarding recovery (step 3)
--   while preserving all business data.
-- - Requires a valid active default_unit_id before onboarding_completed can be set to true.
-- - Prevents deactivating or deleting the currently selected default unit until another
--   active default unit is selected first.
-- - Grants column-level UPDATE (default_unit_id) to authenticated Owner.
-- =============================================================================

-- 1. Add nullable default_unit_id column & supporting index
ALTER TABLE public.business_settings
  ADD COLUMN default_unit_id UUID REFERENCES public.units(id) ON DELETE RESTRICT;

COMMENT ON COLUMN public.business_settings.default_unit_id IS
  'Default active unit preselected when creating new products; mandatory before onboarding_completed = true.';

CREATE INDEX idx_business_settings_default_unit_id
  ON public.business_settings (default_unit_id)
  WHERE default_unit_id IS NOT NULL;

-- 2. Deterministic upgrade-safe backfill for existing completed installations
--    Never picks an arbitrary unit. Resolution order:
--      (a) All active products share exactly ONE active base_unit_id -> use that unit.
--      (b) No active products exist AND canonical baseline unit code 'pcs' is active -> use 'pcs'.
--      (c) Exactly ONE active unit exists in public.units -> use that sole active unit.
--      (d) Otherwise (no eligible active unit or ambiguous multi-unit catalog) -> preserve all
--          existing business/catalog data and revert to onboarding recovery at Step 3 so the
--          Owner explicitly chooses/activates a default unit on next login.
CREATE OR REPLACE FUNCTION private.backfill_business_settings_default_unit()
RETURNS TEXT
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_onboarding_completed BOOLEAN;
  v_default_unit_id      UUID;
  v_active_product_count INTEGER;
  v_distinct_prod_units  INTEGER;
  v_single_prod_unit_id  UUID;
  v_single_prod_active   BOOLEAN;
  v_pcs_unit_id          UUID;
  v_active_unit_count    INTEGER;
  v_sole_active_unit_id  UUID;
  v_resolved_unit_id     UUID := NULL;
BEGIN
  SELECT bs.onboarding_completed, bs.default_unit_id
    INTO v_onboarding_completed, v_default_unit_id
  FROM public.business_settings AS bs
  WHERE bs.id = 1
  FOR UPDATE;

  IF NOT FOUND OR NOT v_onboarding_completed OR v_default_unit_id IS NOT NULL THEN
    RETURN 'noop';
  END IF;

  -- (a) Check if active products unambiguously reference a single active base unit
  SELECT
    COUNT(*)::int,
    COUNT(DISTINCT p.base_unit_id)::int
    INTO v_active_product_count, v_distinct_prod_units
  FROM public.products AS p
  WHERE p.is_active = true;

  IF v_active_product_count > 0 AND v_distinct_prod_units = 1 THEN
    SELECT p.base_unit_id, u.is_active
      INTO v_single_prod_unit_id, v_single_prod_active
    FROM public.products AS p
    JOIN public.units AS u ON u.id = p.base_unit_id
    WHERE p.is_active = true
    LIMIT 1;

    IF v_single_prod_active IS TRUE THEN
      v_resolved_unit_id := v_single_prod_unit_id;
    END IF;
  END IF;

  -- (b) If no active products exist yet, use canonical baseline unit 'pcs' when active
  IF v_resolved_unit_id IS NULL AND v_active_product_count = 0 THEN
    SELECT u.id
      INTO v_pcs_unit_id
    FROM public.units AS u
    WHERE pg_catalog.lower(pg_catalog.btrim(u.code)) = 'pcs'
      AND u.is_active = true
    LIMIT 1;

    IF v_pcs_unit_id IS NOT NULL THEN
      v_resolved_unit_id := v_pcs_unit_id;
    END IF;
  END IF;

  -- (c) If still unresolved and there is literally only one active unit in the system, use it
  IF v_resolved_unit_id IS NULL THEN
    SELECT COUNT(*)::int
      INTO v_active_unit_count
    FROM public.units AS u
    WHERE u.is_active = true;

    IF v_active_unit_count = 1 THEN
      SELECT u.id
        INTO v_sole_active_unit_id
      FROM public.units AS u
      WHERE u.is_active = true
      LIMIT 1;

      v_resolved_unit_id := v_sole_active_unit_id;
    END IF;
  END IF;

  IF v_resolved_unit_id IS NOT NULL THEN
    UPDATE public.business_settings
    SET default_unit_id = v_resolved_unit_id
    WHERE id = 1;
    RETURN 'backfilled';
  END IF;

  -- (d) No deterministic eligible active unit found -> safe onboarding recovery at Step 3
  UPDATE public.business_settings
  SET
    onboarding_completed    = false,
    onboarding_completed_at = NULL,
    onboarding_step         = 3
  WHERE id = 1;

  RETURN 'onboarding_recovery';
END;
$$;

REVOKE ALL ON FUNCTION private.backfill_business_settings_default_unit() FROM PUBLIC, anon, authenticated;

SELECT private.backfill_business_settings_default_unit();

-- 3. Require default_unit_id IS NOT NULL when onboarding_completed = true
ALTER TABLE public.business_settings
  DROP CONSTRAINT chk_business_settings_onboarding_consistency;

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

-- 4. Trigger: default_unit_id must reference an active unit
CREATE OR REPLACE FUNCTION private.validate_business_settings_default_unit()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_is_active BOOLEAN;
BEGIN
  IF NEW.default_unit_id IS NOT NULL THEN
    SELECT u.is_active
      INTO v_is_active
    FROM public.units AS u
    WHERE u.id = NEW.default_unit_id;

    IF v_is_active IS DISTINCT FROM true THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = 'Default unit must reference an active unit.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.validate_business_settings_default_unit() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_business_settings_validate_default_unit
  BEFORE INSERT OR UPDATE OF default_unit_id, onboarding_completed
  ON public.business_settings
  FOR EACH ROW
  EXECUTE FUNCTION private.validate_business_settings_default_unit();

-- 5. Trigger: prevent deactivating or deleting the currently selected default unit
CREATE OR REPLACE FUNCTION private.protect_default_business_unit()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.is_active = true AND NEW.is_active = false) THEN
    IF EXISTS (
      SELECT 1
      FROM public.business_settings AS bs
      WHERE bs.id = 1
        AND bs.default_unit_id = OLD.id
    ) THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = 'Cannot deactivate or delete the unit currently selected as the default business unit. Select another active default unit first.';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.protect_default_business_unit() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_units_protect_default_business_unit
  BEFORE UPDATE OF is_active OR DELETE
  ON public.units
  FOR EACH ROW
  EXECUTE FUNCTION private.protect_default_business_unit();

-- 6. Least-privilege column grant for authenticated Owner (preserving M1 column-restricted UPDATE)
GRANT UPDATE (default_unit_id) ON public.business_settings TO authenticated;
