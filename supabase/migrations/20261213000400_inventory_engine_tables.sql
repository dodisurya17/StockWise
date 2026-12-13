-- =============================================================================
-- Migration 000400: Inventory Engine & Stock Opname Tables (Tables 11-19)
-- Tables: stock_batches, inventory_transactions, inventory_transaction_items,
--         inventory_transaction_item_allocations, stock_movements,
--         inventory_balances, batch_inventory_balances,
--         stock_counts, stock_count_items
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 11. public.stock_batches — Batch-level expiry metadata per product
-- -----------------------------------------------------------------------------
CREATE TABLE public.stock_batches (
  id                UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  product_id        UUID NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  batch_number      TEXT NOT NULL CHECK (
    pg_catalog.char_length(pg_catalog.btrim(batch_number)) BETWEEN 1 AND 100
    AND batch_number = pg_catalog.btrim(batch_number)
  ),
  manufactured_date DATE,
  expiry_date       DATE,
  supplier_id       UUID REFERENCES public.suppliers(id) ON DELETE RESTRICT,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT uq_stock_batches_product_batch UNIQUE (product_id, batch_number),
  CONSTRAINT chk_stock_batches_dates CHECK (
    manufactured_date IS NULL
    OR expiry_date IS NULL
    OR expiry_date >= manufactured_date
  )
);

-- Optimized for FEFO sorting: earliest expiry first, then received_at, then id
CREATE INDEX idx_stock_batches_fefo
  ON public.stock_batches (product_id, expiry_date ASC, received_at ASC, id ASC);

CREATE INDEX idx_stock_batches_expiry_date
  ON public.stock_batches (expiry_date)
  WHERE expiry_date IS NOT NULL;

CREATE INDEX idx_stock_batches_supplier_id
  ON public.stock_batches (supplier_id)
  WHERE supplier_id IS NOT NULL;

CREATE OR REPLACE FUNCTION private.validate_stock_batch()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_tracks_expiry BOOLEAN;
BEGIN
  SELECT p.tracks_expiry
  INTO v_tracks_expiry
  FROM public.products AS p
  WHERE p.id = NEW.product_id;

  IF v_tracks_expiry IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23503',
        MESSAGE = 'Referenced product does not exist.';
  END IF;

  IF NOT v_tracks_expiry THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'Batches are only permitted for products with tracks_expiry = true.';
  END IF;

  IF NEW.expiry_date IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'expiry_date is mandatory for expiry-tracked product batches.';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_stock_batches_validate
  BEFORE INSERT OR UPDATE OF product_id, expiry_date ON public.stock_batches
  FOR EACH ROW
  EXECUTE FUNCTION private.validate_stock_batch();

-- -----------------------------------------------------------------------------
-- 12. public.inventory_transactions — Immutable posted transaction headers
-- -----------------------------------------------------------------------------
CREATE TABLE public.inventory_transactions (
  id                         UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  transaction_number         TEXT NOT NULL UNIQUE CHECK (
    pg_catalog.char_length(pg_catalog.btrim(transaction_number)) BETWEEN 1 AND 64
  ),
  transaction_type           TEXT NOT NULL CHECK (
    transaction_type IN (
      'opening_stock',
      'stock_in',
      'stock_out',
      'adjustment',
      'stock_count_adjustment',
      'reversal'
    )
  ),
  supplier_id                UUID REFERENCES public.suppliers(id) ON DELETE RESTRICT,
  reference_number           TEXT CHECK (reference_number IS NULL OR pg_catalog.char_length(reference_number) <= 100),
  reason_code                TEXT CHECK (
    reason_code IS NULL
    OR pg_catalog.char_length(pg_catalog.btrim(reason_code)) BETWEEN 1 AND 50
  ),
  notes                      TEXT CHECK (notes IS NULL OR pg_catalog.char_length(notes) <= 2000),
  created_by                 UUID NOT NULL REFERENCES public.profiles(user_id) ON DELETE RESTRICT,
  posted_by                  UUID NOT NULL REFERENCES public.profiles(user_id) ON DELETE RESTRICT,
  posted_at                  TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  idempotency_key            UUID NOT NULL UNIQUE,
  request_hash               TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(request_hash)) >= 16),
  reversal_of_transaction_id UUID UNIQUE REFERENCES public.inventory_transactions(id) ON DELETE RESTRICT,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT chk_inventory_tx_stock_out_reason CHECK (
    transaction_type <> 'stock_out'
    OR (
      reason_code IS NOT NULL
      AND reason_code IN ('sale', 'internal_usage', 'damaged', 'expired', 'lost', 'other')
    )
  ),
  CONSTRAINT chk_inventory_tx_adjustment_reason_and_notes CHECK (
    transaction_type <> 'adjustment'
    OR (
      reason_code IS NOT NULL
      AND pg_catalog.char_length(pg_catalog.btrim(reason_code)) > 0
      AND notes IS NOT NULL
      AND pg_catalog.char_length(pg_catalog.btrim(notes)) > 0
    )
  ),
  CONSTRAINT chk_inventory_tx_reversal_link CHECK (
    (transaction_type = 'reversal' AND reversal_of_transaction_id IS NOT NULL AND reversal_of_transaction_id <> id)
    OR (transaction_type <> 'reversal' AND reversal_of_transaction_id IS NULL)
  )
);

