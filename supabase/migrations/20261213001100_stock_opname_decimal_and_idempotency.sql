-- =============================================================================
-- Migration 001100: Stock Opname Decimal Enforcement & Zero-Variance Idempotency
-- Forward-only M3 hardening patch (M1/M2 migrations untouched):
--   1. Adds post_idempotency_key & post_request_hash to public.stock_counts so
--      zero-variance stock counts (posted_transaction_id IS NULL) support exact
--      idempotent retries after lost network responses.
--   2. Adds trigger trg_stock_count_items_validate_decimal enforcing units.allows_decimal
--      on stock_count_items.counted_quantity.
--   3. Updates public.rpc_post_stock_count to enforce units.allows_decimal and
--      perform full idempotency tracking/replay across both zero-variance and
--      variance-producing stock opname postings.
-- =============================================================================

-- 1. Add idempotency metadata columns to public.stock_counts (upgrade-safe;
--    intentionally leaves previously posted/cancelled stock_counts rows untouched
--    so M1 immutability trigger trg_stock_counts_protect_final is never bypassed.
--    Legacy posted variance stock counts remain safely replayable via branch 3b
--    using inventory_transactions.idempotency_key.)
ALTER TABLE public.stock_counts
  ADD COLUMN post_idempotency_key UUID,
  ADD COLUMN post_request_hash    TEXT;

-- Ensure draft/counting/cancelled stock counts can never set post_idempotency_key directly;
-- legacy posted rows created before 001100 validly retain NULL post_idempotency_key.
ALTER TABLE public.stock_counts
  ADD CONSTRAINT chk_stock_counts_post_idempotency_status CHECK (
    (status = 'posted')
    OR (post_idempotency_key IS NULL AND post_request_hash IS NULL)
  );

CREATE UNIQUE INDEX uq_stock_counts_post_idempotency_key
  ON public.stock_counts (post_idempotency_key)
  WHERE post_idempotency_key IS NOT NULL;

COMMENT ON COLUMN public.stock_counts.post_idempotency_key IS
  'Idempotency UUID recorded atomically by rpc_post_stock_count (including zero-variance postings).';

COMMENT ON COLUMN public.stock_counts.post_request_hash IS
  'Canonical SHA-256 request payload hash for idempotent replay verification of rpc_post_stock_count.';

-- 2. Trigger enforcing units.allows_decimal on stock_count_items.counted_quantity
CREATE OR REPLACE FUNCTION private.validate_stock_count_item_decimal()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_unit RECORD;
BEGIN
  IF NEW.counted_quantity IS NOT NULL THEN
    SELECT u.allows_decimal, u.code, p.sku
      INTO v_unit
    FROM public.products AS p
    JOIN public.units AS u ON u.id = p.base_unit_id
    WHERE p.id = NEW.product_id;

    IF FOUND
       AND NOT v_unit.allows_decimal
       AND NEW.counted_quantity <> pg_catalog.trunc(NEW.counted_quantity) THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '22023',
          MESSAGE = pg_catalog.format(
            'Unit %s for product %s does not allow decimal counted_quantity.',
            v_unit.code,
            v_unit.sku
          );
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.validate_stock_count_item_decimal() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_stock_count_items_validate_decimal
  BEFORE INSERT OR UPDATE OF counted_quantity
  ON public.stock_count_items
  FOR EACH ROW
  EXECUTE FUNCTION private.validate_stock_count_item_decimal();

