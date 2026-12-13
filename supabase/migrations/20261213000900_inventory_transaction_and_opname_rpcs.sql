-- =============================================================================
-- Migration 000900: Authoritative Inventory Transaction, Reversal & Opname RPCs
-- StockWise Milestone 2 — Inventory Transaction Engine
--
-- Public RPC entry points (all SECURITY DEFINER, SET search_path = ''):
--   1. public.rpc_create_and_post_inventory_transaction
--   2. public.rpc_reverse_inventory_transaction
--   3. public.rpc_post_stock_count
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. public.rpc_create_and_post_inventory_transaction
--    Handles: opening_stock, stock_in, stock_out, adjustment
-- -----------------------------------------------------------------------------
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

  -- 4. Collect distinct product_ids and lock balance rows in deterministic ascending order
  SELECT pg_catalog.array_agg(DISTINCT (elem->>'product_id')::uuid ORDER BY (elem->>'product_id')::uuid)
  INTO v_product_ids
  FROM pg_catalog.jsonb_array_elements(p_items) AS elem;

  IF v_product_ids IS NULL OR pg_catalog.cardinality(v_product_ids) = 0 THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'Every transaction item must include a valid product_id.';
  END IF;

  -- Verify all referenced products exist before creating balance rows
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

  v_business_today := private.get_business_today();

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
        v_allow_expired := (COALESCE(p_reason_code, '') = 'expired');

        IF v_batch_id IS NOT NULL THEN
          -- Explicit batch outgoing (e.g., targeted disposal / batch adjustment)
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
          -- Automatic FEFO allocation (Master Spec E6):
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
              AND (v_allow_expired OR sb.expiry_date >= v_business_today)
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

