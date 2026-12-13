-- =============================================================================
-- Migration 000800: Inventory Engine Internal Helpers, Feature Toggle RPC &
--                   Inventory Reconciliation RPC
-- StockWise Milestone 2 — Inventory Transaction Engine
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Internal transaction number sequence (private schema)
-- -----------------------------------------------------------------------------
CREATE SEQUENCE IF NOT EXISTS private.inventory_tx_number_seq
  AS BIGINT
  START WITH 1
  INCREMENT BY 1
  MINVALUE 1
  NO MAXVALUE
  CACHE 1;

REVOKE ALL ON SEQUENCE private.inventory_tx_number_seq FROM PUBLIC, anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE private.inventory_tx_number_seq TO service_role;

-- -----------------------------------------------------------------------------
-- 2. Internal engine helper functions (private schema; NEVER granted to anon/authenticated)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.get_business_today()
RETURNS DATE
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tz TEXT;
BEGIN
  SELECT bs.timezone
  INTO v_tz
  FROM public.business_settings AS bs
  WHERE bs.id = 1;

  IF v_tz IS NULL OR pg_catalog.btrim(v_tz) = '' THEN
    v_tz := 'Asia/Jakarta';
  END IF;

  RETURN (pg_catalog.now() AT TIME ZONE v_tz)::date;
END;
$$;

REVOKE ALL ON FUNCTION private.get_business_today() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.next_transaction_number(p_transaction_type TEXT)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_prefix TEXT;
  v_date   TEXT;
  v_seq    BIGINT;
BEGIN
  v_prefix := CASE p_transaction_type
    WHEN 'opening_stock'          THEN 'OPN'
    WHEN 'stock_in'               THEN 'IN'
    WHEN 'stock_out'              THEN 'OUT'
    WHEN 'adjustment'             THEN 'ADJ'
    WHEN 'stock_count_adjustment' THEN 'CNT'
    WHEN 'reversal'               THEN 'REV'
    ELSE 'TRX'
  END;

  v_date := pg_catalog.to_char(private.get_business_today(), 'YYYYMMDD');
  v_seq  := pg_catalog.nextval('private.inventory_tx_number_seq');

  RETURN pg_catalog.format('TRX-%s-%s-%s', v_prefix, v_date, pg_catalog.lpad(v_seq::text, 6, '0'));
END;
$$;

REVOKE ALL ON FUNCTION private.next_transaction_number(TEXT) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.compute_request_hash(p_payload JSONB)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT pg_catalog.encode(
    extensions.digest(
      pg_catalog.convert_to(COALESCE(p_payload, '{}'::jsonb)::text, 'UTF8'),
      'sha256'
    ),
    'hex'
  );
$$;

REVOKE ALL ON FUNCTION private.compute_request_hash(JSONB) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.resolve_active_location(p_location_id UUID DEFAULT NULL)
RETURNS UUID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_location_id UUID;
BEGIN
  IF p_location_id IS NULL THEN
    SELECT l.id
    INTO v_location_id
    FROM public.locations AS l
    WHERE l.is_default = true
      AND l.is_active = true
    LIMIT 1;

    IF v_location_id IS NULL THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23503',
          MESSAGE = 'No active default location is configured.';
    END IF;

    RETURN v_location_id;
  END IF;

  SELECT l.id
  INTO v_location_id
  FROM public.locations AS l
  WHERE l.id = p_location_id
    AND l.is_active = true;

  IF v_location_id IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23503',
        MESSAGE = pg_catalog.format('Active location %s does not exist.', p_location_id);
  END IF;

  RETURN v_location_id;
END;
$$;