-- 3. Hardened public.rpc_post_stock_count preserving all M2 ledger/opname invariants
CREATE OR REPLACE FUNCTION public.rpc_post_stock_count(
  p_stock_count_id  UUID,
  p_idempotency_key UUID,
  p_notes           TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id          UUID;
  v_request_hash      TEXT;
  v_existing_count    public.stock_counts%ROWTYPE;
  v_existing_tx_id    UUID;
  v_existing_hash     TEXT;
  v_count             public.stock_counts%ROWTYPE;
  v_item_count        INTEGER;
  v_uncounted_count   INTEGER;
  v_has_expiry_items  BOOLEAN;
  v_stale_items       JSONB := '[]'::jsonb;
  v_variance_count    INTEGER := 0;
  v_replay_variances  INTEGER := 0;
  v_item              RECORD;
  v_bal               RECORD;
  v_batch_bal         RECORD;
  v_tx_id             UUID := NULL;
  v_tx_number         TEXT := NULL;
  v_tx_item_id        UUID;
  v_alloc_id          UUID;
  v_direction         SMALLINT;
  v_abs_qty           NUMERIC(18,4);
  v_unit_cost         NUMERIC(18,4);
  v_new_qty           NUMERIC(18,4);
  v_new_val           NUMERIC(20,4);
  v_new_avg           NUMERIC(18,4);
  v_val_delta         NUMERIC(20,4);
BEGIN
  v_actor_id := private.require_owner();
  PERFORM private.assert_not_in_maintenance();

  IF p_stock_count_id IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'stock_count_id is required.';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'idempotency_key is required.';
  END IF;

  v_request_hash := private.compute_request_hash(
    pg_catalog.jsonb_build_object(
      'stock_count_id', p_stock_count_id,
      'notes', p_notes
    )
  );

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('stockwise:idempotency:' || p_idempotency_key::text, 0)
  );

  -- 3a. Idempotent replay check on stock_counts (covers BOTH zero-variance and variance postings)
  SELECT *
  INTO v_existing_count
  FROM public.stock_counts AS sc
  WHERE sc.post_idempotency_key = p_idempotency_key;

  IF FOUND THEN
    IF v_existing_count.id = p_stock_count_id
       AND (
         v_existing_count.post_request_hash IS NULL
         OR v_existing_count.post_request_hash = v_request_hash
       ) THEN
      SELECT COUNT(*) FILTER (WHERE sci.variance_quantity <> 0)::int
      INTO v_replay_variances
      FROM public.stock_count_items AS sci
      WHERE sci.stock_count_id = v_existing_count.id;

      RETURN pg_catalog.jsonb_build_object(
        'stock_count_id', v_existing_count.id,
        'count_number', v_existing_count.count_number,
        'status', v_existing_count.status,
        'variance_item_count', v_replay_variances,
        'posted_transaction_id', v_existing_count.posted_transaction_id,
        'idempotent_replay', true,
        'transaction', CASE
          WHEN v_existing_count.posted_transaction_id IS NOT NULL
            THEN private.build_transaction_result(v_existing_count.posted_transaction_id, true)
          ELSE NULL
        END
      );
    END IF;

    RAISE EXCEPTION
      USING
        ERRCODE = '23505',
        MESSAGE = 'Idempotency key has already been used with a different stock count payload.';
  END IF;

  -- 3b. Cross-table idempotency guard against inventory_transactions
  --     Also handles safe idempotent replay for legacy M2 posted stock counts
  --     whose post_idempotency_key is NULL.
  SELECT t.id, t.request_hash
  INTO v_existing_tx_id, v_existing_hash
  FROM public.inventory_transactions AS t
  WHERE t.idempotency_key = p_idempotency_key;

  IF v_existing_tx_id IS NOT NULL THEN
    IF v_existing_hash = v_request_hash THEN
      SELECT *
      INTO v_count
      FROM public.stock_counts AS sc
      WHERE sc.id = p_stock_count_id;

      IF FOUND AND v_count.posted_transaction_id = v_existing_tx_id THEN
        SELECT COUNT(*) FILTER (WHERE sci.variance_quantity <> 0)::int
        INTO v_replay_variances
        FROM public.stock_count_items AS sci
        WHERE sci.stock_count_id = p_stock_count_id;

        RETURN pg_catalog.jsonb_build_object(
          'stock_count_id', p_stock_count_id,
          'count_number', v_count.count_number,
          'status', v_count.status,
          'variance_item_count', v_replay_variances,
          'posted_transaction_id', v_existing_tx_id,
          'idempotent_replay', true,
          'transaction', private.build_transaction_result(v_existing_tx_id, true)
        );
      END IF;
    END IF;

    RAISE EXCEPTION
      USING
        ERRCODE = '23505',
        MESSAGE = 'Idempotency key has already been used with a different stock count payload.';
  END IF;

  -- Lock stock count header
  SELECT *
  INTO v_count
  FROM public.stock_counts AS sc
  WHERE sc.id = p_stock_count_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      USING
        ERRCODE = 'P0002',
        MESSAGE = pg_catalog.format('Stock count %s does not exist.', p_stock_count_id);
  END IF;

  IF v_count.status NOT IN ('draft', 'counting') THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = pg_catalog.format(
          'Stock count %s has status %s and cannot be posted.',
          v_count.count_number,
          v_count.status
        );
  END IF;

  SELECT
    COUNT(*)::int,
    COUNT(*) FILTER (WHERE sci.counted_quantity IS NULL)::int,
    COALESCE(bool_or(p.tracks_expiry), false)
  INTO v_item_count, v_uncounted_count, v_has_expiry_items
  FROM public.stock_count_items AS sci
  JOIN public.products AS p ON p.id = sci.product_id
  WHERE sci.stock_count_id = p_stock_count_id;

  IF v_item_count = 0 THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = pg_catalog.format('Stock count %s has no items to post.', v_count.count_number);
  END IF;

  IF v_uncounted_count > 0 THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = pg_catalog.format(
          'Stock count %s has %s uncounted item(s); enter physical counts before posting.',
          v_count.count_number,
          v_uncounted_count
        );
  END IF;

  IF v_has_expiry_items AND NOT private.is_feature_enabled('expiry_tracking') THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'Feature expiry_tracking must be enabled to post stock counts containing expiry-tracked products.';
  END IF;

  -- Enforce units.allows_decimal for every counted item before touching balances
  FOR v_item IN
    SELECT
      sci.counted_quantity,
      p.sku,
      u.code AS unit_code,
      u.allows_decimal
    FROM public.stock_count_items AS sci
    JOIN public.products AS p ON p.id = sci.product_id
    JOIN public.units AS u ON u.id = p.base_unit_id
    WHERE sci.stock_count_id = p_stock_count_id
    ORDER BY sci.product_id ASC, sci.batch_id ASC NULLS FIRST
  LOOP
    IF NOT v_item.allows_decimal
       AND v_item.counted_quantity <> pg_catalog.trunc(v_item.counted_quantity) THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '22023',
          MESSAGE = pg_catalog.format(
            'Unit %s for product %s does not allow decimal counted_quantity.',
            v_item.unit_code,
            v_item.sku
          );
    END IF;
  END LOOP;

  -- Ensure & lock all relevant aggregate and batch balances in deterministic order
  INSERT INTO public.inventory_balances (product_id, location_id)
  SELECT DISTINCT sci.product_id, v_count.location_id
  FROM public.stock_count_items AS sci
  WHERE sci.stock_count_id = p_stock_count_id
  ORDER BY sci.product_id ASC
  ON CONFLICT (product_id, location_id) DO NOTHING;

  PERFORM 1
  FROM public.inventory_balances AS ib
  WHERE ib.location_id = v_count.location_id
    AND ib.product_id IN (
      SELECT DISTINCT sci.product_id
      FROM public.stock_count_items AS sci
      WHERE sci.stock_count_id = p_stock_count_id
    )
  ORDER BY ib.product_id ASC, ib.location_id ASC
  FOR UPDATE;

  INSERT INTO public.batch_inventory_balances (product_id, location_id, batch_id)
  SELECT DISTINCT sci.product_id, v_count.location_id, sci.batch_id
  FROM public.stock_count_items AS sci
  WHERE sci.stock_count_id = p_stock_count_id
    AND sci.batch_id IS NOT NULL
  ORDER BY sci.product_id ASC, sci.batch_id ASC
  ON CONFLICT (product_id, location_id, batch_id) DO NOTHING;

  PERFORM 1
  FROM public.batch_inventory_balances AS bib
  WHERE bib.location_id = v_count.location_id
    AND (bib.product_id, bib.batch_id) IN (
      SELECT DISTINCT sci.product_id, sci.batch_id
      FROM public.stock_count_items AS sci
      WHERE sci.stock_count_id = p_stock_count_id
        AND sci.batch_id IS NOT NULL
    )
  ORDER BY bib.product_id ASC, bib.location_id ASC, bib.batch_id ASC
  FOR UPDATE;

  -- Verify balance_version_snapshot on every item (Master Spec E7)
  FOR v_item IN
    SELECT
      sci.id,
      sci.product_id,
      sci.batch_id,
      sci.balance_version_snapshot,
      sci.variance_quantity,
      p.sku
    FROM public.stock_count_items AS sci
    JOIN public.products AS p ON p.id = sci.product_id
    WHERE sci.stock_count_id = p_stock_count_id
    ORDER BY sci.product_id ASC, sci.batch_id ASC NULLS FIRST
  LOOP
    IF v_item.batch_id IS NULL THEN
      SELECT ib.version
      INTO v_bal
      FROM public.inventory_balances AS ib
      WHERE ib.product_id = v_item.product_id
        AND ib.location_id = v_count.location_id;

      IF v_bal.version <> v_item.balance_version_snapshot THEN
        v_stale_items := v_stale_items || pg_catalog.jsonb_build_array(
          pg_catalog.jsonb_build_object(
            'stock_count_item_id', v_item.id,
            'product_id', v_item.product_id,
            'sku', v_item.sku,
            'batch_id', NULL,
            'expected_version', v_item.balance_version_snapshot,
            'current_version', v_bal.version
          )
        );
      END IF;
    ELSE
      SELECT bib.version
      INTO v_batch_bal
      FROM public.batch_inventory_balances AS bib
      WHERE bib.product_id = v_item.product_id
        AND bib.location_id = v_count.location_id
        AND bib.batch_id = v_item.batch_id;

      IF v_batch_bal.version <> v_item.balance_version_snapshot THEN
        v_stale_items := v_stale_items || pg_catalog.jsonb_build_array(
          pg_catalog.jsonb_build_object(
            'stock_count_item_id', v_item.id,
            'product_id', v_item.product_id,
            'sku', v_item.sku,
            'batch_id', v_item.batch_id,
            'expected_version', v_item.balance_version_snapshot,
            'current_version', v_batch_bal.version
          )
        );
      END IF;
    END IF;

    IF v_item.variance_quantity <> 0 THEN
      v_variance_count := v_variance_count + 1;
    END IF;
  END LOOP;

  IF pg_catalog.jsonb_array_length(v_stale_items) > 0 THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '40001',
        MESSAGE = pg_catalog.format(
          'Stock count %s cannot be posted because %s item(s) changed since snapshot; recount affected items.',
          v_count.count_number,
          pg_catalog.jsonb_array_length(v_stale_items)
        ),
        DETAIL = v_stale_items::text;
  END IF;

  -- Post adjustment transaction only if at least one item has non-zero variance
  IF v_variance_count > 0 THEN
    v_tx_number := private.next_transaction_number('stock_count_adjustment');

    INSERT INTO public.inventory_transactions (
      transaction_number,
      transaction_type,
      reference_number,
      reason_code,
      notes,
      created_by,
      posted_by,
      idempotency_key,
      request_hash
    )
    VALUES (
      v_tx_number,
      'stock_count_adjustment',
      v_count.count_number,
      'stock_count_variance',
      COALESCE(p_notes, v_count.notes),
      v_actor_id,
      v_actor_id,
      p_idempotency_key,
      v_request_hash
    )
    RETURNING id INTO v_tx_id;

    FOR v_item IN
      SELECT
        sci.id,
        sci.product_id,
        sci.batch_id,
        sci.variance_quantity,
        sci.notes,
        p.sku,
        p.base_unit_id,
        p.purchase_price
      FROM public.stock_count_items AS sci
      JOIN public.products AS p ON p.id = sci.product_id
      WHERE sci.stock_count_id = p_stock_count_id
        AND sci.variance_quantity <> 0
      ORDER BY sci.product_id ASC, sci.batch_id ASC NULLS FIRST
    LOOP
      v_direction := CASE WHEN v_item.variance_quantity > 0 THEN 1 ELSE -1 END;
      v_abs_qty   := pg_catalog.abs(v_item.variance_quantity);

      SELECT ib.quantity_on_hand, ib.average_unit_cost, ib.total_value
      INTO v_bal
      FROM public.inventory_balances AS ib
      WHERE ib.product_id = v_item.product_id
        AND ib.location_id = v_count.location_id;

      IF v_direction = 1 THEN
        v_unit_cost := CASE
          WHEN v_bal.average_unit_cost > 0 THEN v_bal.average_unit_cost
          WHEN v_item.purchase_price > 0   THEN v_item.purchase_price
          ELSE 0
        END;

        v_val_delta := pg_catalog.round(v_abs_qty * v_unit_cost, 4);
        v_new_qty   := v_bal.quantity_on_hand + v_abs_qty;
        v_new_val   := pg_catalog.round(v_bal.total_value + v_val_delta, 4);
        v_new_avg   := pg_catalog.round(v_new_val / v_new_qty, 4);
      ELSE
        IF v_bal.quantity_on_hand < v_abs_qty THEN
          RAISE EXCEPTION
            USING
              ERRCODE = '23514',
              MESSAGE = pg_catalog.format(
                'Stock count negative variance exceeds current aggregate balance for product %s.',
                v_item.sku
              );
        END IF;

        IF v_item.batch_id IS NOT NULL THEN
          SELECT bib.quantity_on_hand
          INTO v_batch_bal
          FROM public.batch_inventory_balances AS bib
          WHERE bib.product_id = v_item.product_id
            AND bib.location_id = v_count.location_id
            AND bib.batch_id = v_item.batch_id;

          IF v_batch_bal.quantity_on_hand < v_abs_qty THEN
            RAISE EXCEPTION
              USING
                ERRCODE = '23514',
                MESSAGE = pg_catalog.format(
                  'Stock count negative variance exceeds current batch balance for product %s.',
                  v_item.sku
                );
          END IF;
        END IF;

        v_unit_cost := v_bal.average_unit_cost;
        v_new_qty   := v_bal.quantity_on_hand - v_abs_qty;

        IF v_new_qty = 0 THEN
          v_val_delta := -v_bal.total_value;
          v_new_val   := 0;
          v_new_avg   := 0;
        ELSE
          v_val_delta := -LEAST(v_bal.total_value, pg_catalog.round(v_abs_qty * v_unit_cost, 4));
          v_new_val   := pg_catalog.round(v_bal.total_value + v_val_delta, 4);
          v_new_avg   := v_bal.average_unit_cost;
        END IF;
      END IF;

      INSERT INTO public.inventory_transaction_items (
        transaction_id,
        product_id,
        location_id,
        entered_quantity,
        entered_unit_id,
        conversion_factor_snapshot,
        base_quantity,
        movement_direction,
        unit_cost,
        notes
      )
      VALUES (
        v_tx_id,
        v_item.product_id,
        v_count.location_id,
        v_abs_qty,
        v_item.base_unit_id,
        1.000000,
        v_abs_qty,
        v_direction,
        v_unit_cost,
        v_item.notes
      )
      RETURNING id INTO v_tx_item_id;

      INSERT INTO public.inventory_transaction_item_allocations (
        transaction_item_id,
        batch_id,
        allocated_quantity
      )
      VALUES (v_tx_item_id, v_item.batch_id, v_abs_qty)
      RETURNING id INTO v_alloc_id;

      INSERT INTO public.stock_movements (
        allocation_id,
        transaction_id,
        product_id,
        location_id,
        batch_id,
        quantity_delta,
        unit_cost_snapshot,
        value_delta
      )
      VALUES (
        v_alloc_id,
        v_tx_id,
        v_item.product_id,
        v_count.location_id,
        v_item.batch_id,
        v_item.variance_quantity,
        v_unit_cost,
        v_val_delta
      );

      UPDATE public.inventory_balances
      SET
        quantity_on_hand  = v_new_qty,
        average_unit_cost = v_new_avg,
        total_value       = v_new_val,
        version           = version + 1
      WHERE product_id = v_item.product_id
        AND location_id = v_count.location_id;

      IF v_item.batch_id IS NOT NULL THEN
        UPDATE public.batch_inventory_balances
        SET
          quantity_on_hand = quantity_on_hand + v_item.variance_quantity,
          version          = version + 1
        WHERE product_id = v_item.product_id
          AND location_id = v_count.location_id
          AND batch_id = v_item.batch_id;
      END IF;
    END LOOP;
  END IF;

  -- Mark stock count as posted (becomes immutable via trg_stock_counts_protect_final)
  UPDATE public.stock_counts
  SET
    status                = 'posted',
    posted_by             = v_actor_id,
    completed_at          = pg_catalog.now(),
    posted_transaction_id = v_tx_id,
    post_idempotency_key  = p_idempotency_key,
    post_request_hash     = v_request_hash,
    notes                 = COALESCE(p_notes, notes)
  WHERE id = p_stock_count_id;

  PERFORM private.write_audit_log(
    v_actor_id,
    'stock_count_posted',
    'stock_count',
    p_stock_count_id,
    pg_catalog.jsonb_build_object(
      'count_number', v_count.count_number,
      'location_id', v_count.location_id,
      'item_count', v_item_count,
      'variance_item_count', v_variance_count,
      'posted_transaction_id', v_tx_id,
      'posted_transaction_number', v_tx_number
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'stock_count_id', p_stock_count_id,
    'count_number', v_count.count_number,
    'status', 'posted',
    'variance_item_count', v_variance_count,
    'posted_transaction_id', v_tx_id,
    'idempotent_replay', false,
    'transaction', CASE
      WHEN v_tx_id IS NOT NULL THEN private.build_transaction_result(v_tx_id, false)
      ELSE NULL
    END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_post_stock_count(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_post_stock_count(UUID, UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_post_stock_count(UUID, UUID, TEXT) TO service_role;