-- -----------------------------------------------------------------------------
-- 2. public.rpc_reverse_inventory_transaction
--    Master Spec D6 & E8 — Full reversal using original cost & batch allocations
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_reverse_inventory_transaction(
  p_original_transaction_id UUID,
  p_idempotency_key         UUID,
  p_reason_code             TEXT,
  p_notes                   TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id            UUID;
  v_request_hash        TEXT;
  v_existing_tx_id      UUID;
  v_existing_hash       TEXT;
  v_orig_tx             public.inventory_transactions%ROWTYPE;
  v_rev_tx_id           UUID;
  v_rev_tx_number       TEXT;
  v_orig_item           RECORD;
  v_rev_item_id         UUID;
  v_orig_alloc          RECORD;
  v_rev_alloc_id        UUID;
  v_agg_net             RECORD;
  v_batch_net           RECORD;
  v_new_qty             NUMERIC(18,4);
  v_new_val             NUMERIC(20,4);
  v_new_avg             NUMERIC(18,4);
BEGIN
  v_actor_id := private.require_owner();
  PERFORM private.assert_not_in_maintenance();

  IF p_original_transaction_id IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'original_transaction_id is required.';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'idempotency_key is required.';
  END IF;

  IF p_reason_code IS NULL OR pg_catalog.btrim(p_reason_code) = '' THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'reason_code is required to reverse a transaction.';
  END IF;

  v_request_hash := private.compute_request_hash(
    pg_catalog.jsonb_build_object(
      'original_transaction_id', p_original_transaction_id,
      'reason_code', p_reason_code,
      'notes', p_notes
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
        MESSAGE = 'Idempotency key has already been used with a different reversal payload.';
  END IF;

  -- Lock original transaction header
  SELECT *
  INTO v_orig_tx
  FROM public.inventory_transactions AS t
  WHERE t.id = p_original_transaction_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      USING
        ERRCODE = 'P0002',
        MESSAGE = pg_catalog.format('Original transaction %s does not exist.', p_original_transaction_id);
  END IF;

  IF v_orig_tx.transaction_type = 'reversal' THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '22023',
        MESSAGE = 'A reversal transaction cannot be reversed again.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.inventory_transactions AS rev
    WHERE rev.reversal_of_transaction_id = p_original_transaction_id
  ) THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23505',
        MESSAGE = pg_catalog.format(
          'Transaction %s has already been reversed.',
          v_orig_tx.transaction_number
        );
  END IF;

  -- ===========================================================================
  -- PHASE 1: Deterministic locking + complete net-effect plan validation
  --          Validate FINAL resulting states per (product, location) and per
  --          (product, location, batch) BEFORE writing any ledger entries.
  -- ===========================================================================
  INSERT INTO public.inventory_balances (product_id, location_id)
  SELECT DISTINCT sm.product_id, sm.location_id
  FROM public.stock_movements AS sm
  WHERE sm.transaction_id = p_original_transaction_id
  ORDER BY sm.product_id ASC, sm.location_id ASC
  ON CONFLICT (product_id, location_id) DO NOTHING;

  PERFORM 1
  FROM public.inventory_balances AS ib
  WHERE (ib.product_id, ib.location_id) IN (
    SELECT DISTINCT sm.product_id, sm.location_id
    FROM public.stock_movements AS sm
    WHERE sm.transaction_id = p_original_transaction_id
  )
  ORDER BY ib.product_id ASC, ib.location_id ASC
  FOR UPDATE;

  INSERT INTO public.batch_inventory_balances (product_id, location_id, batch_id)
  SELECT DISTINCT sm.product_id, sm.location_id, sm.batch_id
  FROM public.stock_movements AS sm
  WHERE sm.transaction_id = p_original_transaction_id
    AND sm.batch_id IS NOT NULL
  ORDER BY sm.product_id ASC, sm.location_id ASC, sm.batch_id ASC
  ON CONFLICT (product_id, location_id, batch_id) DO NOTHING;

  PERFORM 1
  FROM public.batch_inventory_balances AS bib
  WHERE (bib.product_id, bib.location_id, bib.batch_id) IN (
    SELECT DISTINCT sm.product_id, sm.location_id, sm.batch_id
    FROM public.stock_movements AS sm
    WHERE sm.transaction_id = p_original_transaction_id
      AND sm.batch_id IS NOT NULL
  )
  ORDER BY bib.product_id ASC, bib.location_id ASC, bib.batch_id ASC
  FOR UPDATE;

  -- Phase 1a: Validate final batch quantities per (product_id, location_id, batch_id)
  FOR v_batch_net IN
    SELECT
      sm.product_id,
      sm.location_id,
      sm.batch_id,
      pg_catalog.sum(-sm.quantity_delta)::NUMERIC(18,4) AS net_qty_delta,
      bib.quantity_on_hand AS current_qty
    FROM public.stock_movements AS sm
    JOIN public.batch_inventory_balances AS bib
      ON bib.product_id = sm.product_id
     AND bib.location_id = sm.location_id
     AND bib.batch_id = sm.batch_id
    WHERE sm.transaction_id = p_original_transaction_id
      AND sm.batch_id IS NOT NULL
    GROUP BY sm.product_id, sm.location_id, sm.batch_id, bib.quantity_on_hand
    ORDER BY sm.product_id ASC, sm.location_id ASC, sm.batch_id ASC
  LOOP
    IF (v_batch_net.current_qty + v_batch_net.net_qty_delta) < 0 THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = pg_catalog.format(
            'Cannot reverse transaction %s: final batch %s stock would become negative (%s).',
            v_orig_tx.transaction_number,
            v_batch_net.batch_id,
            v_batch_net.current_qty + v_batch_net.net_qty_delta
          );
    END IF;
  END LOOP;

  -- Phase 1b: Validate final aggregate quantity, total_value, and zero-quantity residual
  FOR v_agg_net IN
    SELECT
      sm.product_id,
      sm.location_id,
      pg_catalog.sum(-sm.quantity_delta)::NUMERIC(18,4) AS net_qty_delta,
      pg_catalog.sum(-sm.value_delta)::NUMERIC(20,4)    AS net_val_delta,
      ib.quantity_on_hand AS current_qty,
      ib.total_value      AS current_val
    FROM public.stock_movements AS sm
    JOIN public.inventory_balances AS ib
      ON ib.product_id = sm.product_id
     AND ib.location_id = sm.location_id
    WHERE sm.transaction_id = p_original_transaction_id
    GROUP BY sm.product_id, sm.location_id, ib.quantity_on_hand, ib.total_value
    ORDER BY sm.product_id ASC, sm.location_id ASC
  LOOP
    v_new_qty := v_agg_net.current_qty + v_agg_net.net_qty_delta;
    v_new_val := pg_catalog.round(v_agg_net.current_val + v_agg_net.net_val_delta, 4);

    IF v_new_qty < 0 THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = pg_catalog.format(
            'Cannot reverse transaction %s: final aggregate stock would become negative (%s).',
            v_orig_tx.transaction_number,
            v_new_qty
          );
    END IF;

    IF v_new_val < 0 THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = pg_catalog.format(
            'Cannot reverse transaction %s: applying original value snapshots (net %s) would make final inventory value negative (%s). Reverse subsequent outgoing transactions first.',
            v_orig_tx.transaction_number,
            v_agg_net.net_val_delta,
            v_new_val
          );
    END IF;

    IF v_new_qty = 0 AND v_new_val <> 0 THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = pg_catalog.format(
            'Cannot reverse transaction %s: final zero quantity would leave non-zero valuation residual (%s). Reverse subsequent outgoing transactions first.',
            v_orig_tx.transaction_number,
            v_new_val
          );
    END IF;
  END LOOP;

  -- ===========================================================================
  -- PHASE 2: Apply validated reversal (exact 1:1 ledger inverse + single balance
  --          update per aggregate key and per batch key)
  -- ===========================================================================
  v_rev_tx_number := private.next_transaction_number('reversal');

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
    request_hash,
    reversal_of_transaction_id
  )
  VALUES (
    v_rev_tx_number,
    'reversal',
    v_orig_tx.supplier_id,
    v_orig_tx.transaction_number,
    p_reason_code,
    p_notes,
    v_actor_id,
    v_actor_id,
    p_idempotency_key,
    v_request_hash,
    p_original_transaction_id
  )
  RETURNING id INTO v_rev_tx_id;

  -- Mirror every original item, allocation, and movement 1:1 in exact opposite direction
  FOR v_orig_item IN
    SELECT *
    FROM public.inventory_transaction_items AS iti
    WHERE iti.transaction_id = p_original_transaction_id
    ORDER BY iti.created_at ASC, iti.id ASC
  LOOP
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
      v_rev_tx_id,
      v_orig_item.product_id,
      v_orig_item.location_id,
      v_orig_item.entered_quantity,
      v_orig_item.entered_unit_id,
      v_orig_item.conversion_factor_snapshot,
      v_orig_item.base_quantity,
      -v_orig_item.movement_direction,
      v_orig_item.unit_cost,
      v_orig_item.notes
    )
    RETURNING id INTO v_rev_item_id;

    FOR v_orig_alloc IN
      SELECT
        a.batch_id,
        a.allocated_quantity,
        sm.quantity_delta,
        sm.unit_cost_snapshot,
        sm.value_delta
      FROM public.inventory_transaction_item_allocations AS a
      JOIN public.stock_movements AS sm ON sm.allocation_id = a.id
      WHERE a.transaction_item_id = v_orig_item.id
      ORDER BY a.created_at ASC, a.id ASC
    LOOP
      INSERT INTO public.inventory_transaction_item_allocations (
        transaction_item_id,
        batch_id,
        allocated_quantity
      )
      VALUES (
        v_rev_item_id,
        v_orig_alloc.batch_id,
        v_orig_alloc.allocated_quantity
      )
      RETURNING id INTO v_rev_alloc_id;

      -- Exact inverse of original movement: never clamp, alter, or recompute value_delta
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
        v_rev_alloc_id,
        v_rev_tx_id,
        v_orig_item.product_id,
        v_orig_item.location_id,
        v_orig_alloc.batch_id,
        -v_orig_alloc.quantity_delta,
        v_orig_alloc.unit_cost_snapshot,
        -v_orig_alloc.value_delta
      );
    END LOOP;
  END LOOP;

  -- Apply net aggregate balance update ONCE per (product_id, location_id)
  FOR v_agg_net IN
    SELECT
      sm.product_id,
      sm.location_id,
      pg_catalog.sum(sm.quantity_delta)::NUMERIC(18,4) AS net_qty_delta,
      pg_catalog.sum(sm.value_delta)::NUMERIC(20,4)    AS net_val_delta,
      ib.quantity_on_hand AS current_qty,
      ib.total_value      AS current_val
    FROM public.stock_movements AS sm
    JOIN public.inventory_balances AS ib
      ON ib.product_id = sm.product_id
     AND ib.location_id = sm.location_id
    WHERE sm.transaction_id = v_rev_tx_id
    GROUP BY sm.product_id, sm.location_id, ib.quantity_on_hand, ib.total_value
    ORDER BY sm.product_id ASC, sm.location_id ASC
  LOOP
    v_new_qty := v_agg_net.current_qty + v_agg_net.net_qty_delta;
    v_new_val := pg_catalog.round(v_agg_net.current_val + v_agg_net.net_val_delta, 4);
    v_new_avg := CASE
      WHEN v_new_qty = 0 THEN 0
      ELSE pg_catalog.round(v_new_val / v_new_qty, 4)
    END;

    UPDATE public.inventory_balances
    SET
      quantity_on_hand  = v_new_qty,
      average_unit_cost = v_new_avg,
      total_value       = v_new_val,
      version           = version + 1
    WHERE product_id = v_agg_net.product_id
      AND location_id = v_agg_net.location_id;
  END LOOP;

  -- Apply net batch balance update ONCE per (product_id, location_id, batch_id)
  FOR v_batch_net IN
    SELECT
      sm.product_id,
      sm.location_id,
      sm.batch_id,
      pg_catalog.sum(sm.quantity_delta)::NUMERIC(18,4) AS net_qty_delta
    FROM public.stock_movements AS sm
    WHERE sm.transaction_id = v_rev_tx_id
      AND sm.batch_id IS NOT NULL
    GROUP BY sm.product_id, sm.location_id, sm.batch_id
    ORDER BY sm.product_id ASC, sm.location_id ASC, sm.batch_id ASC
  LOOP
    UPDATE public.batch_inventory_balances
    SET
      quantity_on_hand = quantity_on_hand + v_batch_net.net_qty_delta,
      version          = version + 1
    WHERE product_id = v_batch_net.product_id
      AND location_id = v_batch_net.location_id
      AND batch_id = v_batch_net.batch_id;
  END LOOP;

  PERFORM private.write_audit_log(
    v_actor_id,
    'inventory_transaction_reversed',
    'inventory_transaction',
    v_rev_tx_id,
    pg_catalog.jsonb_build_object(
      'reversal_transaction_number', v_rev_tx_number,
      'original_transaction_id', p_original_transaction_id,
      'original_transaction_number', v_orig_tx.transaction_number,
      'reason_code', p_reason_code
    )
  );

  RETURN private.build_transaction_result(v_rev_tx_id, false);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_reverse_inventory_transaction(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_reverse_inventory_transaction(UUID, UUID, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_reverse_inventory_transaction(UUID, UUID, TEXT, TEXT) TO service_role;

-- -----------------------------------------------------------------------------
-- 3. public.rpc_post_stock_count
--    Master Spec E7 & F7 — Optimistic version-checked atomic stock opname posting
-- -----------------------------------------------------------------------------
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
  v_existing_tx_id    UUID;
  v_existing_hash     TEXT;
  v_count             public.stock_counts%ROWTYPE;
  v_item_count        INTEGER;
  v_uncounted_count   INTEGER;
  v_has_expiry_items  BOOLEAN;
  v_stale_items       JSONB := '[]'::jsonb;
  v_variance_count    INTEGER := 0;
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

      RETURN pg_catalog.jsonb_build_object(
        'stock_count_id', p_stock_count_id,
        'count_number', v_count.count_number,
        'status', v_count.status,
        'posted_transaction_id', v_existing_tx_id,
        'idempotent_replay', true,
        'transaction', private.build_transaction_result(v_existing_tx_id, true)
      );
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