REVOKE ALL ON FUNCTION private.resolve_active_location(UUID) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.is_feature_enabled(p_feature_key TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(
    (
      SELECT ff.enabled
      FROM public.feature_flags AS ff
      WHERE ff.feature_key = p_feature_key
    ),
    false
  );
$$;

REVOKE ALL ON FUNCTION private.is_feature_enabled(TEXT) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.build_transaction_result(
  p_transaction_id    UUID,
  p_idempotent_replay BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tx    public.inventory_transactions%ROWTYPE;
  v_items JSONB;
  v_item_count INTEGER;
  v_alloc_count INTEGER;
BEGIN
  SELECT *
  INTO v_tx
  FROM public.inventory_transactions AS t
  WHERE t.id = p_transaction_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      USING
        ERRCODE = 'P0002',
        MESSAGE = pg_catalog.format('Transaction %s not found.', p_transaction_id);
  END IF;

  SELECT
    COUNT(*)::int,
    COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'item_id', iti.id,
          'product_id', iti.product_id,
          'location_id', iti.location_id,
          'entered_quantity', iti.entered_quantity,
          'entered_unit_id', iti.entered_unit_id,
          'conversion_factor_snapshot', iti.conversion_factor_snapshot,
          'base_quantity', iti.base_quantity,
          'movement_direction', iti.movement_direction,
          'unit_cost', iti.unit_cost,
          'allocations', (
            SELECT COALESCE(
              pg_catalog.jsonb_agg(
                pg_catalog.jsonb_build_object(
                  'allocation_id', a.id,
                  'batch_id', a.batch_id,
                  'allocated_quantity', a.allocated_quantity,
                  'movement_id', sm.id,
                  'quantity_delta', sm.quantity_delta,
                  'unit_cost_snapshot', sm.unit_cost_snapshot,
                  'value_delta', sm.value_delta
                )
                ORDER BY a.created_at ASC, a.id ASC
              ),
              '[]'::jsonb
            )
            FROM public.inventory_transaction_item_allocations AS a
            JOIN public.stock_movements AS sm ON sm.allocation_id = a.id
            WHERE a.transaction_item_id = iti.id
          )
        )
        ORDER BY iti.created_at ASC, iti.id ASC
      ),
      '[]'::jsonb
    )
  INTO v_item_count, v_items
  FROM public.inventory_transaction_items AS iti
  WHERE iti.transaction_id = p_transaction_id;

  SELECT COUNT(*)::int
  INTO v_alloc_count
  FROM public.inventory_transaction_item_allocations AS a
  JOIN public.inventory_transaction_items AS iti ON iti.id = a.transaction_item_id
  WHERE iti.transaction_id = p_transaction_id;

  RETURN pg_catalog.jsonb_build_object(
    'transaction_id', v_tx.id,
    'transaction_number', v_tx.transaction_number,
    'transaction_type', v_tx.transaction_type,
    'posted_at', v_tx.posted_at,
    'idempotency_key', v_tx.idempotency_key,
    'idempotent_replay', p_idempotent_replay,
    'reversal_of_transaction_id', v_tx.reversal_of_transaction_id,
    'item_count', v_item_count,
    'allocation_count', v_alloc_count,
    'items', v_items
  );
END;
$$;