CREATE INDEX idx_inventory_transactions_posted_at
  ON public.inventory_transactions (posted_at DESC, id);

CREATE INDEX idx_inventory_transactions_type_posted
  ON public.inventory_transactions (transaction_type, posted_at DESC);

CREATE INDEX idx_inventory_transactions_supplier_id
  ON public.inventory_transactions (supplier_id)
  WHERE supplier_id IS NOT NULL;

CREATE INDEX idx_inventory_transactions_created_by
  ON public.inventory_transactions (created_by);

CREATE INDEX idx_inventory_transactions_posted_by
  ON public.inventory_transactions (posted_by);

CREATE TRIGGER trg_inventory_transactions_immutable
  BEFORE UPDATE OR DELETE ON public.inventory_transactions
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_mutation();

-- -----------------------------------------------------------------------------
-- 13. public.inventory_transaction_items — Immutable transaction lines
-- -----------------------------------------------------------------------------
CREATE TABLE public.inventory_transaction_items (
  id                         UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  transaction_id             UUID NOT NULL REFERENCES public.inventory_transactions(id) ON DELETE RESTRICT,
  product_id                 UUID NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  location_id                UUID NOT NULL REFERENCES public.locations(id) ON DELETE RESTRICT,
  entered_quantity           NUMERIC(18,4) NOT NULL CHECK (entered_quantity > 0),
  entered_unit_id            UUID NOT NULL REFERENCES public.units(id) ON DELETE RESTRICT,
  conversion_factor_snapshot NUMERIC(18,6) NOT NULL CHECK (conversion_factor_snapshot > 0),
  base_quantity              NUMERIC(18,4) NOT NULL CHECK (base_quantity > 0),
  movement_direction         SMALLINT NOT NULL CHECK (movement_direction IN (-1, 1)),
  unit_cost                  NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  notes                      TEXT CHECK (notes IS NULL OR pg_catalog.char_length(notes) <= 1000),
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT chk_tx_item_base_quantity_matches_conversion CHECK (
    pg_catalog.abs(base_quantity - pg_catalog.round(entered_quantity * conversion_factor_snapshot, 4)) <= 0.0001
  )
);

CREATE INDEX idx_inventory_tx_items_transaction_id
  ON public.inventory_transaction_items (transaction_id);

CREATE INDEX idx_inventory_tx_items_product_id
  ON public.inventory_transaction_items (product_id);

CREATE INDEX idx_inventory_tx_items_location_id
  ON public.inventory_transaction_items (location_id);

CREATE INDEX idx_inventory_tx_items_entered_unit_id
  ON public.inventory_transaction_items (entered_unit_id);

CREATE TRIGGER trg_inventory_tx_items_immutable
  BEFORE UPDATE OR DELETE ON public.inventory_transaction_items
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_mutation();

