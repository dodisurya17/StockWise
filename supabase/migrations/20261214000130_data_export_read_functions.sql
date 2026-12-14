-- =============================================================================
-- M4 Phase 4E - Data Export (read-only)
-- -----------------------------------------------------------------------------
-- Forward-only. Adds ONE read-only export entry point used by
-- `GET /api/exports/[dataset]`:
--
--   public.rpc_export_dataset(p_dataset, p_location_id, p_include_archived,
--                             p_from, p_to, p_limit) -> jsonb
--
-- Design (Owner decisions recorded in docs/plans/M4-implementation-plan.md §14):
--   * SECURITY INVOKER: every read goes through the existing Owner-only RLS
--     SELECT policies (`private.is_owner()`); no privilege escalation and no
--     service-role access. An explicit Owner check makes non-Owners fail
--     loudly instead of silently receiving empty files.
--   * STABLE PL/pgSQL: all statements inside run on the snapshot of the single
--     calling statement, so products, barcodes, categories, units, balances,
--     batches, movements and counts are read from ONE consistent snapshot
--     (no torn related data under concurrent writes, no long transaction).
--   * Bounded: at most p_limit (1..10000) rows; one extra row is probed to
--     report `truncated` exactly (10,000 vs. more than 10,000).
--   * Deterministic ORDER BY with unique tie-breakers on every dataset.
--   * Exact values: NUMERIC is emitted with its stored scale via ::text (never
--     a float); DATE as YYYY-MM-DD; timestamps as ISO-8601 in the business
--     timezone WITH explicit offset; identifiers as exact text.
--   * Writes nothing. An active backup/maintenance window does NOT block reads
--     (Owner decision). Fails closed (55P03, EXPORT_SYSTEM_UNAVAILABLE) when
--     the status is recovery_required / unverifiable or a restore is running;
--     the check reads the same snapshot as the exported data.
--
-- Datasets (plan §3.3 "Export Capabilities"): products, current_stock,
-- stock_movements, stock_in, stock_out, expiry, stock_opname.
-- The 8th dataset, import errors, is exported from the existing Owner-only
-- `rpc_get_import_job_errors` read (Phase 4B/4D) and needs no SQL here.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Timestamp formatter: ISO-8601 local time in `p_tz` with explicit UTC offset,
-- e.g. 2026-12-14T21:05:09+07:00. Pure function, SECURITY INVOKER.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.export_format_timestamptz(p_ts TIMESTAMPTZ, p_tz TEXT)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_ts IS NULL THEN NULL
    ELSE
      pg_catalog.to_char(p_ts AT TIME ZONE p_tz, 'YYYY-MM-DD"T"HH24:MI:SS')
      || (
        WITH o AS (
          SELECT (p_ts AT TIME ZONE p_tz) - (p_ts AT TIME ZONE 'UTC') AS off
        )
        SELECT CASE WHEN o.off < pg_catalog.make_interval() THEN '-' ELSE '+' END
          || pg_catalog.lpad((pg_catalog.abs(EXTRACT(EPOCH FROM o.off))::bigint / 3600)::text, 2, '0')
          || ':'
          || pg_catalog.lpad(((pg_catalog.abs(EXTRACT(EPOCH FROM o.off))::bigint % 3600) / 60)::text, 2, '0')
        FROM o
      )
  END;
$$;

