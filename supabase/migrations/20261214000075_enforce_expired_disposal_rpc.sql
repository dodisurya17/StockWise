-- =============================================================================
-- Migration 20261214000075: Enforce Strict Expired Disposal Rules in Inventory RPC
-- StockWise Milestone 4 — Phase 2 (Expiry Alerts Remediation)
--
-- Forward-only hardening of public.rpc_create_and_post_inventory_transaction:
--   1. Reject reason_code = 'expired' for any transaction_type other than 'stock_out'.
--   2. When transaction_type = 'stock_out' AND reason_code = 'expired', validate
--      BEFORE any transaction header, ledger, or balance mutation that every item:
--        - references an expiry-tracked product (tracks_expiry = true),
--        - has expiry_tracking feature enabled,
--        - specifies a non-NULL explicit batch_id belonging to that product/location,
--        - references a strictly expired batch (expiry_date < business_today;
--          rejects future and current-day batches),
--        - has sufficient batch balance for the requested quantity.
--   3. Preserve ordinary Stock Out restrictions (expired batches remain blocked),
--      FEFO allocation, weighted-average valuation, idempotent replay, SECURITY DEFINER,
--      empty search_path, Owner authorization, maintenance gate, and exact grants.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.rpc_create_and_post_inventory_transaction(
  p_transaction_type TEXT,
  p_idempotency_key  UUID,
  p_items            JSONB,
  p_location_id      UUID DEFAULT NULL,
  p_supplier_id      UUID DEFAULT NULL,
  p_reference_number TEXT DEFAULT NULL,
  p_reason_code      TEXT DEFAULT NULL,
  p_notes            TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id         UUID;
  v_location_id      UUID;
  v_business_today   DATE;
  v_request_hash     TEXT;
  v_existing_tx_id   UUID;
  v_existing_hash    TEXT;
  v_tx_id            UUID;
  v_tx_number        TEXT;
  v_product_ids      UUID[];
  v_item_json        JSONB;
  v_item_idx         INTEGER := 0;
  v_product          RECORD;
  v_entered_unit_id  UUID;
  v_entered_unit     RECORD;
  v_entered_qty      NUMERIC(18,4);
  v_conv_factor      NUMERIC(18,6);
  v_base_qty         NUMERIC(18,4);
  v_direction        SMALLINT;
  v_unit_cost_raw    NUMERIC(18,4);
  v_unit_cost        NUMERIC(18,4);
  v_item_notes       TEXT;
  v_batch_id         UUID;
  v_batch_number     TEXT;
  v_expiry_date      DATE;
  v_mfg_date         DATE;
  v_existing_batch   RECORD;
  v_bal              RECORD;
  v_new_qty          NUMERIC(18,4);
  v_new_val          NUMERIC(20,4);
  v_new_avg          NUMERIC(18,4);
  v_in_val           NUMERIC(20,4);
  v_total_out_val    NUMERIC(20,4);
  v_tx_item_id       UUID;
  v_alloc_id         UUID;
  v_allow_expired    BOOLEAN;
  v_batch_rec        RECORD;
  v_remaining_qty    NUMERIC(18,4);
  v_remaining_val    NUMERIC(20,4);
  v_take_qty         NUMERIC(18,4);
  v_alloc_val        NUMERIC(20,4);
  v_dup_opening      BOOLEAN;
BEGIN
  -- 1. Authorization & maintenance gate
  v_actor_id := private.require_owner();
  PERFORM private.assert_not_in_maintenance();

  -- 2. Input validation
  IF p_transaction_type IS NULL OR p_transaction_type NOT IN (
    'opening_stock',
    'stock_in',
    'stock_out',
    'adjustment'
  ) THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = pg_catalog.format(
          'Invalid transaction_type for direct posting: %s.',
          COALESCE(p_transaction_type, '<null>')
        );
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'idempotency_key is required.';
  END IF;

  IF p_items IS NULL
     OR pg_catalog.jsonb_typeof(p_items) <> 'array'
     OR pg_catalog.jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'items must be a non-empty JSON array.';
  END IF;

  -- Strictly restrict reason_code='expired' to stock_out transactions
  IF COALESCE(p_reason_code, '') = 'expired' AND p_transaction_type <> 'stock_out' THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = pg_catalog.format(
          'reason_code=expired is only permitted for stock_out transactions (received %s).',
          p_transaction_type
        );
  END IF;

  IF p_transaction_type = 'stock_out' AND (
    p_reason_code IS NULL
    OR p_reason_code NOT IN ('sale', 'internal_usage', 'damaged', 'expired', 'lost', 'other')
  ) THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'A valid stock_out reason_code is required (sale, internal_usage, damaged, expired, lost, other).';
  END IF;

  IF p_transaction_type = 'adjustment' AND (
    p_reason_code IS NULL OR pg_catalog.btrim(p_reason_code) = ''
    OR p_notes IS NULL OR pg_catalog.btrim(p_notes) = ''
  ) THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'Both reason_code and notes are mandatory for adjustment transactions.';
  END IF;

  v_location_id := private.resolve_active_location(p_location_id);

  IF p_supplier_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.suppliers AS s WHERE s.id = p_supplier_id
  ) THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23503',
        MESSAGE = pg_catalog.format('Referenced supplier %s does not exist.', p_supplier_id);
  END IF;

  -- 3. Canonical payload hash & transaction-scoped idempotency lock
  v_request_hash := private.compute_request_hash(
    pg_catalog.jsonb_build_object(
      'transaction_type', p_transaction_type,
      'location_id', v_location_id,
      'supplier_id', p_supplier_id,
      'reference_number', p_reference_number,
      'reason_code', p_reason_code,
      'notes', p_notes,
      'items', p_items
    )
  );

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('stockwise:idempotency:' || p_idempotency_key::text, 0)
  );

  SELECT t.id, t.request_hash
  INTO v_existing_tx_id, v_existing_hash
  FROM public.inventory_transactions AS t
  WHERE t.idempotency_key = p_idempotency_key;

  IF v_existing_tx_id IS NOT NULL THEN
    IF v_existing_hash = v_request_hash THEN
      RETURN private.build_transaction_result(v_existing_tx_id, true);
    END IF;

    RAISE EXCEPTION
      USING
        ERRCODE = '23505',
        MESSAGE = 'Idempotency key has already been used with a different request payload.';
  END IF;

  -- 4. Collect distinct product_ids and verify existence before locking/mutating
  SELECT pg_catalog.array_agg(DISTINCT (elem->>'product_id')::uuid ORDER BY (elem->>'product_id')::uuid)
  INTO v_product_ids
  FROM pg_catalog.jsonb_array_elements(p_items) AS elem;

  IF v_product_ids IS NULL OR pg_catalog.cardinality(v_product_ids) = 0 THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'Every transaction item must include a valid product_id.';
  END IF;

  IF (
    SELECT pg_catalog.count(*)::int
    FROM public.products AS p
    WHERE p.id = ANY(v_product_ids)
  ) <> pg_catalog.cardinality(v_product_ids) THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23503',
        MESSAGE = 'One or more referenced products do not exist.';
  END IF;

  v_business_today := private.get_business_today();

  -- 4b. Pre-mutation validation for expired stock disposal (before any balance or ledger writes)
  IF p_transaction_type = 'stock_out' AND COALESCE(p_reason_code, '') = 'expired' THEN
    IF NOT private.is_feature_enabled('expiry_tracking') THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = 'Feature expiry_tracking must be enabled before posting expired disposal transactions.';
    END IF;

    v_item_idx := 0;
    FOR v_item_json IN
      SELECT elem
      FROM pg_catalog.jsonb_array_elements(p_items) AS elem
    LOOP
      v_item_idx := v_item_idx + 1;

      IF pg_catalog.jsonb_typeof(v_item_json) <> 'object' THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '22023',
            MESSAGE = pg_catalog.format('Item #%s must be a JSON object.', v_item_idx);
      END IF;

      SELECT p.id, p.sku, p.tracks_expiry
      INTO v_product
      FROM public.products AS p
      WHERE p.id = (v_item_json->>'product_id')::uuid;

      IF NOT v_product.tracks_expiry THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '23514',
            MESSAGE = pg_catalog.format(
              'Expired disposal requires an expiry-tracked product (product %s does not track expiry).',
              v_product.sku
            );
      END IF;

      v_batch_id := NULLIF(v_item_json->>'batch_id', '')::uuid;
      IF v_batch_id IS NULL THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '22023',
            MESSAGE = pg_catalog.format(
              'Expired disposal requires an explicitly selected batch_id for item #%s.',
              v_item_idx
            );
      END IF;

      SELECT bib.quantity_on_hand, sb.expiry_date, sb.batch_number
      INTO v_batch_rec
      FROM public.batch_inventory_balances AS bib
      JOIN public.stock_batches AS sb ON sb.id = bib.batch_id
      WHERE bib.product_id = v_product.id
        AND bib.location_id = v_location_id
        AND bib.batch_id = v_batch_id
      FOR UPDATE;

      IF NOT FOUND OR v_batch_rec.quantity_on_hand <= 0 THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '23514',
            MESSAGE = pg_catalog.format(
              'Batch %s has no available balance for product %s.',
              v_batch_id,
              v_product.sku
            );
      END IF;

      IF v_batch_rec.expiry_date >= v_business_today THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '23514',
            MESSAGE = pg_catalog.format(
              'Batch %s (expiry %s) is not expired as of %s and cannot be disposed with reason_code=expired.',
              v_batch_rec.batch_number,
              v_batch_rec.expiry_date,
              v_business_today
            );
      END IF;
    END LOOP;
    v_item_idx := 0;
  END IF;

  -- Create missing aggregate balance rows safely, then lock in deterministic order
  INSERT INTO public.inventory_balances (product_id, location_id)
  SELECT pid, v_location_id
  FROM pg_catalog.unnest(v_product_ids) AS pid
  ORDER BY pid ASC
  ON CONFLICT (product_id, location_id) DO NOTHING;

  PERFORM 1
  FROM public.inventory_balances AS ib
  WHERE ib.location_id = v_location_id
    AND ib.product_id = ANY(v_product_ids)
  ORDER BY ib.product_id ASC, ib.location_id ASC
  FOR UPDATE;

  -- Lock existing batch balances in deterministic order for all affected products
  PERFORM 1
  FROM public.batch_inventory_balances AS bib
  WHERE bib.location_id = v_location_id
    AND bib.product_id = ANY(v_product_ids)
  ORDER BY bib.product_id ASC, bib.location_id ASC, bib.batch_id ASC
  FOR UPDATE;

  -- 5. Insert immutable transaction header
  v_tx_number := private.next_transaction_number(p_transaction_type);

  INSERT INTO public.inventory_transactions (
    transaction_number,
    transaction_type,
    supplier_id,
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
    p_transaction_type,
    p_supplier_id,
    p_reference_number,
    p_reason_code,
    p_notes,
    v_actor_id,
    v_actor_id,
    p_idempotency_key,
    v_request_hash
  )
  RETURNING id INTO v_tx_id;

  -- 6. Process each line item sequentially within the locked transaction
  FOR v_item_json IN
    SELECT elem
    FROM pg_catalog.jsonb_array_elements(p_items) AS elem
  LOOP
    v_item_idx := v_item_idx + 1;

    IF pg_catalog.jsonb_typeof(v_item_json) <> 'object' THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '22023',
          MESSAGE = pg_catalog.format('Item #%s must be a JSON object.', v_item_idx);
    END IF;

    SELECT p.id, p.sku, p.base_unit_id, p.tracks_expiry, p.is_active
    INTO v_product
    FROM public.products AS p
    WHERE p.id = (v_item_json->>'product_id')::uuid;

    IF NOT FOUND THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23503',
          MESSAGE = pg_catalog.format('Item #%s references non-existent product.', v_item_idx);
    END IF;

    -- Archived products cannot receive opening_stock or stock_in (Master Spec F10)
    IF NOT v_product.is_active AND p_transaction_type IN ('opening_stock', 'stock_in') THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = pg_catalog.format(
            'Archived product %s cannot be used for %s.',
            v_product.sku,
            p_transaction_type
          );
    END IF;

    -- Prevent duplicate active opening_stock for the same product/location (Master Spec F3)
    IF p_transaction_type = 'opening_stock' THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.inventory_transaction_items AS iti
        JOIN public.inventory_transactions AS it ON it.id = iti.transaction_id
        WHERE it.transaction_type = 'opening_stock'
          AND it.id <> v_tx_id
          AND iti.product_id = v_product.id
          AND iti.location_id = v_location_id
          AND NOT EXISTS (
            SELECT 1
            FROM public.inventory_transactions AS rev
            WHERE rev.reversal_of_transaction_id = it.id
          )
      )
      INTO v_dup_opening;

      IF v_dup_opening THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '23505',
            MESSAGE = pg_catalog.format(
              'Opening stock already exists for product %s at this location.',
              v_product.sku
            );
      END IF;
    END IF;

    -- Enforce expiry_tracking feature flag inside the RPC (Master Spec E5)
    IF v_product.tracks_expiry AND NOT private.is_feature_enabled('expiry_tracking') THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = pg_catalog.format(
            'Feature expiry_tracking must be enabled before transacting expiry-tracked product %s.',
            v_product.sku
          );
    END IF;

    -- Resolve movement direction
    IF p_transaction_type IN ('opening_stock', 'stock_in') THEN
      IF v_item_json ? 'movement_direction' AND (v_item_json->>'movement_direction')::smallint <> 1 THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '22023',
            MESSAGE = pg_catalog.format('Item #%s must have movement_direction = 1 for %s.', v_item_idx, p_transaction_type);
      END IF;
      v_direction := 1;
    ELSIF p_transaction_type = 'stock_out' THEN
      IF v_item_json ? 'movement_direction' AND (v_item_json->>'movement_direction')::smallint <> -1 THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '22023',
            MESSAGE = pg_catalog.format('Item #%s must have movement_direction = -1 for stock_out.', v_item_idx);
      END IF;
      v_direction := -1;
    ELSE
      IF NOT (v_item_json ? 'movement_direction')
         OR (v_item_json->>'movement_direction')::smallint NOT IN (-1, 1) THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '22023',
            MESSAGE = pg_catalog.format('Item #%s requires movement_direction (1 or -1) for adjustment.', v_item_idx);
      END IF;
      v_direction := (v_item_json->>'movement_direction')::smallint;
    END IF;

    -- Parse quantity and unit conversion
    IF NOT (v_item_json ? 'entered_quantity') OR (v_item_json->>'entered_quantity') IS NULL THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '22023',
          MESSAGE = pg_catalog.format('Item #%s requires entered_quantity.', v_item_idx);
    END IF;

    v_entered_qty := (v_item_json->>'entered_quantity')::NUMERIC(18,4);
    IF v_entered_qty <= 0 THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '22023',
          MESSAGE = pg_catalog.format('Item #%s entered_quantity must be greater than zero.', v_item_idx);
    END IF;

    v_entered_unit_id := COALESCE(
      NULLIF(v_item_json->>'entered_unit_id', '')::uuid,
      v_product.base_unit_id
    );

    SELECT u.id, u.code, u.dimension, u.allows_decimal
    INTO v_entered_unit
    FROM public.units AS u
    WHERE u.id = v_entered_unit_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23503',
          MESSAGE = pg_catalog.format('Item #%s references non-existent entered_unit_id.', v_item_idx);
    END IF;

    IF NOT v_entered_unit.allows_decimal AND v_entered_qty <> pg_catalog.trunc(v_entered_qty) THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '22023',
          MESSAGE = pg_catalog.format(
            'Item #%s unit %s does not allow decimal quantities.',
            v_item_idx,
            v_entered_unit.code
          );
    END IF;

    IF v_entered_unit_id = v_product.base_unit_id THEN
      v_conv_factor := 1.000000;
    ELSE
      SELECT puc.conversion_factor
      INTO v_conv_factor
      FROM public.product_unit_conversions AS puc
      WHERE puc.product_id = v_product.id
        AND puc.from_unit_id = v_entered_unit_id;

      IF v_conv_factor IS NULL THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '23503',
            MESSAGE = pg_catalog.format(
              'No unit conversion defined for product %s from unit %s.',
              v_product.sku,
              v_entered_unit.code
            );
      END IF;
    END IF;

    v_base_qty := pg_catalog.round(v_entered_qty * v_conv_factor, 4);
    IF v_base_qty <= 0 THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '22023',
          MESSAGE = pg_catalog.format('Item #%s converted base_quantity must be positive.', v_item_idx);
    END IF;

    v_item_notes    := NULLIF(v_item_json->>'notes', '');
    v_unit_cost_raw := NULLIF(v_item_json->>'unit_cost', '')::NUMERIC(18,4);
    v_batch_id      := NULLIF(v_item_json->>'batch_id', '')::uuid;
    v_batch_number  := NULLIF(pg_catalog.btrim(COALESCE(v_item_json->>'batch_number', '')), '');
    v_expiry_date   := NULLIF(v_item_json->>'expiry_date', '')::date;
    v_mfg_date      := NULLIF(v_item_json->>'manufactured_date', '')::date;

    -- Read live locked aggregate balance
    SELECT ib.quantity_on_hand, ib.average_unit_cost, ib.total_value, ib.version
    INTO v_bal
    FROM public.inventory_balances AS ib
    WHERE ib.product_id = v_product.id
      AND ib.location_id = v_location_id;

    -- -------------------------------------------------------------------------
    -- Branch A: INCOMING movement (+1)
    -- -------------------------------------------------------------------------
    IF v_direction = 1 THEN
      IF p_transaction_type IN ('opening_stock', 'stock_in') THEN
        IF v_unit_cost_raw IS NULL OR v_unit_cost_raw < 0 THEN
          RAISE EXCEPTION
            USING
              ERRCODE = '22023',
              MESSAGE = pg_catalog.format(
                'Item #%s requires a non-negative unit_cost for %s.',
                v_item_idx,
                p_transaction_type
              );
        END IF;
        v_unit_cost := v_unit_cost_raw;
      ELSE
        -- Positive adjustment (Master Spec D6): reuse existing avg cost or require explicit input
        IF v_unit_cost_raw IS NOT NULL THEN
          IF v_unit_cost_raw < 0 THEN
            RAISE EXCEPTION
              USING
                ERRCODE = '22023',
                MESSAGE = pg_catalog.format('Item #%s unit_cost cannot be negative.', v_item_idx);
          END IF;
          v_unit_cost := v_unit_cost_raw;
        ELSIF v_bal.average_unit_cost > 0 THEN
          v_unit_cost := v_bal.average_unit_cost;
        ELSE
          RAISE EXCEPTION
            USING
              ERRCODE = '22023',
              MESSAGE = pg_catalog.format(
                'Item #%s positive adjustment requires explicit unit_cost when no existing average cost exists.',
                v_item_idx
              );
        END IF;
      END IF;

      -- Resolve batch for incoming stock
      IF v_product.tracks_expiry THEN
        IF v_batch_id IS NOT NULL THEN
          SELECT sb.id, sb.product_id, sb.expiry_date
          INTO v_existing_batch
          FROM public.stock_batches AS sb
          WHERE sb.id = v_batch_id;

          IF NOT FOUND OR v_existing_batch.product_id <> v_product.id THEN
            RAISE EXCEPTION
              USING
                ERRCODE = '23514',
                MESSAGE = pg_catalog.format('Item #%s batch_id does not belong to product %s.', v_item_idx, v_product.sku);
          END IF;
        ELSIF v_batch_number IS NOT NULL THEN
          SELECT sb.id, sb.expiry_date
          INTO v_existing_batch
          FROM public.stock_batches AS sb
          WHERE sb.product_id = v_product.id
            AND sb.batch_number = v_batch_number;

          IF FOUND THEN
            IF v_expiry_date IS NOT NULL AND v_existing_batch.expiry_date <> v_expiry_date THEN
              RAISE EXCEPTION
                USING
                  ERRCODE = '23514',
                  MESSAGE = pg_catalog.format(
                    'Batch %s for product %s already exists with expiry_date %s (cannot conflict with %s).',
                    v_batch_number,
                    v_product.sku,
                    v_existing_batch.expiry_date,
                    v_expiry_date
                  );
            END IF;
            v_batch_id := v_existing_batch.id;
          ELSE
            IF v_expiry_date IS NULL THEN
              RAISE EXCEPTION
                USING
                  ERRCODE = '23514',
                  MESSAGE = pg_catalog.format(
                    'Item #%s requires expiry_date when creating batch %s for expiry-tracked product %s.',
                    v_item_idx,
                    v_batch_number,
                    v_product.sku
                  );
            END IF;

            INSERT INTO public.stock_batches (
              product_id,
              batch_number,
              manufactured_date,
              expiry_date,
              supplier_id
            )
            VALUES (
              v_product.id,
              v_batch_number,
              v_mfg_date,
              v_expiry_date,
              p_supplier_id
            )
            RETURNING id INTO v_batch_id;
          END IF;
        ELSE
          RAISE EXCEPTION
            USING
              ERRCODE = '23514',
              MESSAGE = pg_catalog.format(
                'Item #%s requires batch_number and expiry_date (or existing batch_id) for expiry-tracked product %s.',
                v_item_idx,
                v_product.sku
              );
        END IF;

        INSERT INTO public.batch_inventory_balances (product_id, location_id, batch_id)
        VALUES (v_product.id, v_location_id, v_batch_id)
        ON CONFLICT (product_id, location_id, batch_id) DO NOTHING;

        PERFORM 1
        FROM public.batch_inventory_balances AS bib
        WHERE bib.product_id = v_product.id
          AND bib.location_id = v_location_id
          AND bib.batch_id = v_batch_id
        FOR UPDATE;
      ELSE
        IF v_batch_id IS NOT NULL OR v_batch_number IS NOT NULL THEN
          RAISE EXCEPTION
            USING
              ERRCODE = '23514',
              MESSAGE = pg_catalog.format(
                'Item #%s batch metadata is not permitted for non-expiry product %s.',
                v_item_idx,
                v_product.sku
              );
        END IF;
        v_batch_id := NULL;
      END IF;

      -- Moving weighted average update (Master Spec D6)
      v_in_val  := pg_catalog.round(v_base_qty * v_unit_cost, 4);
      v_new_qty := v_bal.quantity_on_hand + v_base_qty;
      v_new_val := pg_catalog.round(v_bal.total_value + v_in_val, 4);
      v_new_avg := pg_catalog.round(v_new_val / v_new_qty, 4);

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
        v_product.id,
        v_location_id,
        v_entered_qty,
        v_entered_unit_id,
        v_conv_factor,
        v_base_qty,
        1,
        v_unit_cost,
        v_item_notes
      )
      RETURNING id INTO v_tx_item_id;

      INSERT INTO public.inventory_transaction_item_allocations (
        transaction_item_id,
        batch_id,
        allocated_quantity
      )
      VALUES (
        v_tx_item_id,
        v_batch_id,
        v_base_qty
      )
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
        v_product.id,
        v_location_id,
        v_batch_id,
        v_base_qty,
        v_unit_cost,
        v_in_val
      );

      UPDATE public.inventory_balances
      SET
        quantity_on_hand  = v_new_qty,
        average_unit_cost = v_new_avg,
        total_value       = v_new_val,
        version           = version + 1
      WHERE product_id = v_product.id
        AND location_id = v_location_id;

      IF v_batch_id IS NOT NULL THEN
        UPDATE public.batch_inventory_balances
        SET
          quantity_on_hand = quantity_on_hand + v_base_qty,
          version          = version + 1
        WHERE product_id = v_product.id
          AND location_id = v_location_id
          AND batch_id = v_batch_id;
      END IF;

    -- -------------------------------------------------------------------------
    -- Branch B: OUTGOING movement (-1)
    -- -------------------------------------------------------------------------
    ELSE
      IF v_bal.quantity_on_hand < v_base_qty THEN
        RAISE EXCEPTION
          USING
            ERRCODE = '23514',
            MESSAGE = pg_catalog.format(
              'Insufficient stock for product %s: requested %s, available %s.',
              v_product.sku,
              v_base_qty,
              v_bal.quantity_on_hand
            );
      END IF;

      v_unit_cost := v_bal.average_unit_cost;
      v_new_qty   := v_bal.quantity_on_hand - v_base_qty;

      -- Zero-balance deterministic policy (Master Spec D6)
      IF v_new_qty = 0 THEN
        v_total_out_val := v_bal.total_value;
        v_new_val       := 0;
        v_new_avg       := 0;
      ELSE
        v_total_out_val := LEAST(v_bal.total_value, pg_catalog.round(v_base_qty * v_unit_cost, 4));
        v_new_val       := pg_catalog.round(v_bal.total_value - v_total_out_val, 4);
        v_new_avg       := v_bal.average_unit_cost;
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
        v_product.id,
        v_location_id,
        v_entered_qty,
        v_entered_unit_id,
        v_conv_factor,
        v_base_qty,
        -1,
        v_unit_cost,
        v_item_notes
      )
      RETURNING id INTO v_tx_item_id;

      IF NOT v_product.tracks_expiry THEN
        IF COALESCE(p_reason_code, '') = 'expired' THEN
          RAISE EXCEPTION
            USING
              ERRCODE = '23514',
              MESSAGE = pg_catalog.format(
                'Expired disposal requires an expiry-tracked product (product %s does not track expiry).',
                v_product.sku
              );
        END IF;

        IF v_batch_id IS NOT NULL OR v_batch_number IS NOT NULL THEN
          RAISE EXCEPTION
            USING
              ERRCODE = '23514',
              MESSAGE = pg_catalog.format(
                'Item #%s batch metadata is not permitted for non-expiry product %s.',
                v_item_idx,
                v_product.sku
              );
        END IF;

        INSERT INTO public.inventory_transaction_item_allocations (
          transaction_item_id,
          batch_id,
          allocated_quantity
        )
        VALUES (v_tx_item_id, NULL, v_base_qty)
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
          v_product.id,
          v_location_id,
          NULL,
          -v_base_qty,
          v_unit_cost,
          -v_total_out_val
        );
      ELSE
        v_allow_expired := (p_transaction_type = 'stock_out' AND COALESCE(p_reason_code, '') = 'expired');

        IF v_allow_expired AND v_batch_id IS NULL THEN
          RAISE EXCEPTION
            USING
              ERRCODE = '22023',
              MESSAGE = pg_catalog.format(
                'Expired disposal requires an explicitly selected batch_id for item #%s.',
                v_item_idx
              );
        END IF;

        IF v_batch_id IS NOT NULL THEN
          -- Explicit batch outgoing (e.g., targeted expired disposal / batch adjustment)
          SELECT bib.quantity_on_hand, sb.expiry_date, sb.batch_number
          INTO v_batch_rec
          FROM public.batch_inventory_balances AS bib
          JOIN public.stock_batches AS sb ON sb.id = bib.batch_id
          WHERE bib.product_id = v_product.id
            AND bib.location_id = v_location_id
            AND bib.batch_id = v_batch_id;

          IF NOT FOUND THEN
            RAISE EXCEPTION
              USING
                ERRCODE = '23514',
                MESSAGE = pg_catalog.format(
                  'Batch %s has no available balance for product %s.',
                  v_batch_id,
                  v_product.sku
                );
          END IF;

          IF NOT v_allow_expired AND v_batch_rec.expiry_date < v_business_today THEN
            RAISE EXCEPTION
              USING
                ERRCODE = '23514',
                MESSAGE = pg_catalog.format(
                  'Expired batch %s cannot be allocated with reason_code=%s; use reason_code=expired for disposal.',
                  v_batch_rec.batch_number,
                  COALESCE(p_reason_code, '<null>')
                );
          END IF;

          IF v_allow_expired AND v_batch_rec.expiry_date >= v_business_today THEN
            RAISE EXCEPTION
              USING
                ERRCODE = '23514',
                MESSAGE = pg_catalog.format(
                  'Batch %s (expiry %s) is not expired as of %s and cannot be disposed with reason_code=expired.',
                  v_batch_rec.batch_number,
                  v_batch_rec.expiry_date,
                  v_business_today
                );
          END IF;

          IF v_batch_rec.quantity_on_hand < v_base_qty THEN
            RAISE EXCEPTION
              USING
                ERRCODE = '23514',
                MESSAGE = pg_catalog.format(
                  'Insufficient batch stock for %s (batch %s): requested %s, available %s.',
                  v_product.sku,
                  v_batch_rec.batch_number,
                  v_base_qty,
                  v_batch_rec.quantity_on_hand
                );
          END IF;

          INSERT INTO public.inventory_transaction_item_allocations (
            transaction_item_id,
            batch_id,
            allocated_quantity
          )
          VALUES (v_tx_item_id, v_batch_id, v_base_qty)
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
            v_product.id,
            v_location_id,
            v_batch_id,
            -v_base_qty,
            v_unit_cost,
            -v_total_out_val
          );

          UPDATE public.batch_inventory_balances
          SET
            quantity_on_hand = quantity_on_hand - v_base_qty,
            version          = version + 1
          WHERE product_id = v_product.id
            AND location_id = v_location_id
            AND batch_id = v_batch_id;
        ELSE
          -- Automatic FEFO allocation (Master Spec E6): non-expired batches ONLY
          -- earliest expiry_date ASC, then received_at ASC, then batch id ASC
          v_remaining_qty := v_base_qty;
          v_remaining_val := v_total_out_val;

          FOR v_batch_rec IN
            SELECT
              bib.batch_id,
              bib.quantity_on_hand,
              sb.expiry_date,
              sb.received_at
            FROM public.batch_inventory_balances AS bib
            JOIN public.stock_batches AS sb ON sb.id = bib.batch_id
            WHERE bib.product_id = v_product.id
              AND bib.location_id = v_location_id
              AND bib.quantity_on_hand > 0
              AND sb.expiry_date >= v_business_today
            ORDER BY sb.expiry_date ASC, sb.received_at ASC, sb.id ASC
          LOOP
            EXIT WHEN v_remaining_qty <= 0;

            v_take_qty := LEAST(v_batch_rec.quantity_on_hand, v_remaining_qty);
            IF v_take_qty = v_remaining_qty THEN
              v_alloc_val := v_remaining_val;
            ELSE
              v_alloc_val := LEAST(v_remaining_val, pg_catalog.round(v_take_qty * v_unit_cost, 4));
            END IF;

            INSERT INTO public.inventory_transaction_item_allocations (
              transaction_item_id,
              batch_id,
              allocated_quantity
            )
            VALUES (v_tx_item_id, v_batch_rec.batch_id, v_take_qty)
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
              v_product.id,
              v_location_id,
              v_batch_rec.batch_id,
              -v_take_qty,
              v_unit_cost,
              -v_alloc_val
            );

            UPDATE public.batch_inventory_balances
            SET
              quantity_on_hand = quantity_on_hand - v_take_qty,
              version          = version + 1
            WHERE product_id = v_product.id
              AND location_id = v_location_id
              AND batch_id = v_batch_rec.batch_id;

            v_remaining_qty := v_remaining_qty - v_take_qty;
            v_remaining_val := v_remaining_val - v_alloc_val;
          END LOOP;

          IF v_remaining_qty > 0 THEN
            RAISE EXCEPTION
              USING
                ERRCODE = '23514',
                MESSAGE = pg_catalog.format(
                  'Insufficient eligible batch stock for FEFO allocation on product %s (shortfall: %s).',
                  v_product.sku,
                  v_remaining_qty
                );
          END IF;
        END IF;
      END IF;

      UPDATE public.inventory_balances
      SET
        quantity_on_hand  = v_new_qty,
        average_unit_cost = v_new_avg,
        total_value       = v_new_val,
        version           = version + 1
      WHERE product_id = v_product.id
        AND location_id = v_location_id;
    END IF;
  END LOOP;

  -- 7. Record audit trail
  PERFORM private.write_audit_log(
    v_actor_id,
    'inventory_transaction_posted',
    'inventory_transaction',
    v_tx_id,
    pg_catalog.jsonb_build_object(
      'transaction_number', v_tx_number,
      'transaction_type', p_transaction_type,
      'location_id', v_location_id,
      'reason_code', p_reason_code,
      'item_count', v_item_idx
    )
  );

  RETURN private.build_transaction_result(v_tx_id, false);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_create_and_post_inventory_transaction(TEXT, UUID, JSONB, UUID, UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_create_and_post_inventory_transaction(TEXT, UUID, JSONB, UUID, UUID, TEXT, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_create_and_post_inventory_transaction(TEXT, UUID, JSONB, UUID, UUID, TEXT, TEXT, TEXT) TO service_role;