-- -----------------------------------------------------------------------------
-- 14. public.inventory_transaction_item_allocations — Batch/non-batch splits
-- -----------------------------------------------------------------------------
CREATE TABLE public.inventory_transaction_item_allocations (
  id                  UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  transaction_item_id UUID NOT NULL REFERENCES public.inventory_transaction_items(id) ON DELETE RESTRICT,
  batch_id            UUID REFERENCES public.stock_batches(id) ON DELETE RESTRICT,
  allocated_quantity  NUMERIC(18,4) NOT NULL CHECK (allocated_quantity > 0),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

-- One allocation per (transaction_item_id, batch_id) when batch_id is present
CREATE UNIQUE INDEX uq_allocations_item_batch
  ON public.inventory_transaction_item_allocations (transaction_item_id, batch_id)
  WHERE batch_id IS NOT NULL;

-- One null-batch allocation per transaction item for non-expiry products
CREATE UNIQUE INDEX uq_allocations_item_null_batch
  ON public.inventory_transaction_item_allocations (transaction_item_id)
  WHERE batch_id IS NULL;

CREATE INDEX idx_allocations_batch_id
  ON public.inventory_transaction_item_allocations (batch_id)
  WHERE batch_id IS NOT NULL;

CREATE OR REPLACE FUNCTION private.validate_item_allocation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_product_id       UUID;
  v_tracks_expiry    BOOLEAN;
  v_batch_product_id UUID;
BEGIN
  SELECT iti.product_id, p.tracks_expiry
  INTO v_product_id, v_tracks_expiry
  FROM public.inventory_transaction_items AS iti
  JOIN public.products AS p ON p.id = iti.product_id
  WHERE iti.id = NEW.transaction_item_id;

  IF v_product_id IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23503',
        MESSAGE = 'Referenced inventory_transaction_item does not exist.';
  END IF;

  IF v_tracks_expiry THEN
    IF NEW.batch_id IS NULL THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = 'batch_id is required for expiry-tracked product allocations.';
    END IF;

    SELECT sb.product_id
    INTO v_batch_product_id
    FROM public.stock_batches AS sb
    WHERE sb.id = NEW.batch_id;

    IF v_batch_product_id IS NULL OR v_batch_product_id <> v_product_id THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = 'Allocated batch does not belong to the transaction item product.';
    END IF;
  ELSE
    IF NEW.batch_id IS NOT NULL THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = 'batch_id must be NULL for non-expiry-tracked products.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_allocations_validate
  BEFORE INSERT ON public.inventory_transaction_item_allocations
  FOR EACH ROW
  EXECUTE FUNCTION private.validate_item_allocation();

CREATE TRIGGER trg_allocations_immutable
  BEFORE UPDATE OR DELETE ON public.inventory_transaction_item_allocations
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_mutation();

-- -----------------------------------------------------------------------------
-- 15. public.stock_movements — Append-only authoritative stock ledger
-- -----------------------------------------------------------------------------
CREATE TABLE public.stock_movements (
  id                 UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  allocation_id      UUID NOT NULL UNIQUE REFERENCES public.inventory_transaction_item_allocations(id) ON DELETE RESTRICT,
  transaction_id     UUID NOT NULL REFERENCES public.inventory_transactions(id) ON DELETE RESTRICT,
  product_id         UUID NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  location_id        UUID NOT NULL REFERENCES public.locations(id) ON DELETE RESTRICT,
  batch_id           UUID REFERENCES public.stock_batches(id) ON DELETE RESTRICT,
  quantity_delta     NUMERIC(18,4) NOT NULL CHECK (quantity_delta <> 0),
  unit_cost_snapshot NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (unit_cost_snapshot >= 0),
  value_delta        NUMERIC(20,4) NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT chk_stock_movements_value_sign CHECK (
    (quantity_delta > 0 AND value_delta >= 0)
    OR (quantity_delta < 0 AND value_delta <= 0)
  )
);

COMMENT ON TABLE public.stock_movements IS
  'Append-only stock movement ledger. One movement per transaction item allocation; never updated or deleted.';

-- Master Spec D4 required indexes
CREATE INDEX idx_stock_movements_product_created
  ON public.stock_movements (product_id, created_at DESC, id);

CREATE INDEX idx_stock_movements_location_created
  ON public.stock_movements (location_id, created_at DESC);

CREATE INDEX idx_stock_movements_batch
  ON public.stock_movements (product_id, location_id, batch_id)
  WHERE batch_id IS NOT NULL;

CREATE INDEX idx_stock_movements_transaction_id
  ON public.stock_movements (transaction_id);

CREATE OR REPLACE FUNCTION private.validate_stock_movement()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_rec RECORD;
BEGIN
  SELECT
    iti.transaction_id,
    iti.product_id,
    iti.location_id,
    iti.movement_direction,
    a.batch_id,
    a.allocated_quantity
  INTO v_rec
  FROM public.inventory_transaction_item_allocations AS a
  JOIN public.inventory_transaction_items AS iti ON iti.id = a.transaction_item_id
  WHERE a.id = NEW.allocation_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23503',
        MESSAGE = 'Referenced allocation_id does not exist.';
  END IF;

  IF NEW.transaction_id <> v_rec.transaction_id
     OR NEW.product_id <> v_rec.product_id
     OR NEW.location_id <> v_rec.location_id
     OR NEW.batch_id IS DISTINCT FROM v_rec.batch_id THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'stock_movements metadata must match its parent allocation and transaction item.';
  END IF;

  IF NEW.quantity_delta <> (v_rec.movement_direction * v_rec.allocated_quantity) THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'stock_movements.quantity_delta must equal movement_direction * allocated_quantity.';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_stock_movements_validate
  BEFORE INSERT ON public.stock_movements
  FOR EACH ROW
  EXECUTE FUNCTION private.validate_stock_movement();

CREATE TRIGGER trg_stock_movements_append_only
  BEFORE UPDATE OR DELETE ON public.stock_movements
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_mutation();

-- -----------------------------------------------------------------------------
-- Deferred Transaction-Commit Invariants (Master Spec D3 & D5)
-- 1) Sum of allocations equals item.base_quantity
-- 2) Every allocation has exactly one stock_movements row upon commit
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.verify_tx_item_allocation_sum()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_item_id       UUID;
  v_base_quantity NUMERIC(18,4);
  v_alloc_sum     NUMERIC(18,4);