REVOKE ALL ON FUNCTION private.export_format_timestamptz(TIMESTAMPTZ, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.export_format_timestamptz(TIMESTAMPTZ, TEXT) TO authenticated;

-- -----------------------------------------------------------------------------
-- public.rpc_export_dataset
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_export_dataset(
  p_dataset          TEXT,
  p_location_id      UUID,
  p_include_archived BOOLEAN DEFAULT FALSE,
  p_from             DATE    DEFAULT NULL,
  p_to               DATE    DEFAULT NULL,
  p_limit            INTEGER DEFAULT 10000
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_tz             TEXT;
  v_today          DATE;
  v_from_ts        TIMESTAMPTZ;
  v_to_ts          TIMESTAMPTZ;
  v_columns        JSONB;
  v_rows           JSONB;
  v_probe_count    INTEGER;
  v_json_only       INTEGER := 0;
  v_tx_type        TEXT;
  v_status         JSONB;
  v_state          TEXT;
BEGIN
  -- 1. Owner only (fail loudly; RLS alone would return empty files).
  IF NOT COALESCE(private.is_owner(), FALSE) THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'Only the Owner can export data.',
      DETAIL  = 'stockwise_code=FORBIDDEN';
  END IF;

  -- 2. System operation status, read in the SAME snapshot as the export data
  --    (existing approved read RPC). Owner decision: an active backup or
  --    maintenance window does NOT block read-only exports. Fail closed when
  --    recovery is required, the state cannot be verified, or a restore is in
  --    progress (its data could be partially restored).
  v_status := public.rpc_get_system_operation_status();
  v_state := v_status->>'state';
  IF v_state IS NULL OR v_state NOT IN ('idle', 'active') THEN
    RAISE EXCEPTION USING ERRCODE = '55P03',
      MESSAGE = 'Export unavailable: system recovery_required or status unverifiable.',
      DETAIL  = 'stockwise_code=EXPORT_SYSTEM_UNAVAILABLE';
  END IF;
  IF v_state = 'active' AND (v_status->>'operation_type') = 'restore' THEN
    RAISE EXCEPTION USING ERRCODE = '55P03',
      MESSAGE = 'Export unavailable while a restore is in progress.',
      DETAIL  = 'stockwise_code=EXPORT_SYSTEM_UNAVAILABLE';
  END IF;

  -- 3. Feature gates, read in the same snapshot as the data.
  IF NOT EXISTS (
    SELECT 1 FROM public.feature_flags ff
    WHERE ff.feature_key = 'import_export' AND ff.enabled
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'Feature import_export must be enabled to export data.',
      DETAIL  = 'stockwise_code=IMPORT_EXPORT_DISABLED';
  END IF;

  -- 4. Request validation.
  IF p_dataset IS NULL OR p_dataset NOT IN (
    'products', 'current_stock', 'stock_movements', 'stock_in', 'stock_out', 'expiry', 'stock_opname'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023',
      MESSAGE = 'Unknown export dataset.',
      DETAIL  = 'stockwise_code=EXPORT_INVALID_REQUEST';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION USING ERRCODE = '22023',
      MESSAGE = 'Export limit must be between 1 and 10000.',
      DETAIL  = 'stockwise_code=EXPORT_INVALID_REQUEST';
  END IF;
  IF p_from IS NOT NULL AND p_to IS NOT NULL AND p_from > p_to THEN
    RAISE EXCEPTION USING ERRCODE = '22023',
      MESSAGE = 'Export date range start must not be after its end.',
      DETAIL  = 'stockwise_code=EXPORT_INVALID_REQUEST';
  END IF;
  IF p_location_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023',
      MESSAGE = 'Export location is required.',
      DETAIL  = 'stockwise_code=EXPORT_INVALID_REQUEST';
  END IF;

  IF p_dataset = 'expiry' AND NOT EXISTS (
    SELECT 1 FROM public.feature_flags ff
    WHERE ff.feature_key = 'expiry_tracking' AND ff.enabled
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'Feature expiry_tracking must be enabled to export expiry data.',
      DETAIL  = 'stockwise_code=EXPIRY_TRACKING_DISABLED';
  END IF;

  SELECT COALESCE(bs.timezone, 'Asia/Jakarta') INTO v_tz
  FROM public.business_settings bs WHERE bs.id = 1;
  v_tz := COALESCE(v_tz, 'Asia/Jakarta');
  v_today := (pg_catalog.now() AT TIME ZONE v_tz)::date;

  -- Business-local date range -> sargable timestamptz bounds [from 00:00, to+1 00:00).
  IF p_from IS NOT NULL THEN
    v_from_ts := (p_from::timestamp) AT TIME ZONE v_tz;
  END IF;
  IF p_to IS NOT NULL THEN
    v_to_ts := ((p_to + 1)::timestamp) AT TIME ZONE v_tz;
  END IF;

  -- ===========================================================================
  -- products: Products Import column contract (+ status). Barcodes resolved in
  -- the same statement (no N+1). `secondary_barcodes_json` holds EVERY secondary
  -- barcode ([{"symbology":..,"barcode":..}], lossless); `secondary_barcodes` is
  -- its legacy projection `SYMBOLOGY:barcode;...` of entries without `;`
  -- (`json_only_secondary_barcodes` counts the rest). Products Import reads the
  -- JSON column when present (migration 20261214000140).
  -- ===========================================================================
  IF p_dataset = 'products' THEN
    v_columns := '["product_name","sku","base_unit","minimum_stock","tracks_expiry","barcode","barcode_symbology","secondary_barcodes","category","description","purchase_price","selling_price","status","secondary_barcodes_json"]'::jsonb;

    WITH src AS (
      SELECT
        p.id, p.sku, p.name, p.description, p.min_stock_level, p.tracks_expiry,
        p.purchase_price, p.selling_price, p.is_active,
        u.code AS unit_code, c.name AS category_name
      FROM public.products p
      JOIN public.units u ON u.id = p.base_unit_id
      LEFT JOIN public.categories c ON c.id = p.category_id
      WHERE p_include_archived OR p.is_active
      ORDER BY pg_catalog.lower(p.sku), p.sku, p.id
      LIMIT p_limit + 1
    ),
    numbered AS (
      SELECT src.*, pg_catalog.row_number() OVER (ORDER BY pg_catalog.lower(src.sku), src.sku, src.id) AS rn
      FROM src
    ),
    enriched AS (
      SELECT n.*,
        prim.barcode AS primary_barcode,
        prim.symbology AS primary_symbology,
        sec.secondary_text,
        sec.secondary_json,
        COALESCE(sec.json_only, 0) AS json_only
      FROM numbered n
      LEFT JOIN LATERAL (
        SELECT pb.id, pb.barcode, pb.symbology
        FROM public.product_barcodes pb
        WHERE pb.product_id = n.id AND pb.is_primary
        ORDER BY pb.created_at, pb.id
        LIMIT 1
      ) prim ON TRUE
      LEFT JOIN LATERAL (
        SELECT
          -- Legacy projection: entries whose payload has no `;` (a `;` would split it).
          pg_catalog.string_agg(pb.symbology || ':' || pb.barcode, ';' ORDER BY pb.created_at, pb.barcode COLLATE "C", pb.symbology, pb.id)
            FILTER (WHERE pg_catalog.strpos(pb.barcode, ';') = 0) AS secondary_text,
          -- Complete lossless list, compact JSON with a fixed key order
          -- (to_json escapes quotes, backslashes and control characters).
          '[' || COALESCE(pg_catalog.string_agg(
            '{"symbology":' || pg_catalog.to_json(pb.symbology)::text
              || ',"barcode":' || pg_catalog.to_json(pb.barcode)::text || '}',
            ',' ORDER BY pb.created_at, pb.barcode COLLATE "C", pb.symbology, pb.id), '') || ']' AS secondary_json,
          pg_catalog.count(*) FILTER (WHERE pg_catalog.strpos(pb.barcode, ';') > 0)::integer AS json_only
        FROM public.product_barcodes pb
        WHERE pb.product_id = n.id
          AND pb.id IS DISTINCT FROM prim.id  -- every non-primary barcode; none silently dropped
      ) sec ON TRUE
    )
    SELECT
      pg_catalog.count(*)::integer,
      COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(
        e.name, e.sku, e.unit_code, e.min_stock_level::text,
        CASE WHEN e.tracks_expiry THEN 'true' ELSE 'false' END,
        e.primary_barcode, e.primary_symbology, e.secondary_text,
        e.category_name, e.description,
        e.purchase_price::text, e.selling_price::text,
        CASE WHEN e.is_active THEN 'active' ELSE 'archived' END,
        COALESCE(e.secondary_json, '[]')
      ) ORDER BY e.rn) FILTER (WHERE e.rn <= p_limit), '[]'::jsonb),
      COALESCE(pg_catalog.sum(e.json_only) FILTER (WHERE e.rn <= p_limit), 0)::integer
    INTO v_probe_count, v_rows, v_json_only
    FROM enriched e;

  -- ===========================================================================
  -- current_stock: balance of every active product at the location (and, when
  -- requested, archived products still holding stock - same rule as Reports).
  -- A product without a balance row holds zero stock (engine semantics).
  -- ===========================================================================
  ELSIF p_dataset = 'current_stock' THEN
    v_columns := '["sku","product_name","category","base_unit","status","quantity_on_hand","average_unit_cost","total_value","minimum_stock","stock_status"]'::jsonb;

    WITH src AS (
      SELECT
        p.id, p.sku, p.name, p.is_active, p.min_stock_level,
        u.code AS unit_code, c.name AS category_name,
        COALESCE(ib.quantity_on_hand, 0::numeric(18,4)) AS qty,
        COALESCE(ib.average_unit_cost, 0::numeric(18,4)) AS avg_cost,
        COALESCE(ib.total_value, 0::numeric(18,4)) AS total_value
      FROM public.products p
      JOIN public.units u ON u.id = p.base_unit_id
      LEFT JOIN public.categories c ON c.id = p.category_id
      LEFT JOIN public.inventory_balances ib
        ON ib.product_id = p.id AND ib.location_id = p_location_id
      WHERE p.is_active
         OR (p_include_archived AND COALESCE(ib.quantity_on_hand, 0) > 0)
      ORDER BY pg_catalog.lower(p.sku), p.sku, p.id
      LIMIT p_limit + 1
    ),
    numbered AS (
      SELECT src.*, pg_catalog.row_number() OVER (ORDER BY pg_catalog.lower(src.sku), src.sku, src.id) AS rn
      FROM src
    )
    SELECT
      pg_catalog.count(*)::integer,
      COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(
        n.sku, n.name, n.category_name, n.unit_code,
        CASE WHEN n.is_active THEN 'active' ELSE 'archived' END,
        n.qty::text, n.avg_cost::text, n.total_value::text, n.min_stock_level::text,
        CASE WHEN n.qty = 0 THEN 'out_of_stock'
             WHEN n.qty <= n.min_stock_level THEN 'low_stock'
             ELSE 'in_stock' END
      ) ORDER BY n.rn) FILTER (WHERE n.rn <= p_limit), '[]'::jsonb)
    INTO v_probe_count, v_rows
    FROM numbered n;

  -- ===========================================================================
  -- stock_movements / stock_in / stock_out: immutable movement ledger rows with
  -- their transaction, product, unit and batch, newest first.
  -- ===========================================================================
  ELSIF p_dataset IN ('stock_movements', 'stock_in', 'stock_out') THEN
    v_columns := '["occurred_at","transaction_number","transaction_type","reference_number","supplier","reason_code","sku","product_name","base_unit","batch_number","expiry_date","quantity_delta","unit_cost","value_delta"]'::jsonb;
    v_tx_type := CASE p_dataset WHEN 'stock_in' THEN 'stock_in' WHEN 'stock_out' THEN 'stock_out' ELSE NULL END;

    WITH src AS (
      SELECT
        m.id, m.created_at, m.quantity_delta, m.unit_cost_snapshot, m.value_delta,
        t.transaction_number, t.transaction_type, t.reference_number, t.reason_code,
        s.name AS supplier_name,
        p.sku, p.name AS product_name, u.code AS unit_code,
        b.batch_number, b.expiry_date
      FROM public.stock_movements m
      JOIN public.inventory_transactions t ON t.id = m.transaction_id
      JOIN public.products p ON p.id = m.product_id
      JOIN public.units u ON u.id = p.base_unit_id
      LEFT JOIN public.suppliers s ON s.id = t.supplier_id
      LEFT JOIN public.stock_batches b ON b.id = m.batch_id
      WHERE m.location_id = p_location_id
        AND (v_tx_type IS NULL OR t.transaction_type = v_tx_type)
        AND (v_from_ts IS NULL OR m.created_at >= v_from_ts)
        AND (v_to_ts IS NULL OR m.created_at < v_to_ts)
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT p_limit + 1
    ),
    numbered AS (
      SELECT src.*, pg_catalog.row_number() OVER (ORDER BY src.created_at DESC, src.id DESC) AS rn
      FROM src
    )
    SELECT
      pg_catalog.count(*)::integer,
      COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(
        private.export_format_timestamptz(n.created_at, v_tz),
        n.transaction_number, n.transaction_type, n.reference_number, n.supplier_name, n.reason_code,
        n.sku, n.product_name, n.unit_code, n.batch_number, n.expiry_date::text,
        n.quantity_delta::text, n.unit_cost_snapshot::text, n.value_delta::text
      ) ORDER BY n.rn) FILTER (WHERE n.rn <= p_limit), '[]'::jsonb)
    INTO v_probe_count, v_rows
    FROM numbered n;

  -- ===========================================================================
  -- expiry: positive-quantity batches of expiry-tracked products, FEFO order;
  -- days/buckets use the business date exactly like classifyExpiryBucket().
  -- ===========================================================================
  ELSIF p_dataset = 'expiry' THEN
    v_columns := '["sku","product_name","batch_number","expiry_date","manufactured_date","days_until_expiry","expiry_bucket","quantity_on_hand","base_unit","product_status"]'::jsonb;

    WITH src AS (
      SELECT
        bib.batch_id, bib.quantity_on_hand,
        b.batch_number, b.expiry_date, b.manufactured_date,
        p.sku, p.name AS product_name, p.is_active, u.code AS unit_code,
        (b.expiry_date - v_today) AS days_left
      FROM public.batch_inventory_balances bib
      JOIN public.stock_batches b ON b.id = bib.batch_id
      JOIN public.products p ON p.id = bib.product_id
      JOIN public.units u ON u.id = p.base_unit_id
      WHERE bib.location_id = p_location_id
        AND bib.quantity_on_hand > 0
        AND p.tracks_expiry
        AND b.expiry_date IS NOT NULL
        AND (p_include_archived OR p.is_active)
      ORDER BY b.expiry_date, b.batch_number, p.sku, bib.batch_id
      LIMIT p_limit + 1
    ),
    numbered AS (
      SELECT src.*, pg_catalog.row_number() OVER (ORDER BY src.expiry_date, src.batch_number, src.sku, src.batch_id) AS rn
      FROM src
    )
    SELECT
      pg_catalog.count(*)::integer,
      COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(
        n.sku, n.product_name, n.batch_number, n.expiry_date::text, n.manufactured_date::text,
        n.days_left::text,
        CASE WHEN n.days_left < 0 THEN 'expired'
             WHEN n.days_left <= 1 THEN 'due_1d'
             WHEN n.days_left <= 7 THEN 'due_7d'
             WHEN n.days_left <= 14 THEN 'due_14d'
             WHEN n.days_left <= 30 THEN 'due_30d'
             ELSE 'safe' END,
        n.quantity_on_hand::text, n.unit_code,
        CASE WHEN n.is_active THEN 'active' ELSE 'archived' END
      ) ORDER BY n.rn) FILTER (WHERE n.rn <= p_limit), '[]'::jsonb)
    INTO v_probe_count, v_rows
    FROM numbered n;

  -- ===========================================================================
  -- stock_opname: one row per counted item, newest count first.
  -- ===========================================================================
  ELSE
    v_columns := '["count_number","count_status","started_at","completed_at","sku","product_name","batch_number","base_unit","system_quantity","counted_quantity","variance_quantity","counted_at","notes"]'::jsonb;

    WITH src AS (
      SELECT
        sci.id AS item_id, sc.count_number, sc.status, sc.started_at, sc.completed_at, sc.created_at AS count_created_at,
        p.sku, p.name AS product_name, u.code AS unit_code, b.batch_number,
        sci.system_quantity_snapshot, sci.counted_quantity, sci.variance_quantity, sci.counted_at, sci.notes
      FROM public.stock_count_items sci
      JOIN public.stock_counts sc ON sc.id = sci.stock_count_id
      JOIN public.products p ON p.id = sci.product_id
      JOIN public.units u ON u.id = p.base_unit_id
      LEFT JOIN public.stock_batches b ON b.id = sci.batch_id
      WHERE sc.location_id = p_location_id
        AND (v_from_ts IS NULL OR sc.created_at >= v_from_ts)
        AND (v_to_ts IS NULL OR sc.created_at < v_to_ts)
      ORDER BY sc.created_at DESC, sc.count_number, p.sku, b.batch_number NULLS FIRST, sci.id
      LIMIT p_limit + 1
    ),
    numbered AS (
      SELECT src.*, pg_catalog.row_number() OVER (
        ORDER BY src.count_created_at DESC, src.count_number, src.sku, src.batch_number NULLS FIRST, src.item_id
      ) AS rn
      FROM src
    )
    SELECT
      pg_catalog.count(*)::integer,
      COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(
        n.count_number, n.status,
        private.export_format_timestamptz(n.started_at, v_tz),
        private.export_format_timestamptz(n.completed_at, v_tz),
        n.sku, n.product_name, n.batch_number, n.unit_code,
        n.system_quantity_snapshot::text, n.counted_quantity::text, n.variance_quantity::text,
        private.export_format_timestamptz(n.counted_at, v_tz),
        n.notes
      ) ORDER BY n.rn) FILTER (WHERE n.rn <= p_limit), '[]'::jsonb)
    INTO v_probe_count, v_rows
    FROM numbered n;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'dataset', p_dataset,
    'columns', v_columns,
    'rows', v_rows,
    'row_count', LEAST(v_probe_count, p_limit),
    'truncated', v_probe_count > p_limit,
    'limit', p_limit,
    'timezone', v_tz,
    'business_date', v_today::text,
    'generated_at', private.export_format_timestamptz(pg_catalog.now(), v_tz),
    'json_only_secondary_barcodes', COALESCE(v_json_only, 0)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_export_dataset(TEXT, UUID, BOOLEAN, DATE, DATE, INTEGER) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_export_dataset(TEXT, UUID, BOOLEAN, DATE, DATE, INTEGER) TO authenticated;

COMMENT ON FUNCTION public.rpc_export_dataset(TEXT, UUID, BOOLEAN, DATE, DATE, INTEGER) IS
  'M4 Phase 4E read-only export: SECURITY INVOKER + STABLE (single snapshot, Owner RLS), bounded to 10,000 rows with exact truncation probe, deterministic ordering, exact NUMERIC/DATE text.';
