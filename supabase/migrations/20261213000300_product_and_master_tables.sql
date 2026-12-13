-- =============================================================================
-- Migration 000300: Product & Master Data Tables (Tables 4-10)
-- Tables: categories, units, products, product_barcodes,
--         product_unit_conversions, suppliers, locations
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 4. public.categories — Flat or simple hierarchy with cycle protection
-- -----------------------------------------------------------------------------
CREATE TABLE public.categories (
  id          UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  name        TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 120),
  description TEXT CHECK (description IS NULL OR pg_catalog.char_length(description) <= 500),
  parent_id   UUID REFERENCES public.categories(id) ON DELETE RESTRICT,
  is_active   BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT chk_categories_no_self_parent CHECK (parent_id IS NULL OR parent_id <> id)
);

CREATE UNIQUE INDEX uq_categories_name_ci
  ON public.categories (pg_catalog.lower(pg_catalog.btrim(name)));

CREATE INDEX idx_categories_parent_id
  ON public.categories (parent_id)
  WHERE parent_id IS NOT NULL;

CREATE INDEX idx_categories_is_active
  ON public.categories (is_active);

CREATE OR REPLACE FUNCTION private.prevent_category_cycle()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_cursor UUID;
  v_depth  INTEGER := 0;
BEGIN
  IF NEW.parent_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.parent_id = NEW.id THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'Category cannot be its own parent.';
  END IF;

  v_cursor := NEW.parent_id;
  WHILE v_cursor IS NOT NULL LOOP
    v_depth := v_depth + 1;
    IF v_cursor = NEW.id THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = 'Category hierarchy cycle detected.';
    END IF;
    IF v_depth > 100 THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = 'Category hierarchy exceeds maximum safe depth.';
    END IF;

    SELECT c.parent_id
    INTO v_cursor
    FROM public.categories AS c
    WHERE c.id = v_cursor;
  END LOOP;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_categories_prevent_cycle
  BEFORE INSERT OR UPDATE OF parent_id ON public.categories
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_category_cycle();

CREATE TRIGGER trg_categories_touch_updated_at
  BEFORE UPDATE ON public.categories
  FOR EACH ROW
  EXECUTE FUNCTION private.touch_updated_at();

-- -----------------------------------------------------------------------------
-- 5. public.units — Measurement units with dimension safety
-- -----------------------------------------------------------------------------
CREATE TABLE public.units (
  id             UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  name           TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 80),
  code           TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(code)) BETWEEN 1 AND 32),
  symbol         TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(symbol)) BETWEEN 1 AND 16),
  dimension      TEXT NOT NULL CHECK (dimension IN ('count', 'mass', 'volume', 'length', 'area', 'other')),
  allows_decimal BOOLEAN NOT NULL DEFAULT false,
  is_active      BOOLEAN NOT NULL DEFAULT true,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE UNIQUE INDEX uq_units_code_ci
  ON public.units (pg_catalog.lower(pg_catalog.btrim(code)));

CREATE UNIQUE INDEX uq_units_name_ci
  ON public.units (pg_catalog.lower(pg_catalog.btrim(name)));

CREATE INDEX idx_units_dimension
  ON public.units (dimension);

CREATE TRIGGER trg_units_touch_updated_at
  BEFORE UPDATE ON public.units
  FOR EACH ROW
  EXECUTE FUNCTION private.touch_updated_at();

-- -----------------------------------------------------------------------------
-- 6. public.products — Master catalog (reference prices only; stock in ledger)
-- -----------------------------------------------------------------------------
CREATE TABLE public.products (
  id              UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  sku             TEXT NOT NULL CHECK (
    pg_catalog.char_length(pg_catalog.btrim(sku)) BETWEEN 1 AND 64
    AND sku = pg_catalog.btrim(sku)
  ),
  name            TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 200),
  description     TEXT CHECK (description IS NULL OR pg_catalog.char_length(description) <= 2000),
  category_id     UUID REFERENCES public.categories(id) ON DELETE RESTRICT,
  base_unit_id    UUID NOT NULL REFERENCES public.units(id) ON DELETE RESTRICT,
  purchase_price  NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (purchase_price >= 0),
  selling_price   NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (selling_price >= 0),
  min_stock_level NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (min_stock_level >= 0),
  tracks_expiry   BOOLEAN NOT NULL DEFAULT false,
  image_path      TEXT CHECK (image_path IS NULL OR pg_catalog.char_length(image_path) <= 512),
  is_active       BOOLEAN NOT NULL DEFAULT true,
  archived_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT chk_products_archive_consistency CHECK (
    (is_active = true AND archived_at IS NULL)
    OR (is_active = false AND archived_at IS NOT NULL)
  )
);

COMMENT ON TABLE public.products IS
  'Master product catalog. purchase_price and selling_price are reference values only, never the valuation source.';

CREATE UNIQUE INDEX uq_products_sku_ci
  ON public.products (pg_catalog.lower(sku));

CREATE INDEX idx_products_category_id
  ON public.products (category_id)
  WHERE category_id IS NOT NULL;

CREATE INDEX idx_products_base_unit_id
  ON public.products (base_unit_id);

CREATE INDEX idx_products_is_active
  ON public.products (is_active);

CREATE INDEX idx_products_tracks_expiry
  ON public.products (tracks_expiry)
  WHERE tracks_expiry = true;

CREATE INDEX idx_products_name_ci
  ON public.products (pg_catalog.lower(name));

CREATE TRIGGER trg_products_touch_updated_at
  BEFORE UPDATE ON public.products
  FOR EACH ROW
  EXECUTE FUNCTION private.touch_updated_at();