BEGIN
  IF TG_TABLE_NAME = 'inventory_transaction_items' THEN
    v_item_id := NEW.id;
  ELSE
    v_item_id := NEW.transaction_item_id;
  END IF;

  SELECT iti.base_quantity
  INTO v_base_quantity
  FROM public.inventory_transaction_items AS iti
  WHERE iti.id = v_item_id;

  IF v_base_quantity IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(pg_catalog.sum(a.allocated_quantity), 0)
  INTO v_alloc_sum
  FROM public.inventory_transaction_item_allocations AS a
  WHERE a.transaction_item_id = v_item_id;

  IF v_alloc_sum <> v_base_quantity THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = pg_catalog.format(
          'Transaction item %s allocation sum (%s) must equal base_quantity (%s).',
          v_item_id,
          v_alloc_sum,
          v_base_quantity
        );
  END IF;

  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION private.verify_allocation_has_movement()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.stock_movements AS sm
    WHERE sm.allocation_id = NEW.id
  ) THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = pg_catalog.format(
          'Allocation %s must have a matching stock_movements record before commit.',
          NEW.id
        );
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER trg_tx_items_verify_allocations
  AFTER INSERT ON public.inventory_transaction_items
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION private.verify_tx_item_allocation_sum();

CREATE CONSTRAINT TRIGGER trg_allocations_verify_sum
  AFTER INSERT ON public.inventory_transaction_item_allocations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION private.verify_tx_item_allocation_sum();

CREATE CONSTRAINT TRIGGER trg_allocations_verify_movement
  AFTER INSERT ON public.inventory_transaction_item_allocations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION private.verify_allocation_has_movement();

