-- =============================================================================
-- Migration 000200: Identity & Configuration Tables (Tables 1-3)
-- Tables: public.profiles, public.business_settings, public.feature_flags
-- Helpers: private.is_owner(), private.require_owner()
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. public.profiles — Exactly one Owner profile per StockWise V1 installation
-- -----------------------------------------------------------------------------
CREATE TABLE public.profiles (
  user_id            UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE RESTRICT,
  full_name          TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(full_name)) BETWEEN 1 AND 150),
  role               TEXT NOT NULL DEFAULT 'owner' CHECK (role = 'owner'),
  preferred_language TEXT NOT NULL DEFAULT 'id' CHECK (preferred_language IN ('id', 'en')),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

COMMENT ON TABLE public.profiles IS
  'Single Owner/Admin profile for a StockWise V1 installation.';

-- Hard database invariant: at most ONE Owner profile row can ever exist.
CREATE UNIQUE INDEX uq_profiles_single_owner
  ON public.profiles ((true));

CREATE TRIGGER trg_profiles_touch_updated_at
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION private.touch_updated_at();

-- -----------------------------------------------------------------------------
-- Owner Authorization Helpers (Master Spec E1 & E2)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.is_owner()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles AS p
    WHERE p.user_id = (SELECT auth.uid())
      AND p.role = 'owner'
  );
$$;

COMMENT ON FUNCTION private.is_owner() IS
  'Returns TRUE iff the current authenticated auth.uid() matches the single Owner profile.';

CREATE OR REPLACE FUNCTION private.require_owner()
RETURNS UUID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid UUID;
BEGIN
  v_uid := (SELECT auth.uid());

  IF v_uid IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '42501',
        MESSAGE = 'Authentication required.';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.profiles AS p
    WHERE p.user_id = v_uid
      AND p.role = 'owner'
  ) THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '42501',
        MESSAGE = 'Owner authorization required.';
  END IF;

  RETURN v_uid;
END;
$$;

COMMENT ON FUNCTION private.require_owner() IS
  'Asserts the caller is the authenticated Owner and returns their user_id, or raises SQLSTATE 42501.';

-- -----------------------------------------------------------------------------
-- 2. public.business_settings — Singleton business profile & onboarding state
-- -----------------------------------------------------------------------------
CREATE TABLE public.business_settings (
  id                      SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  business_name           TEXT NOT NULL DEFAULT '' CHECK (pg_catalog.char_length(business_name) <= 150),
  business_type           TEXT CHECK (
    business_type IS NULL
    OR business_type IN ('grocery', 'minimarket', 'retail', 'restaurant_cafe', 'other')
  ),
  address                 TEXT CHECK (address IS NULL OR pg_catalog.char_length(address) <= 500),
  phone                   TEXT CHECK (phone IS NULL OR pg_catalog.char_length(phone) <= 40),
  email                   TEXT CHECK (email IS NULL OR pg_catalog.char_length(email) <= 254),
  logo_path               TEXT CHECK (logo_path IS NULL OR pg_catalog.char_length(logo_path) <= 512),
  currency_code           CHAR(3) NOT NULL DEFAULT 'IDR' CHECK (currency_code IN ('IDR', 'USD', 'SGD', 'MYR')),
  timezone                TEXT NOT NULL DEFAULT 'Asia/Jakarta' CHECK (pg_catalog.char_length(pg_catalog.btrim(timezone)) BETWEEN 1 AND 64),
  expiry_warning_days     SMALLINT[] NOT NULL DEFAULT ARRAY[30, 14, 7, 1]::SMALLINT[] CHECK (
    pg_catalog.cardinality(expiry_warning_days) BETWEEN 1 AND 10
  ),
  onboarding_step         SMALLINT NOT NULL DEFAULT 1 CHECK (onboarding_step BETWEEN 1 AND 5),
  onboarding_completed    BOOLEAN NOT NULL DEFAULT false,
  onboarding_completed_at TIMESTAMPTZ,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT chk_business_settings_onboarding_consistency CHECK (
    (NOT onboarding_completed AND onboarding_completed_at IS NULL)
    OR (
      onboarding_completed
      AND onboarding_completed_at IS NOT NULL
      AND pg_catalog.char_length(pg_catalog.btrim(business_name)) >= 1
    )
  )
);

COMMENT ON TABLE public.business_settings IS
  'Singleton (id = 1) business configuration and onboarding state. Never pre-filled with a placeholder business name.';

CREATE TRIGGER trg_business_settings_touch_updated_at
  BEFORE UPDATE ON public.business_settings
  FOR EACH ROW
  EXECUTE FUNCTION private.touch_updated_at();

-- -----------------------------------------------------------------------------
-- 3. public.feature_flags — Locked V1 toggleable modules only
-- -----------------------------------------------------------------------------
CREATE TABLE public.feature_flags (
  feature_key TEXT PRIMARY KEY CHECK (
    feature_key IN ('barcode_scanner', 'expiry_tracking', 'import_export', 'backup_restore')
  ),
  enabled     BOOLEAN NOT NULL DEFAULT false,
  config      JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(config) = 'object'),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_by  UUID REFERENCES public.profiles(user_id) ON DELETE RESTRICT
);

COMMENT ON TABLE public.feature_flags IS
  'V1 optional module toggles. Core Inventory and PWA are always on and excluded from this table.';

CREATE INDEX idx_feature_flags_updated_by
  ON public.feature_flags (updated_by)
  WHERE updated_by IS NOT NULL;

CREATE TRIGGER trg_feature_flags_touch_updated_at
  BEFORE UPDATE ON public.feature_flags
  FOR EACH ROW
  EXECUTE FUNCTION private.touch_updated_at();