-- -----------------------------------------------------------------------------
-- 7. public.product_barcodes — Leading-zero-safe TEXT barcodes
-- -----------------------------------------------------------------------------
CREATE TABLE public.product_barcodes (
  id         UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  barcode    TEXT NOT NULL UNIQUE CHECK (
    pg_catalog.char_length(barcode) BETWEEN 1 AND 128
    AND barcode = pg_catalog.btrim(barcode)
  ),
  is_primary BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

COMMENT ON TABLE public.product_barcodes IS
  'Retail barcodes stored as TEXT to preserve leading zeros (EAN-13, EAN-8, UPC-A, UPC-E, Code 128).';

CREATE UNIQUE INDEX uq_product_barcodes_one_primary
  ON public.product_barcodes (product_id)
  WHERE is_primary = true;

CREATE INDEX idx_product_barcodes_product_id
  ON public.product_barcodes (product_id);

-- -----------------------------------------------------------------------------
-- 8. public.product_unit_conversions — Alternate unit to product base unit
-- -----------------------------------------------------------------------------
CREATE TABLE public.product_unit_conversions (
  id                UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  product_id        UUID NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  from_unit_id      UUID NOT NULL REFERENCES public.units(id) ON DELETE RESTRICT,
  conversion_factor NUMERIC(18,6) NOT NULL CHECK (conversion_factor > 0),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT uq_product_unit_conversions_product_unit UNIQUE (product_id, from_unit_id)
);

CREATE INDEX idx_product_unit_conversions_from_unit_id
  ON public.product_unit_conversions (from_unit_id);

CREATE OR REPLACE FUNCTION private.validate_product_unit_conversion()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_base_unit_id   UUID;
  v_base_dimension TEXT;
  v_from_dimension TEXT;
BEGIN
  SELECT p.base_unit_id, u.dimension
  INTO v_base_unit_id, v_base_dimension
  FROM public.products AS p
  JOIN public.units AS u ON u.id = p.base_unit_id
  WHERE p.id = NEW.product_id;

  IF v_base_unit_id IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23503',
        MESSAGE = 'Referenced product does not exist.';
  END IF;

  IF NEW.from_unit_id = v_base_unit_id THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'Base unit conversion is implicit (factor 1) and cannot be duplicated.';
  END IF;

  SELECT u.dimension
  INTO v_from_dimension
  FROM public.units AS u
  WHERE u.id = NEW.from_unit_id;

  IF v_from_dimension IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23503',
        MESSAGE = 'Referenced conversion unit does not exist.';
  END IF;

  IF v_from_dimension <> v_base_dimension THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = pg_catalog.format(
          'Incompatible unit dimensions: cannot convert %s to %s.',
          v_from_dimension,
          v_base_dimension
        );
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_product_unit_conversions_validate
  BEFORE INSERT OR UPDATE OF product_id, from_unit_id ON public.product_unit_conversions
  FOR EACH ROW
  EXECUTE FUNCTION private.validate_product_unit_conversion();

CREATE TRIGGER trg_product_unit_conversions_touch_updated_at
  BEFORE UPDATE ON public.product_unit_conversions
  FOR EACH ROW
  EXECUTE FUNCTION private.touch_updated_at();

-- -----------------------------------------------------------------------------
-- 9. public.suppliers — Supplier directory (archive rather than delete history)
-- -----------------------------------------------------------------------------
CREATE TABLE public.suppliers (
  id             UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  name           TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 150),
  contact_person TEXT CHECK (contact_person IS NULL OR pg_catalog.char_length(contact_person) <= 120),
  phone          TEXT CHECK (phone IS NULL OR pg_catalog.char_length(phone) <= 40),
  email          TEXT CHECK (email IS NULL OR pg_catalog.char_length(email) <= 254),
  address        TEXT CHECK (address IS NULL OR pg_catalog.char_length(address) <= 500),
  notes          TEXT CHECK (notes IS NULL OR pg_catalog.char_length(notes) <= 1000),
  is_active      BOOLEAN NOT NULL DEFAULT true,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX idx_suppliers_is_active
  ON public.suppliers (is_active);

CREATE INDEX idx_suppliers_name_ci
  ON public.suppliers (pg_catalog.lower(name));

CREATE TRIGGER trg_suppliers_touch_updated_at
  BEFORE UPDATE ON public.suppliers
  FOR EACH ROW
  EXECUTE FUNCTION private.touch_updated_at();

-- -----------------------------------------------------------------------------
-- 10. public.locations — Single active default location in V1 (Gudang Utama)
-- -----------------------------------------------------------------------------
CREATE TABLE public.locations (
  id         UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  name       TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 120),
  code       TEXT NOT NULL CHECK (
    pg_catalog.char_length(pg_catalog.btrim(code)) BETWEEN 1 AND 32
    AND code = pg_catalog.btrim(code)
  ),
  address    TEXT CHECK (address IS NULL OR pg_catalog.char_length(address) <= 500),
  is_default BOOLEAN NOT NULL DEFAULT false,
  is_active  BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT chk_locations_default_must_be_active CHECK (NOT is_default OR is_active)
);

CREATE UNIQUE INDEX uq_locations_code_ci
  ON public.locations (pg_catalog.lower(code));

CREATE UNIQUE INDEX uq_locations_single_default
  ON public.locations ((true))
  WHERE is_default = true;

-- V1 single-warehouse constraint: only one active location permitted.
CREATE UNIQUE INDEX uq_locations_v1_single_active
  ON public.locations ((true))
  WHERE is_active = true;

CREATE TRIGGER trg_locations_touch_updated_at
  BEFORE UPDATE ON public.locations
  FOR EACH ROW
  EXECUTE FUNCTION private.touch_updated_at();