-- -----------------------------------------------------------------------------
-- 16. public.inventory_balances — Materialized current balance per product/location
-- -----------------------------------------------------------------------------
CREATE TABLE public.inventory_balances (
  product_id        UUID NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  location_id       UUID NOT NULL REFERENCES public.locations(id) ON DELETE RESTRICT,
  quantity_on_hand  NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (quantity_on_hand >= 0),
  average_unit_cost NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (average_unit_cost >= 0),
  total_value       NUMERIC(20,4) NOT NULL DEFAULT 0 CHECK (total_value >= 0),
  version           BIGINT NOT NULL DEFAULT 0 CHECK (version >= 0),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (product_id, location_id),
  CONSTRAINT chk_inventory_balances_zero_policy CHECK (
    quantity_on_hand > 0 OR total_value = 0
  )
);

CREATE INDEX idx_inventory_balances_location_qty
  ON public.inventory_balances (location_id, quantity_on_hand);

CREATE TRIGGER trg_inventory_balances_touch_updated_at
  BEFORE UPDATE ON public.inventory_balances
  FOR EACH ROW
  EXECUTE FUNCTION private.touch_updated_at();

-- -----------------------------------------------------------------------------
-- 17. public.batch_inventory_balances — Per-batch balance for expiry products
-- -----------------------------------------------------------------------------
CREATE TABLE public.batch_inventory_balances (
  product_id       UUID NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  location_id      UUID NOT NULL REFERENCES public.locations(id) ON DELETE RESTRICT,
  batch_id         UUID NOT NULL REFERENCES public.stock_batches(id) ON DELETE RESTRICT,
  quantity_on_hand NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (quantity_on_hand >= 0),
  version          BIGINT NOT NULL DEFAULT 0 CHECK (version >= 0),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (product_id, location_id, batch_id)
);

CREATE INDEX idx_batch_inventory_balances_batch_id
  ON public.batch_inventory_balances (batch_id);

CREATE INDEX idx_batch_inventory_balances_location_product
  ON public.batch_inventory_balances (location_id, product_id);

CREATE OR REPLACE FUNCTION private.validate_batch_inventory_balance()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_batch_product_id UUID;
  v_tracks_expiry    BOOLEAN;
BEGIN
  SELECT sb.product_id, p.tracks_expiry
  INTO v_batch_product_id, v_tracks_expiry
  FROM public.stock_batches AS sb
  JOIN public.products AS p ON p.id = sb.product_id
  WHERE sb.id = NEW.batch_id;

  IF v_batch_product_id IS NULL OR v_batch_product_id <> NEW.product_id THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'batch_inventory_balances.batch_id must belong to product_id.';
  END IF;

  IF NOT v_tracks_expiry THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23514',
        MESSAGE = 'batch_inventory_balances is only permitted for expiry-tracked products.';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_batch_inventory_balances_validate
  BEFORE INSERT OR UPDATE OF product_id, batch_id ON public.batch_inventory_balances
  FOR EACH ROW
  EXECUTE FUNCTION private.validate_batch_inventory_balance();

CREATE TRIGGER trg_batch_inventory_balances_touch_updated_at
  BEFORE UPDATE ON public.batch_inventory_balances
  FOR EACH ROW
  EXECUTE FUNCTION private.touch_updated_at();

-- -----------------------------------------------------------------------------
-- 18. public.stock_counts — Stock opname sessions
-- -----------------------------------------------------------------------------
CREATE TABLE public.stock_counts (
  id                    UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  count_number          TEXT NOT NULL UNIQUE CHECK (
    pg_catalog.char_length(pg_catalog.btrim(count_number)) BETWEEN 1 AND 64
  ),
  location_id           UUID NOT NULL REFERENCES public.locations(id) ON DELETE RESTRICT,
  status                TEXT NOT NULL DEFAULT 'draft' CHECK (
    status IN ('draft', 'counting', 'posted', 'cancelled')
  ),
  notes                 TEXT CHECK (notes IS NULL OR pg_catalog.char_length(notes) <= 2000),
  started_at            TIMESTAMPTZ,
  completed_at          TIMESTAMPTZ,
  created_by            UUID NOT NULL REFERENCES public.profiles(user_id) ON DELETE RESTRICT,
  posted_by             UUID REFERENCES public.profiles(user_id) ON DELETE RESTRICT,
  posted_transaction_id UUID UNIQUE REFERENCES public.inventory_transactions(id) ON DELETE RESTRICT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT chk_stock_counts_posting_consistency CHECK (
    (status = 'posted' AND posted_by IS NOT NULL AND completed_at IS NOT NULL)
    OR (status <> 'posted' AND posted_by IS NULL AND posted_transaction_id IS NULL)
  )
);