REVOKE ALL ON FUNCTION private.build_transaction_result(UUID, BOOLEAN) FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 3. Public RPC: public.rpc_set_feature_enabled
--    Master Spec B2, D3, E4, E9, K10
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_set_feature_enabled(
  p_feature_key TEXT,
  p_enabled     BOOLEAN,
  p_config      JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id       UUID;
  v_existing       public.feature_flags%ROWTYPE;
  v_updated        public.feature_flags%ROWTYPE;
  v_has_expiry_dep BOOLEAN;
  v_has_import_dep BOOLEAN;
  v_has_backup_dep BOOLEAN;
BEGIN
  v_actor_id := private.require_owner();
  PERFORM private.assert_not_in_maintenance();

  IF p_feature_key IS NULL OR p_feature_key NOT IN (
    'barcode_scanner',
    'expiry_tracking',
    'import_export',
    'backup_restore'
  ) THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = pg_catalog.format(
          'Unsupported V1 feature_key: %s. Only barcode_scanner, expiry_tracking, import_export, and backup_restore may be toggled.',
          COALESCE(p_feature_key, '<null>')
        );
  END IF;

  IF p_enabled IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'p_enabled must not be NULL.';
  END IF;

  IF p_config IS NOT NULL AND pg_catalog.jsonb_typeof(p_config) <> 'object' THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'p_config must be a JSON object when provided.';
  END IF;

  SELECT *
  INTO v_existing
  FROM public.feature_flags AS ff
  WHERE ff.feature_key = p_feature_key
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      USING
        ERRCODE = 'P0002',
        MESSAGE = pg_catalog.format('Feature flag %s is not seeded.', p_feature_key);
  END IF;

  -- Enforce disable dependencies (Master Spec B2 & J1)
  IF p_enabled = false THEN
    IF p_feature_key = 'expiry_tracking' THEN
      SELECT (
        EXISTS (
          SELECT 1
          FROM public.batch_inventory_balances AS bib
          WHERE bib.quantity_on_hand > 0
        )
        OR EXISTS (
          SELECT 1
          FROM public.inventory_balances AS ib
          JOIN public.products AS p ON p.id = ib.product_id
          WHERE p.tracks_expiry = true
            AND ib.quantity_on_hand > 0
        )
        OR EXISTS (
          SELECT 1
          FROM public.stock_counts AS sc
          JOIN public.stock_count_items AS sci ON sci.stock_count_id = sc.id
          JOIN public.products AS p ON p.id = sci.product_id
          WHERE sc.status IN ('draft', 'counting')
            AND p.tracks_expiry = true
        )
      )
      INTO v_has_expiry_dep;

      IF v_has_expiry_dep THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '23514',
            MESSAGE = 'Cannot disable expiry_tracking while expiry-tracked products have positive stock or open stock counts.';
      END IF;
    ELSIF p_feature_key = 'import_export' THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.import_jobs AS ij
        WHERE ij.status IN ('uploaded', 'staging', 'validated', 'processing')
      )
      INTO v_has_import_dep;

      IF v_has_import_dep THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '23514',
            MESSAGE = 'Cannot disable import_export while active import jobs are in progress.';
      END IF;
    ELSIF p_feature_key = 'backup_restore' THEN
      SELECT EXISTS (
        SELECT 1
        FROM private.restore_sessions AS rs
        WHERE rs.status IN ('created', 'staging', 'validated', 'committing')
      )
      INTO v_has_backup_dep;

      IF v_has_backup_dep THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '23514',
            MESSAGE = 'Cannot disable backup_restore while active restore sessions exist.';
      END IF;
    END IF;
  END IF;

  UPDATE public.feature_flags
  SET
    enabled    = p_enabled,
    config     = COALESCE(p_config, config),
    updated_by = v_actor_id
  WHERE feature_key = p_feature_key
  RETURNING * INTO v_updated;

  PERFORM private.write_audit_log(
    v_actor_id,
    'feature_flag_updated',
    'feature_flag',
    NULL,
    pg_catalog.jsonb_build_object(
      'feature_key', p_feature_key,
      'previous_enabled', v_existing.enabled,
      'enabled', v_updated.enabled,
      'config_updated', (p_config IS NOT NULL)
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'feature_key', v_updated.feature_key,
    'enabled', v_updated.enabled,
    'config', v_updated.config,
    'updated_at', v_updated.updated_at,
    'updated_by', v_updated.updated_by
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_set_feature_enabled(TEXT, BOOLEAN, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_set_feature_enabled(TEXT, BOOLEAN, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_set_feature_enabled(TEXT, BOOLEAN, JSONB) TO service_role;

-- -----------------------------------------------------------------------------
-- 4. Public RPC: public.rpc_reconcile_inventory_balance
--    Master Spec D5 & E4 — Read-only reconciliation (permitted during maintenance)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_reconcile_inventory_balance(
  p_product_id  UUID DEFAULT NULL,
  p_location_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_discrepancies       JSONB := '[]'::jsonb;
  v_checked_pairs       INTEGER := 0;
  v_checked_batches     INTEGER := 0;
  v_rec                 RECORD;
  v_expected_avg        NUMERIC(18,4);
  v_implied_val_diff    NUMERIC(20,4);
  v_avg_diff            NUMERIC(18,4);
BEGIN
  PERFORM private.require_owner();

  -- 1. Aggregate inventory_balances vs stock_movements ledger (quantity, value, average cost)
  FOR v_rec IN
    WITH ledger_agg AS (
      SELECT
        sm.product_id,
        sm.location_id,
        COALESCE(pg_catalog.sum(sm.quantity_delta), 0)::NUMERIC(18,4) AS ledger_qty,
        COALESCE(pg_catalog.sum(sm.value_delta), 0)::NUMERIC(20,4)    AS ledger_value
      FROM public.stock_movements AS sm
      WHERE (p_product_id IS NULL OR sm.product_id = p_product_id)
        AND (p_location_id IS NULL OR sm.location_id = p_location_id)
      GROUP BY sm.product_id, sm.location_id
    ),
    bal AS (
      SELECT
        ib.product_id,
        ib.location_id,
        ib.quantity_on_hand,
        ib.average_unit_cost,
        ib.total_value
      FROM public.inventory_balances AS ib
      WHERE (p_product_id IS NULL OR ib.product_id = p_product_id)
        AND (p_location_id IS NULL OR ib.location_id = p_location_id)
    )
    SELECT
      COALESCE(b.product_id, l.product_id)   AS product_id,
      COALESCE(b.location_id, l.location_id) AS location_id,
      (b.product_id IS NOT NULL)             AS has_balance_row,
      COALESCE(b.quantity_on_hand, 0)::NUMERIC(18,4)  AS recorded_qty,
      COALESCE(b.average_unit_cost, 0)::NUMERIC(18,4) AS recorded_avg,
      COALESCE(b.total_value, 0)::NUMERIC(20,4)       AS recorded_val,
      COALESCE(l.ledger_qty, 0)::NUMERIC(18,4)        AS ledger_qty,
      COALESCE(l.ledger_value, 0)::NUMERIC(20,4)      AS ledger_val
    FROM bal AS b
    FULL OUTER JOIN ledger_agg AS l
      ON l.product_id = b.product_id
     AND l.location_id = b.location_id
    ORDER BY 1, 2
  LOOP
    v_checked_pairs := v_checked_pairs + 1;

    IF NOT v_rec.has_balance_row AND (v_rec.ledger_qty <> 0 OR v_rec.ledger_val <> 0) THEN
      v_discrepancies := v_discrepancies || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'type', 'missing_inventory_balance_row',
          'product_id', v_rec.product_id,
          'location_id', v_rec.location_id,
          'ledger_quantity', v_rec.ledger_qty,
          'ledger_total_value', v_rec.ledger_val
        )
      );
      CONTINUE;
    END IF;

    IF v_rec.recorded_qty <> v_rec.ledger_qty THEN
      v_discrepancies := v_discrepancies || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'type', 'aggregate_quantity_mismatch',
          'product_id', v_rec.product_id,
          'location_id', v_rec.location_id,
          'recorded_quantity', v_rec.recorded_qty,
          'ledger_quantity', v_rec.ledger_qty
        )
      );
    END IF;

    IF v_rec.recorded_val <> v_rec.ledger_val THEN
      v_discrepancies := v_discrepancies || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'type', 'aggregate_value_mismatch',
          'product_id', v_rec.product_id,
          'location_id', v_rec.location_id,
          'recorded_total_value', v_rec.recorded_val,
          'ledger_total_value', v_rec.ledger_val
        )
      );
    END IF;

    IF v_rec.ledger_qty = 0 THEN
      IF v_rec.recorded_avg <> 0 OR v_rec.recorded_val <> 0 THEN
        v_discrepancies := v_discrepancies || pg_catalog.jsonb_build_array(
          pg_catalog.jsonb_build_object(
            'type', 'zero_balance_cost_mismatch',
            'product_id', v_rec.product_id,
            'location_id', v_rec.location_id,
            'recorded_average_unit_cost', v_rec.recorded_avg,
            'recorded_total_value', v_rec.recorded_val
          )
        );
      END IF;
    ELSE
      v_expected_avg     := pg_catalog.round(v_rec.ledger_val / v_rec.ledger_qty, 4);
      v_avg_diff         := pg_catalog.abs(v_rec.recorded_avg - v_expected_avg);
      v_implied_val_diff := pg_catalog.abs(
        pg_catalog.round(v_rec.recorded_qty * v_rec.recorded_avg, 4) - v_rec.recorded_val
      );

      IF v_avg_diff > 0.0001 AND v_implied_val_diff > GREATEST(0.01::numeric, v_rec.recorded_qty * 0.0001) THEN
        v_discrepancies := v_discrepancies || pg_catalog.jsonb_build_array(
          pg_catalog.jsonb_build_object(
            'type', 'average_unit_cost_mismatch',
            'product_id', v_rec.product_id,
            'location_id', v_rec.location_id,
            'recorded_average_unit_cost', v_rec.recorded_avg,
            'expected_average_unit_cost', v_expected_avg
          )
        );
      END IF;
    END IF;
  END LOOP;

  -- 2. Expiry-tracked aggregate balance vs sum of batch_inventory_balances
  FOR v_rec IN
    SELECT
      ib.product_id,
      ib.location_id,
      ib.quantity_on_hand AS aggregate_qty,
      COALESCE(
        (
          SELECT pg_catalog.sum(bib.quantity_on_hand)
          FROM public.batch_inventory_balances AS bib
          WHERE bib.product_id = ib.product_id
            AND bib.location_id = ib.location_id
        ),
        0
      )::NUMERIC(18,4) AS batch_sum_qty
    FROM public.inventory_balances AS ib
    JOIN public.products AS p ON p.id = ib.product_id
    WHERE p.tracks_expiry = true
      AND (p_product_id IS NULL OR ib.product_id = p_product_id)
      AND (p_location_id IS NULL OR ib.location_id = p_location_id)
    ORDER BY ib.product_id, ib.location_id
  LOOP
    IF v_rec.aggregate_qty <> v_rec.batch_sum_qty THEN
      v_discrepancies := v_discrepancies || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'type', 'expiry_aggregate_vs_batch_sum_mismatch',
          'product_id', v_rec.product_id,
          'location_id', v_rec.location_id,
          'aggregate_quantity', v_rec.aggregate_qty,
          'batch_sum_quantity', v_rec.batch_sum_qty
        )
      );
    END IF;
  END LOOP;

  -- 3. Per-batch balance vs batch stock_movements ledger
  FOR v_rec IN
    WITH batch_ledger AS (
      SELECT
        sm.product_id,
        sm.location_id,
        sm.batch_id,
        COALESCE(pg_catalog.sum(sm.quantity_delta), 0)::NUMERIC(18,4) AS ledger_qty
      FROM public.stock_movements AS sm
      WHERE sm.batch_id IS NOT NULL
        AND (p_product_id IS NULL OR sm.product_id = p_product_id)
        AND (p_location_id IS NULL OR sm.location_id = p_location_id)
      GROUP BY sm.product_id, sm.location_id, sm.batch_id
    ),
    batch_bal AS (
      SELECT
        bib.product_id,
        bib.location_id,
        bib.batch_id,
        bib.quantity_on_hand
      FROM public.batch_inventory_balances AS bib
      WHERE (p_product_id IS NULL OR bib.product_id = p_product_id)
        AND (p_location_id IS NULL OR bib.location_id = p_location_id)
    )
    SELECT
      COALESCE(b.product_id, l.product_id)   AS product_id,
      COALESCE(b.location_id, l.location_id) AS location_id,
      COALESCE(b.batch_id, l.batch_id)       AS batch_id,
      (b.batch_id IS NOT NULL)               AS has_batch_balance_row,
      COALESCE(b.quantity_on_hand, 0)::NUMERIC(18,4) AS recorded_qty,
      COALESCE(l.ledger_qty, 0)::NUMERIC(18,4)       AS ledger_qty
    FROM batch_bal AS b
    FULL OUTER JOIN batch_ledger AS l
      ON l.product_id = b.product_id
     AND l.location_id = b.location_id
     AND l.batch_id = b.batch_id
    ORDER BY 1, 2, 3
  LOOP
    v_checked_batches := v_checked_batches + 1;

    IF (NOT v_rec.has_batch_balance_row AND v_rec.ledger_qty <> 0)
       OR (v_rec.has_batch_balance_row AND v_rec.recorded_qty <> v_rec.ledger_qty) THEN
      v_discrepancies := v_discrepancies || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'type', 'batch_quantity_mismatch',
          'product_id', v_rec.product_id,
          'location_id', v_rec.location_id,
          'batch_id', v_rec.batch_id,
          'recorded_quantity', v_rec.recorded_qty,
          'ledger_quantity', v_rec.ledger_qty
        )
      );
    END IF;
  END LOOP;

  -- 4. Allocation-to-item and allocation-to-movement structural invariants
  FOR v_rec IN
    SELECT
      iti.id AS transaction_item_id,
      iti.transaction_id,
      iti.product_id,
      iti.location_id,
      iti.base_quantity,
      COALESCE(
        (
          SELECT pg_catalog.sum(a.allocated_quantity)
          FROM public.inventory_transaction_item_allocations AS a
          WHERE a.transaction_item_id = iti.id
        ),
        0
      )::NUMERIC(18,4) AS alloc_sum
    FROM public.inventory_transaction_items AS iti
    WHERE (p_product_id IS NULL OR iti.product_id = p_product_id)
      AND (p_location_id IS NULL OR iti.location_id = p_location_id)
  LOOP
    IF v_rec.alloc_sum <> v_rec.base_quantity THEN
      v_discrepancies := v_discrepancies || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'type', 'allocation_sum_mismatch',
          'transaction_id', v_rec.transaction_id,
          'transaction_item_id', v_rec.transaction_item_id,
          'product_id', v_rec.product_id,
          'location_id', v_rec.location_id,
          'base_quantity', v_rec.base_quantity,
          'allocation_sum', v_rec.alloc_sum
        )
      );
    END IF;
  END LOOP;

  FOR v_rec IN
    SELECT
      a.id AS allocation_id,
      iti.transaction_id,
      iti.product_id,
      iti.location_id
    FROM public.inventory_transaction_item_allocations AS a
    JOIN public.inventory_transaction_items AS iti ON iti.id = a.transaction_item_id
    LEFT JOIN public.stock_movements AS sm ON sm.allocation_id = a.id
    WHERE sm.id IS NULL
      AND (p_product_id IS NULL OR iti.product_id = p_product_id)
      AND (p_location_id IS NULL OR iti.location_id = p_location_id)
  LOOP
    v_discrepancies := v_discrepancies || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'type', 'allocation_missing_movement',
        'allocation_id', v_rec.allocation_id,
        'transaction_id', v_rec.transaction_id,
        'product_id', v_rec.product_id,
        'location_id', v_rec.location_id
      )
    );
  END LOOP;

  -- 5. Reversal exact-inverse invariant: every reversal transaction's movements must
  --    exactly invert the original transaction's product/location/batch quantities,
  --    values, and unit_cost_snapshots.
  FOR v_rec IN
    WITH rev_pairs AS (
      SELECT
        rev_tx.id AS reversal_transaction_id,
        rev_tx.reversal_of_transaction_id AS original_transaction_id
      FROM public.inventory_transactions AS rev_tx
      WHERE rev_tx.transaction_type = 'reversal'
        AND rev_tx.reversal_of_transaction_id IS NOT NULL
    ),
    orig_groups AS (
      SELECT
        rp.reversal_transaction_id,
        rp.original_transaction_id,
        sm.product_id,
        sm.location_id,
        sm.batch_id,
        COUNT(*)::int AS mv_count,
        COALESCE(pg_catalog.sum(sm.quantity_delta), 0)::NUMERIC(18,4) AS qty_sum,
        COALESCE(pg_catalog.sum(sm.value_delta), 0)::NUMERIC(20,4)    AS val_sum,
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'quantity_delta', sm.quantity_delta,
            'value_delta', sm.value_delta,
            'unit_cost_snapshot', sm.unit_cost_snapshot
          )
          ORDER BY sm.quantity_delta ASC, sm.value_delta ASC, sm.unit_cost_snapshot ASC
        ) AS movement_signature
      FROM rev_pairs AS rp
      JOIN public.stock_movements AS sm ON sm.transaction_id = rp.original_transaction_id
      WHERE (p_product_id IS NULL OR sm.product_id = p_product_id)
        AND (p_location_id IS NULL OR sm.location_id = p_location_id)
      GROUP BY rp.reversal_transaction_id, rp.original_transaction_id, sm.product_id, sm.location_id, sm.batch_id
    ),
    rev_groups AS (
      SELECT
        rp.reversal_transaction_id,
        rp.original_transaction_id,
        sm.product_id,
        sm.location_id,
        sm.batch_id,
        COUNT(*)::int AS mv_count,
        COALESCE(pg_catalog.sum(sm.quantity_delta), 0)::NUMERIC(18,4) AS qty_sum,
        COALESCE(pg_catalog.sum(sm.value_delta), 0)::NUMERIC(20,4)    AS val_sum,
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'quantity_delta', -sm.quantity_delta,
            'value_delta', -sm.value_delta,
            'unit_cost_snapshot', sm.unit_cost_snapshot
          )
          ORDER BY (-sm.quantity_delta) ASC, (-sm.value_delta) ASC, sm.unit_cost_snapshot ASC
        ) AS inverted_signature
      FROM rev_pairs AS rp
      JOIN public.stock_movements AS sm ON sm.transaction_id = rp.reversal_transaction_id
      WHERE (p_product_id IS NULL OR sm.product_id = p_product_id)
        AND (p_location_id IS NULL OR sm.location_id = p_location_id)
      GROUP BY rp.reversal_transaction_id, rp.original_transaction_id, sm.product_id, sm.location_id, sm.batch_id
    )
    SELECT
      COALESCE(o.reversal_transaction_id, r.reversal_transaction_id) AS reversal_transaction_id,
      COALESCE(o.original_transaction_id, r.original_transaction_id) AS original_transaction_id,
      COALESCE(o.product_id, r.product_id)   AS product_id,
      COALESCE(o.location_id, r.location_id) AS location_id,
      COALESCE(o.batch_id, r.batch_id)       AS batch_id,
      COALESCE(o.qty_sum, 0)::NUMERIC(18,4)  AS original_quantity_sum,
      COALESCE(r.qty_sum, 0)::NUMERIC(18,4)  AS reversal_quantity_sum,
      COALESCE(o.val_sum, 0)::NUMERIC(20,4)  AS original_value_sum,
      COALESCE(r.val_sum, 0)::NUMERIC(20,4)  AS reversal_value_sum
    FROM orig_groups AS o
    FULL OUTER JOIN rev_groups AS r
      ON r.reversal_transaction_id = o.reversal_transaction_id
     AND r.product_id = o.product_id
     AND r.location_id = o.location_id
     AND r.batch_id IS NOT DISTINCT FROM o.batch_id
    WHERE o.reversal_transaction_id IS NULL
       OR r.reversal_transaction_id IS NULL
       OR o.mv_count <> r.mv_count
       OR (o.qty_sum + r.qty_sum) <> 0
       OR (o.val_sum + r.val_sum) <> 0
       OR o.movement_signature IS DISTINCT FROM r.inverted_signature
    ORDER BY 1, 3, 4, 5 NULLS FIRST
  LOOP
    v_discrepancies := v_discrepancies || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'type', 'reversal_exact_inverse_mismatch',
        'reversal_transaction_id', v_rec.reversal_transaction_id,
        'original_transaction_id', v_rec.original_transaction_id,
        'product_id', v_rec.product_id,
        'location_id', v_rec.location_id,
        'batch_id', v_rec.batch_id,
        'original_quantity_sum', v_rec.original_quantity_sum,
        'reversal_quantity_sum', v_rec.reversal_quantity_sum,
        'original_value_sum', v_rec.original_value_sum,
        'reversal_value_sum', v_rec.reversal_value_sum
      )
    );
  END LOOP;

  RETURN pg_catalog.jsonb_build_object(
    'is_consistent', (pg_catalog.jsonb_array_length(v_discrepancies) = 0),
    'checked_at', pg_catalog.now(),
    'filters', pg_catalog.jsonb_build_object(
      'product_id', p_product_id,
      'location_id', p_location_id
    ),
    'checked_balance_pairs', v_checked_pairs,
    'checked_batch_rows', v_checked_batches,
    'discrepancy_count', pg_catalog.jsonb_array_length(v_discrepancies),
    'discrepancies', v_discrepancies
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_reconcile_inventory_balance(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_reconcile_inventory_balance(UUID, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_reconcile_inventory_balance(UUID, UUID) TO service_role;
