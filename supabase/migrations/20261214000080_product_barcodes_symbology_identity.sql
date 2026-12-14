-- =============================================================================
-- StockWise M4 Phase 3 — Product Barcodes Symbology & Canonical Identity
-- =============================================================================
-- Forward-only migration. Does NOT modify any historical M1–M3 / M4 Phase 0–2
-- migration. APPROVED scope deviation from the original M4 plan ("zero DB
-- changes for Phase 3"): reliable symbology identity must be persisted.
--
-- Problem addressed
--   `public.product_barcodes` stored only `barcode TEXT UNIQUE`. The same digits
--   can legitimately identify DIFFERENT things under different symbologies
--   (e.g. `01234565` is simultaneously a valid EAN-8, a valid UPC-E and a valid
--   Code 128 payload), while DIFFERENT encodings can identify the SAME GTIN
--   (UPC-E <-> UPC-A <-> EAN-13).
--
-- Identity model
--   barcode        original payload, byte-for-byte (leading zeros preserved)
--   symbology      EAN_13 | EAN_8 | UPC_A | UPC_E | CODE_128 | EAN_UPC | UNKNOWN
--                  EAN_UPC is the FAMILY-level value for an AIM `]E0` scan: a 13-digit GS1
--                  packet that does not establish whether the symbol was EAN-13, UPC-A or UPC-E.
--   canonical_key  deterministic identity key computed by PostgreSQL ONLY
--                    EAN_13   -> GTIN13:<13 digits>
--                    EAN_UPC  -> GTIN13:<13 digits>   (same identity as EAN_13/UPC_A/UPC_E)
--                    UPC_A    -> GTIN13:0<12 digits>
--                    UPC_E    -> GTIN13:0<expanded 12 digits>
--                    EAN_8    -> EAN_8:<8 digits>
--                    CODE_128 -> CODE_128:<payload>
--                    UNKNOWN  -> UNKNOWN:<payload>
--   UNIQUE (canonical_key) replaces UNIQUE (barcode).
--
-- Legacy data policy (DATA SAFETY)
--   * Every pre-existing row becomes symbology = 'UNKNOWN'. Symbology is NEVER
--     inferred from digit count, check digit or numeric-only payload.
--   * No row is deleted, merged, re-assigned or re-typed by this migration.
--   * Because the old UNIQUE (barcode) guaranteed raw uniqueness, the all-UNKNOWN
--     backfill cannot collide under the new key. A defensive pre-flight check
--     still aborts the WHOLE migration (single transaction => no partial change)
--     with the offending row ids if that invariant were ever violated.
--   * Legacy rows whose raw payloads are 12/13-digit zero-padding aliases of each
--     other on different products are PRESERVED and reported through
--     `private.legacy_barcode_identity_overlaps()` plus a WARNING listing ids.
--   * A trigger rejects creating a typed (or any) barcode that is a zero-padding
--     alias of a legacy UNKNOWN barcode of ANOTHER product, so an UNKNOWN legacy
--     row can never be silently shadowed by a confirmed identity.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Pure helpers in the `private` schema
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.has_valid_gs1_check_digit(p_digits TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = ''
AS $$
DECLARE
  v_len      INTEGER;
  v_body_len INTEGER;
  v_sum      INTEGER := 0;
  v_digit    INTEGER;
  v_expected INTEGER;
  v_computed INTEGER;
  i          INTEGER;
BEGIN
  IF p_digits !~ '^[0-9]{2,}$' THEN
    RETURN FALSE;
  END IF;

  v_len := pg_catalog.char_length(p_digits);
  v_body_len := v_len - 1;
  v_expected := pg_catalog.substr(p_digits, v_len, 1)::INTEGER;

  FOR i IN 0..(v_body_len - 1) LOOP
    v_digit := pg_catalog.substr(p_digits, v_body_len - i, 1)::INTEGER;
    IF (i % 2) = 0 THEN
      v_sum := v_sum + (v_digit * 3);
    ELSE
      v_sum := v_sum + v_digit;
    END IF;
  END LOOP;

  v_computed := (10 - (v_sum % 10)) % 10;
  RETURN v_computed = v_expected;
END;
$$;

CREATE OR REPLACE FUNCTION private.expand_upc_e_to_upc_a_body(p_digits TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = ''
AS $$
DECLARE
  v_ns TEXT;
  x1   TEXT;
  x2   TEXT;
  x3   TEXT;
  x4   TEXT;
  x5   TEXT;
  x6   TEXT;
BEGIN
  IF p_digits !~ '^[0-9]{8}$' THEN
    RETURN NULL;
  END IF;

  v_ns := pg_catalog.substr(p_digits, 1, 1);
  IF v_ns NOT IN ('0', '1') THEN
    RETURN NULL;
  END IF;

  x1 := pg_catalog.substr(p_digits, 2, 1);
  x2 := pg_catalog.substr(p_digits, 3, 1);
  x3 := pg_catalog.substr(p_digits, 4, 1);
  x4 := pg_catalog.substr(p_digits, 5, 1);
  x5 := pg_catalog.substr(p_digits, 6, 1);
  x6 := pg_catalog.substr(p_digits, 7, 1);

  -- GS1 General Specifications 5.2.2.4.2 (all four zero-suppression cases)
  IF x6 IN ('0', '1', '2') THEN
    RETURN v_ns || x1 || x2 || x6 || '0000' || x3 || x4 || x5;
  ELSIF x6 = '3' THEN
    IF x3 IN ('0', '1', '2') THEN
      RETURN NULL;
    END IF;
    RETURN v_ns || x1 || x2 || x3 || '00000' || x4 || x5;
  ELSIF x6 = '4' THEN
    RETURN v_ns || x1 || x2 || x3 || x4 || '00000' || x5;
  ELSE
    RETURN v_ns || x1 || x2 || x3 || x4 || x5 || '0000' || x6;
  END IF;
END;
$$;

-- Pure string zero-padding aliases between 12-digit and 13-digit payloads.
-- No symbology or check-digit inference is performed here.
CREATE OR REPLACE FUNCTION private.barcode_legacy_aliases(p_barcode TEXT)
RETURNS TEXT[]
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = ''
AS $$
BEGIN
  IF p_barcode ~ '^[0-9]{12}$' THEN
    RETURN ARRAY[p_barcode, '0' || p_barcode];
  ELSIF p_barcode ~ '^0[0-9]{12}$' THEN
    RETURN ARRAY[p_barcode, pg_catalog.substr(p_barcode, 2)];
  END IF;
  RETURN ARRAY[p_barcode];
END;
$$;

CREATE OR REPLACE FUNCTION private.compute_barcode_canonical_key(
  p_barcode   TEXT,
  p_symbology TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_barcode      TEXT;
  v_symbology    TEXT;
  v_expanded     TEXT;
  v_upc_a_digits TEXT;
BEGIN
  IF p_barcode IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Barcode value cannot be null.';
  END IF;

  v_barcode := pg_catalog.btrim(p_barcode);
  IF pg_catalog.char_length(v_barcode) < 1 OR pg_catalog.char_length(v_barcode) > 128 THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'Barcode value must be between 1 and 128 characters.';
  END IF;

  v_symbology := COALESCE(p_symbology, 'UNKNOWN');

  IF v_symbology = 'EAN_13' THEN
    IF v_barcode !~ '^[0-9]{13}$' THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'Barcode value is not a valid EAN-13 code (13 digits required).';
    END IF;
    IF NOT private.has_valid_gs1_check_digit(v_barcode) THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'Barcode value has an invalid EAN-13 check digit.';
    END IF;
    RETURN 'GTIN13:' || v_barcode;

  ELSIF v_symbology = 'EAN_UPC' THEN
    -- Family-level payload from an AIM `]E0` packet: always the full 13-digit GTIN
    IF v_barcode !~ '^[0-9]{13}$' THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'Barcode value is not a valid EAN/UPC family payload (13 digits required).';
    END IF;
    IF NOT private.has_valid_gs1_check_digit(v_barcode) THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'Barcode value has an invalid EAN/UPC family check digit.';
    END IF;
    RETURN 'GTIN13:' || v_barcode;

  ELSIF v_symbology = 'UPC_A' THEN
    IF v_barcode !~ '^[0-9]{12}$' THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'Barcode value is not a valid UPC-A code (12 digits required).';
    END IF;
    IF NOT private.has_valid_gs1_check_digit(v_barcode) THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'Barcode value has an invalid UPC-A check digit.';
    END IF;
    RETURN 'GTIN13:0' || v_barcode;

  ELSIF v_symbology = 'UPC_E' THEN
    v_expanded := private.expand_upc_e_to_upc_a_body(v_barcode);
    IF v_expanded IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'Barcode value is not a valid UPC-E code.';
    END IF;
    v_upc_a_digits := v_expanded || pg_catalog.substr(v_barcode, 8, 1);
    IF NOT private.has_valid_gs1_check_digit(v_upc_a_digits) THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'Barcode value has an invalid UPC-E check digit.';
    END IF;
    RETURN 'GTIN13:0' || v_upc_a_digits;

  ELSIF v_symbology = 'EAN_8' THEN
    IF v_barcode !~ '^[0-9]{8}$' THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'Barcode value is not a valid EAN-8 code (8 digits required).';
    END IF;
    IF NOT private.has_valid_gs1_check_digit(v_barcode) THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'Barcode value has an invalid EAN-8 check digit.';
    END IF;
    RETURN 'EAN_8:' || v_barcode;

  ELSIF v_symbology = 'CODE_128' THEN
    IF v_barcode !~ '^[ -~]{1,128}$' THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'Barcode value contains unsupported characters for Code 128.';
    END IF;
    RETURN 'CODE_128:' || v_barcode;

  ELSIF v_symbology = 'UNKNOWN' THEN
    RETURN 'UNKNOWN:' || v_barcode;

  ELSE
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = pg_catalog.format('Unsupported barcode symbology: %s', v_symbology);
  END IF;
END;
$$;

-- -----------------------------------------------------------------------------
-- 2. Schema change (additive; existing data preserved untouched)
-- -----------------------------------------------------------------------------
ALTER TABLE public.product_barcodes
  ADD COLUMN IF NOT EXISTS symbology TEXT NOT NULL DEFAULT 'UNKNOWN',
  ADD COLUMN IF NOT EXISTS canonical_key TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_product_barcodes_symbology'
      AND conrelid = 'public.product_barcodes'::regclass
  ) THEN
    ALTER TABLE public.product_barcodes
      ADD CONSTRAINT chk_product_barcodes_symbology
      CHECK (symbology IN ('EAN_13', 'EAN_8', 'UPC_A', 'UPC_E', 'CODE_128', 'EAN_UPC', 'UNKNOWN'));
  END IF;
END;
$$;

-- Legacy backfill: NO inference. Every pre-existing row keeps symbology = 'UNKNOWN'
-- (the column default) and an identity key derived solely from its raw payload.
UPDATE public.product_barcodes
SET canonical_key = 'UNKNOWN:' || barcode
WHERE canonical_key IS NULL;

-- Pre-flight: abort the whole migration (nothing is changed) if any identity
-- collision exists, naming every affected row. Cannot trigger while the old
-- UNIQUE (barcode) holds, but guards against any divergent environment.
DO $$
DECLARE
  v_collisions TEXT;
BEGIN
  SELECT pg_catalog.string_agg(
           pg_catalog.format('key=%s ids=[%s]', canonical_key, ids), '; '
         )
    INTO v_collisions
  FROM (
    SELECT canonical_key,
           pg_catalog.string_agg(id::TEXT, ',' ORDER BY id) AS ids
    FROM public.product_barcodes
    GROUP BY canonical_key
    HAVING pg_catalog.count(*) > 1
  ) c;

  IF v_collisions IS NOT NULL THEN
    RAISE EXCEPTION
      'product_barcodes identity migration aborted; no data was changed. Resolve manually: %',
      v_collisions
      USING ERRCODE = '23505';
  END IF;
END;
$$;

ALTER TABLE public.product_barcodes
  ALTER COLUMN canonical_key SET NOT NULL;

-- Clients never supply canonical_key: the BEFORE trigger below always overwrites it. The blank
-- default keeps the INSERT contract optional for callers, while the CHECK guarantees that a
-- missing/disabled trigger fails loudly instead of persisting a blank identity.
ALTER TABLE public.product_barcodes
  ALTER COLUMN canonical_key SET DEFAULT '';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_product_barcodes_canonical_key_nonempty'
      AND conrelid = 'public.product_barcodes'::regclass
  ) THEN
    ALTER TABLE public.product_barcodes
      ADD CONSTRAINT chk_product_barcodes_canonical_key_nonempty
      CHECK (canonical_key <> '');
  END IF;
END;
$$;

ALTER TABLE public.product_barcodes
  DROP CONSTRAINT IF EXISTS product_barcodes_barcode_key;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'uq_product_barcodes_canonical_key'
      AND conrelid = 'public.product_barcodes'::regclass
  ) THEN
    ALTER TABLE public.product_barcodes
      ADD CONSTRAINT uq_product_barcodes_canonical_key UNIQUE (canonical_key);
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_product_barcodes_barcode
  ON public.product_barcodes (barcode);

-- -----------------------------------------------------------------------------
-- 3. Identity trigger: computes canonical_key and guards legacy aliases
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.trg_set_product_barcode_canonical_key()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_aliases TEXT[];
BEGIN
  NEW.symbology := COALESCE(NEW.symbology, 'UNKNOWN');

  -- Re-validate and re-key only when the identity itself changes. Legacy rows
  -- (UNKNOWN, possibly alias-overlapping) must remain freely updatable for
  -- unrelated columns such as is_primary.
  IF TG_OP = 'UPDATE' THEN
    IF NEW.barcode IS NOT DISTINCT FROM OLD.barcode
       AND NEW.symbology IS NOT DISTINCT FROM OLD.symbology
       AND NEW.product_id IS NOT DISTINCT FROM OLD.product_id THEN
      NEW.canonical_key := OLD.canonical_key;
      RETURN NEW;
    END IF;
  END IF;

  NEW.canonical_key := private.compute_barcode_canonical_key(NEW.barcode, NEW.symbology);

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('stockwise:product_barcodes_identity')
  );
  v_aliases := private.barcode_legacy_aliases(NEW.barcode);

  IF NEW.symbology = 'UNKNOWN' THEN
    IF EXISTS (
      SELECT 1 FROM public.product_barcodes r
      WHERE r.id <> NEW.id
        AND r.product_id <> NEW.product_id
        AND r.barcode = ANY (v_aliases)
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '23505',
        MESSAGE = 'barcode identity conflicts with an existing barcode of another product (legacy untyped alias)',
        HINT = 'Classify the legacy barcode explicitly or resolve the conflict manually.';
    END IF;
  ELSE
    IF EXISTS (
      SELECT 1 FROM public.product_barcodes r
      WHERE r.id <> NEW.id
        AND r.product_id <> NEW.product_id
        AND r.symbology = 'UNKNOWN'
        AND r.barcode = ANY (v_aliases)
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '23505',
        MESSAGE = 'barcode identity conflicts with a legacy untyped barcode of another product',
        HINT = 'Classify the legacy barcode explicitly or resolve the conflict manually.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_product_barcodes_canonical_identity ON public.product_barcodes;
CREATE TRIGGER trg_product_barcodes_canonical_identity
  BEFORE INSERT OR UPDATE ON public.product_barcodes
  FOR EACH ROW
  EXECUTE FUNCTION private.trg_set_product_barcode_canonical_key();

-- -----------------------------------------------------------------------------
-- 4. Diagnostics for legacy UNKNOWN rows that alias each other
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.legacy_barcode_identity_overlaps()
RETURNS TABLE (
  barcode_id_a UUID,
  barcode_id_b UUID,
  product_id_a UUID,
  product_id_b UUID,
  barcode_a    TEXT,
  barcode_b    TEXT
)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT a.id, b.id, a.product_id, b.product_id, a.barcode, b.barcode
  FROM public.product_barcodes a
  JOIN public.product_barcodes b
    ON a.id < b.id
   AND a.barcode <> b.barcode
   AND b.barcode = ANY (private.barcode_legacy_aliases(a.barcode))
  WHERE a.symbology = 'UNKNOWN'
    AND b.symbology = 'UNKNOWN'
  ORDER BY a.id, b.id;
$$;

DO $$
DECLARE
  v_report TEXT;
BEGIN
  SELECT pg_catalog.string_agg(
           pg_catalog.format('[%s (product %s) <-> %s (product %s)]',
             barcode_id_a, product_id_a, barcode_id_b, product_id_b),
           ' '
         )
    INTO v_report
  FROM private.legacy_barcode_identity_overlaps();

  IF v_report IS NOT NULL THEN
    RAISE WARNING
      'Legacy UNKNOWN barcodes with zero-padding alias overlap were PRESERVED (not merged). Resolve manually: %',
      v_report;
  END IF;
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. Indexed server-side lookup (never ships the barcode catalog to the application)
-- -----------------------------------------------------------------------------
-- Resolves ONE scan. Matches by canonical_key (unique index) and by legacy UNKNOWN raw payload
-- (idx_product_barcodes_barcode), so cost does not depend on catalog size and PostgREST's
-- max_rows cap is never reached. Arrays are bound parameters (no filter-string building), so
-- barcode characters such as quotes or commas can never alter the query.
--
-- Matching is EXACT and CASE-SENSITIVE. Code 128 distinguishes upper and lower case, so
-- `StockWise01` and `stockwise01` are different identities and are never folded together:
-- there is deliberately no case-insensitive fallback and no lower() index.
CREATE OR REPLACE FUNCTION public.rpc_find_product_barcodes(
  p_canonical_keys TEXT[],
  p_legacy_raw     TEXT[]
)
RETURNS TABLE (
  product_id    UUID,
  sku           TEXT,
  name          TEXT,
  barcode       TEXT,
  symbology     TEXT,
  canonical_key TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM private.require_owner();

  IF NOT private.is_feature_enabled('barcode_scanner') THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'Feature barcode_scanner must be enabled before looking up barcodes.';
  END IF;

  IF COALESCE(pg_catalog.cardinality(p_canonical_keys), 0) > 20
     OR COALESCE(pg_catalog.cardinality(p_legacy_raw), 0) > 20 THEN
    RAISE EXCEPTION
      USING ERRCODE = '22023', MESSAGE = 'Too many barcode lookup candidates.';
  END IF;

  RETURN QUERY
  SELECT pb.product_id, p.sku, p.name, pb.barcode, pb.symbology, pb.canonical_key
  FROM public.product_barcodes AS pb
  JOIN public.products AS p ON p.id = pb.product_id
  WHERE pb.canonical_key = ANY (COALESCE(p_canonical_keys, ARRAY[]::TEXT[]))
     OR (pb.symbology = 'UNKNOWN'
         AND pb.barcode = ANY (COALESCE(p_legacy_raw, ARRAY[]::TEXT[])))
  ORDER BY pb.created_at, pb.id
  LIMIT 100;
END;
$$;

-- -----------------------------------------------------------------------------
-- 6. Privileges: internal helpers are not callable by API roles
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.rpc_find_product_barcodes(TEXT[], TEXT[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_find_product_barcodes(TEXT[], TEXT[])
  TO authenticated, service_role;

REVOKE ALL ON FUNCTION private.has_valid_gs1_check_digit(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.expand_upc_e_to_upc_a_body(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.barcode_legacy_aliases(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.compute_barcode_canonical_key(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.trg_set_product_barcode_canonical_key() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.legacy_barcode_identity_overlaps() FROM PUBLIC, anon, authenticated;

COMMENT ON COLUMN public.product_barcodes.symbology IS
  'Persisted barcode symbology (EAN_13, EAN_8, UPC_A, UPC_E, CODE_128). EAN_UPC = family-level 13-digit AIM ]E0 payload (member unknown). UNKNOWN = legacy/untyped row whose symbology was never established; never inferred automatically.';

COMMENT ON COLUMN public.product_barcodes.canonical_key IS
  'Authoritative identity key computed by trigger: GTIN13:<13 digits> (EAN-13/UPC-A/UPC-E/EAN_UPC), EAN_8:<8>, CODE_128:<payload>, UNKNOWN:<payload>.';