CREATE INDEX idx_stock_counts_location_id
  ON public.stock_counts (location_id);

CREATE INDEX idx_stock_counts_status_created
  ON public.stock_counts (status, created_at DESC);

CREATE INDEX idx_stock_counts_created_by
  ON public.stock_counts (created_by);

CREATE OR REPLACE FUNCTION private.protect_finalized_stock_count()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF OLD.status IN ('posted', 'cancelled') THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '42501',
        MESSAGE = pg_catalog.format(
          'Stock count %s has status %s and cannot be modified or deleted.',
          OLD.id,
          OLD.status
        );
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_stock_counts_protect_final
  BEFORE UPDATE OR DELETE ON public.stock_counts
  FOR EACH ROW
  EXECUTE FUNCTION private.protect_finalized_stock_count();

CREATE TRIGGER trg_stock_counts_touch_updated_at
  BEFORE UPDATE ON public.stock_counts
  FOR EACH ROW
  EXECUTE FUNCTION private.touch_updated_at();

-- -----------------------------------------------------------------------------
-- 19. public.stock_count_items — Snapshot + counted quantities per item/batch
-- -----------------------------------------------------------------------------
CREATE TABLE public.stock_count_items (
  id                       UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  stock_count_id           UUID NOT NULL REFERENCES public.stock_counts(id) ON DELETE CASCADE,
  product_id               UUID NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  batch_id                 UUID REFERENCES public.stock_batches(id) ON DELETE RESTRICT,
  system_quantity_snapshot NUMERIC(18,4) NOT NULL CHECK (system_quantity_snapshot >= 0),
  counted_quantity         NUMERIC(18,4) CHECK (counted_quantity IS NULL OR counted_quantity >= 0),
  variance_quantity        NUMERIC(18,4) GENERATED ALWAYS AS (
    CASE
      WHEN counted_quantity IS NULL THEN NULL
      ELSE counted_quantity - system_quantity_snapshot
    END
  ) STORED,
  balance_version_snapshot BIGINT NOT NULL DEFAULT 0 CHECK (balance_version_snapshot >= 0),
  notes                    TEXT CHECK (notes IS NULL OR pg_catalog.char_length(notes) <= 1000),
  counted_at               TIMESTAMPTZ,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE UNIQUE INDEX uq_stock_count_items_product
  ON public.stock_count_items (stock_count_id, product_id)
  WHERE batch_id IS NULL;

CREATE UNIQUE INDEX uq_stock_count_items_batch
  ON public.stock_count_items (stock_count_id, product_id, batch_id)
  WHERE batch_id IS NOT NULL;

CREATE INDEX idx_stock_count_items_product_id
  ON public.stock_count_items (product_id);

CREATE INDEX idx_stock_count_items_batch_id
  ON public.stock_count_items (batch_id)
  WHERE batch_id IS NOT NULL;

CREATE OR REPLACE FUNCTION private.validate_stock_count_item()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_count_id         UUID;
  v_status           TEXT;
  v_tracks_expiry    BOOLEAN;
  v_batch_product_id UUID;
BEGIN
  v_count_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.stock_count_id ELSE NEW.stock_count_id END;

  SELECT sc.status
  INTO v_status
  FROM public.stock_counts AS sc
  WHERE sc.id = v_count_id;

  IF v_status IN ('posted', 'cancelled') THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '42501',
        MESSAGE = pg_catalog.format(
          'Cannot modify stock_count_items for %s stock count.',
          v_status
        );
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  SELECT p.tracks_expiry
  INTO v_tracks_expiry
  FROM public.products AS p
  WHERE p.id = NEW.product_id;

  IF v_tracks_expiry IS NULL THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23503',
        MESSAGE = 'Referenced product does not exist.';
  END IF;

  IF v_tracks_expiry THEN
    IF NEW.batch_id IS NULL THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = 'batch_id is required in stock_count_items for expiry-tracked products.';
    END IF;

    SELECT sb.product_id
    INTO v_batch_product_id
    FROM public.stock_batches AS sb
    WHERE sb.id = NEW.batch_id;

    IF v_batch_product_id IS NULL OR v_batch_product_id <> NEW.product_id THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = 'stock_count_items.batch_id must belong to product_id.';
    END IF;
  ELSE
    IF NEW.batch_id IS NOT NULL THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = 'stock_count_items.batch_id must be NULL for non-expiry products.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_stock_count_items_validate
  BEFORE INSERT OR UPDATE OR DELETE ON public.stock_count_items
  FOR EACH ROW
  EXECUTE FUNCTION private.validate_stock_count_item();

CREATE TRIGGER trg_stock_count_items_touch_updated_at
  BEFORE UPDATE ON public.stock_count_items
  FOR EACH ROW
  EXECUTE FUNCTION private.touch_updated_at();

-- -----------------------------------------------------------------------------
-- Cross-table Product History Protection Trigger (Master Spec D3 & F2)
-- Blocks:
--   1) Physical delete of products with any inventory/opname history
--   2) Changing base_unit_id once inventory history exists
--   3) Changing tracks_expiry once history, batches, or positive stock exist
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.protect_product_history()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_has_history BOOLEAN;
  v_has_batches BOOLEAN;
  v_has_stock   BOOLEAN;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT (
      EXISTS (SELECT 1 FROM public.stock_movements WHERE product_id = OLD.id)
      OR EXISTS (SELECT 1 FROM public.inventory_transaction_items WHERE product_id = OLD.id)
      OR EXISTS (SELECT 1 FROM public.stock_batches WHERE product_id = OLD.id)
      OR EXISTS (SELECT 1 FROM public.stock_count_items WHERE product_id = OLD.id)
    )
    INTO v_has_history;

    IF v_has_history THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '42501',
          MESSAGE = 'Products with inventory history cannot be physically deleted; archive the product instead.';
    END IF;

    RETURN OLD;
  END IF;

  IF NEW.base_unit_id IS DISTINCT FROM OLD.base_unit_id THEN
    SELECT (
      EXISTS (SELECT 1 FROM public.stock_movements WHERE product_id = OLD.id)
      OR EXISTS (SELECT 1 FROM public.inventory_transaction_items WHERE product_id = OLD.id)
    )
    INTO v_has_history;

    IF v_has_history THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = 'base_unit_id cannot be changed after inventory history exists.';
    END IF;
  END IF;

  IF NEW.tracks_expiry IS DISTINCT FROM OLD.tracks_expiry THEN
    SELECT (
      EXISTS (SELECT 1 FROM public.stock_movements WHERE product_id = OLD.id)
      OR EXISTS (SELECT 1 FROM public.inventory_transaction_items WHERE product_id = OLD.id)
    )
    INTO v_has_history;

    SELECT EXISTS (SELECT 1 FROM public.stock_batches WHERE product_id = OLD.id)
    INTO v_has_batches;

    SELECT (
      EXISTS (SELECT 1 FROM public.inventory_balances WHERE product_id = OLD.id AND quantity_on_hand > 0)
      OR EXISTS (SELECT 1 FROM public.batch_inventory_balances WHERE product_id = OLD.id AND quantity_on_hand > 0)
    )
    INTO v_has_stock;

    IF v_has_history OR v_has_batches OR v_has_stock THEN
      RAISE EXCEPTION
        USING
          ERRCODE = '23514',
          MESSAGE = 'tracks_expiry cannot be changed once product has batches, stock, or inventory history.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_products_protect_history
  BEFORE UPDATE OF base_unit_id, tracks_expiry OR DELETE ON public.products
  FOR EACH ROW
  EXECUTE FUNCTION private.protect_product_history();
