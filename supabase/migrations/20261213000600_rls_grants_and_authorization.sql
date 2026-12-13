-- =============================================================================
-- Migration 000600: Row Level Security (RLS), Explicit Grants & Authorization
-- Master Spec E2 & K:
-- - Enable RLS on every exposed business table (and internal tables).
-- - Zero anonymous access to any business record.
-- - Explicit REVOKE + least-privilege GRANT (RLS alone is not authorization).
-- - Zero direct client mutations to ledger, balances, feature_flags, or audit_logs.
-- - Zero direct access to private schema tables.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Enable RLS on all 26 tables (22 public + 4 private)
-- -----------------------------------------------------------------------------
ALTER TABLE public.profiles                              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_settings                     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feature_flags                         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories                            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.units                                 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products                              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_barcodes                      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_unit_conversions              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.suppliers                             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.locations                             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_batches                         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_transactions                ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_transaction_items           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_transaction_item_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_movements                       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_balances                    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.batch_inventory_balances              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_counts                          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_count_items                     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_jobs                           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.backup_history                        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs                            ENABLE ROW LEVEL SECURITY;

ALTER TABLE private.import_job_rows                      ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.restore_sessions                     ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.restore_staging_records              ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.system_operations                    ENABLE ROW LEVEL SECURITY;

-- -----------------------------------------------------------------------------
-- 2. Revoke default permissive grants from PUBLIC, anon, and authenticated
-- -----------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon, authenticated;

REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL TABLES IN SCHEMA private FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA private FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA private FROM PUBLIC, anon, authenticated;

-- Revoke PostgreSQL's global default EXECUTE grant on future functions for the
-- migration-owner role (postgres). Per-schema REVOKE does NOT override global defaults.
-- Future public RPC entry points MUST still explicitly REVOKE ALL FROM PUBLIC, anon, authenticated
-- and GRANT EXECUTE only to authenticated where required.
ALTER DEFAULT PRIVILEGES
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Prevent future public objects created by postgres from auto-granting to anon/authenticated
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;

-- Ensure service_role retains administrative access (used ONLY by local bootstrap CLI)
GRANT USAGE ON SCHEMA public, private TO service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public, private TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public, private TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public, private TO service_role;

-- -----------------------------------------------------------------------------
-- 3. Grant minimal EXECUTE privileges for Owner RLS evaluation ONLY
-- -----------------------------------------------------------------------------
-- Only boolean RLS predicates (private.is_owner, private.is_maintenance_active) are
-- granted to authenticated. Internal RPC helpers (private.require_owner,
-- private.assert_not_in_maintenance, private.write_audit_log) remain inaccessible
-- directly to anon/authenticated and are invoked exclusively from SECURITY DEFINER
-- public RPC entry points (owned by postgres) or service_role.
GRANT USAGE ON SCHEMA private TO authenticated;
GRANT EXECUTE ON FUNCTION private.is_owner() TO authenticated;
GRANT EXECUTE ON FUNCTION private.is_maintenance_active() TO authenticated;

-- -----------------------------------------------------------------------------
-- 4. Explicit least-privilege table/column grants for authenticated Owner
-- -----------------------------------------------------------------------------

-- Identity & configuration
GRANT SELECT, UPDATE (full_name, preferred_language) ON public.profiles TO authenticated;
GRANT SELECT, UPDATE (
  business_name,
  business_type,
  address,
  phone,
  email,
  logo_path,
  currency_code,
  timezone,
  expiry_warning_days,
  onboarding_step,
  onboarding_completed,
  onboarding_completed_at
) ON public.business_settings TO authenticated;
-- feature_flags: read-only directly; mutated exclusively through public.rpc_set_feature_enabled
-- (formally deferred to Milestone 2: SECURITY DEFINER, SET search_path = '', explicit REVOKE
-- PUBLIC/anon + GRANT authenticated, enforces private.require_owner(),
-- private.assert_not_in_maintenance(), and records changes via private.write_audit_log()).
GRANT SELECT ON public.feature_flags TO authenticated;

-- Product & master management
GRANT SELECT, INSERT, UPDATE, DELETE ON public.categories TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.units TO authenticated;
-- products: no DELETE (archive only; history protection trigger also enforces)
GRANT SELECT, INSERT, UPDATE ON public.products TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.product_barcodes TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.product_unit_conversions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.suppliers TO authenticated;
-- locations: single default active location in V1; allow renaming/address updates only
GRANT SELECT, UPDATE (name, address) ON public.locations TO authenticated;

-- Inventory engine: STRICTLY READ-ONLY for direct client queries.
-- All mutations MUST execute via atomic SECURITY DEFINER RPCs.
GRANT SELECT ON public.stock_batches TO authenticated;
GRANT SELECT ON public.inventory_transactions TO authenticated;
GRANT SELECT ON public.inventory_transaction_items TO authenticated;
GRANT SELECT ON public.inventory_transaction_item_allocations TO authenticated;
GRANT SELECT ON public.stock_movements TO authenticated;
GRANT SELECT ON public.inventory_balances TO authenticated;
GRANT SELECT ON public.batch_inventory_balances TO authenticated;

-- Stock opname: editable only while draft/counting (posting happens via RPC)
GRANT SELECT, INSERT, UPDATE, DELETE ON public.stock_counts TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.stock_count_items TO authenticated;

-- Import, backup, audit: read-only directly; managed via privileged RPCs
GRANT SELECT ON public.import_jobs TO authenticated;
GRANT SELECT ON public.backup_history TO authenticated;
GRANT SELECT ON public.audit_logs TO authenticated;

-- -----------------------------------------------------------------------------
-- 5. RLS Policies (TO authenticated; zero policies for anon; zero for private.*)
-- -----------------------------------------------------------------------------

-- 1. profiles
CREATE POLICY profiles_owner_select
  ON public.profiles FOR SELECT TO authenticated
  USING (private.is_owner() AND user_id = (SELECT auth.uid()));

CREATE POLICY profiles_owner_update
  ON public.profiles FOR UPDATE TO authenticated
  USING (private.is_owner() AND user_id = (SELECT auth.uid()))
  WITH CHECK (private.is_owner() AND user_id = (SELECT auth.uid()) AND role = 'owner');

-- 2. business_settings
CREATE POLICY business_settings_owner_select
  ON public.business_settings FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY business_settings_owner_update
  ON public.business_settings FOR UPDATE TO authenticated
  USING (private.is_owner() AND id = 1)
  WITH CHECK (private.is_owner() AND id = 1);

-- 3. feature_flags (SELECT only)
CREATE POLICY feature_flags_owner_select
  ON public.feature_flags FOR SELECT TO authenticated
  USING (private.is_owner());

-- 4. categories
CREATE POLICY categories_owner_select
  ON public.categories FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY categories_owner_insert
  ON public.categories FOR INSERT TO authenticated
  WITH CHECK (private.is_owner());

CREATE POLICY categories_owner_update
  ON public.categories FOR UPDATE TO authenticated
  USING (private.is_owner())
  WITH CHECK (private.is_owner());

CREATE POLICY categories_owner_delete
  ON public.categories FOR DELETE TO authenticated
  USING (private.is_owner());

-- 5. units
CREATE POLICY units_owner_select
  ON public.units FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY units_owner_insert
  ON public.units FOR INSERT TO authenticated
  WITH CHECK (private.is_owner());

CREATE POLICY units_owner_update
  ON public.units FOR UPDATE TO authenticated
  USING (private.is_owner())
  WITH CHECK (private.is_owner());

-- 6. products
CREATE POLICY products_owner_select
  ON public.products FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY products_owner_insert
  ON public.products FOR INSERT TO authenticated
  WITH CHECK (private.is_owner());

CREATE POLICY products_owner_update
  ON public.products FOR UPDATE TO authenticated
  USING (private.is_owner())
  WITH CHECK (private.is_owner());

-- 7. product_barcodes
CREATE POLICY product_barcodes_owner_select
  ON public.product_barcodes FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY product_barcodes_owner_insert
  ON public.product_barcodes FOR INSERT TO authenticated
  WITH CHECK (private.is_owner());

CREATE POLICY product_barcodes_owner_update
  ON public.product_barcodes FOR UPDATE TO authenticated
  USING (private.is_owner())
  WITH CHECK (private.is_owner());

CREATE POLICY product_barcodes_owner_delete
  ON public.product_barcodes FOR DELETE TO authenticated
  USING (private.is_owner());

-- 8. product_unit_conversions
CREATE POLICY product_unit_conversions_owner_select
  ON public.product_unit_conversions FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY product_unit_conversions_owner_insert
  ON public.product_unit_conversions FOR INSERT TO authenticated
  WITH CHECK (private.is_owner());

CREATE POLICY product_unit_conversions_owner_update
  ON public.product_unit_conversions FOR UPDATE TO authenticated
  USING (private.is_owner())
  WITH CHECK (private.is_owner());

CREATE POLICY product_unit_conversions_owner_delete
  ON public.product_unit_conversions FOR DELETE TO authenticated
  USING (private.is_owner());

-- 9. suppliers
CREATE POLICY suppliers_owner_select
  ON public.suppliers FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY suppliers_owner_insert
  ON public.suppliers FOR INSERT TO authenticated
  WITH CHECK (private.is_owner());

CREATE POLICY suppliers_owner_update
  ON public.suppliers FOR UPDATE TO authenticated
  USING (private.is_owner())
  WITH CHECK (private.is_owner());

CREATE POLICY suppliers_owner_delete
  ON public.suppliers FOR DELETE TO authenticated
  USING (private.is_owner());

-- 10. locations
CREATE POLICY locations_owner_select
  ON public.locations FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY locations_owner_update
  ON public.locations FOR UPDATE TO authenticated
  USING (private.is_owner())
  WITH CHECK (private.is_owner());

-- 11-17. Inventory engine tables (SELECT only for Owner)
CREATE POLICY stock_batches_owner_select
  ON public.stock_batches FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY inventory_transactions_owner_select
  ON public.inventory_transactions FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY inventory_transaction_items_owner_select
  ON public.inventory_transaction_items FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY inventory_transaction_item_allocations_owner_select
  ON public.inventory_transaction_item_allocations FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY stock_movements_owner_select
  ON public.stock_movements FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY inventory_balances_owner_select
  ON public.inventory_balances FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY batch_inventory_balances_owner_select
  ON public.batch_inventory_balances FOR SELECT TO authenticated
  USING (private.is_owner());

-- 18. stock_counts (draft/counting editable; cannot self-post directly)
CREATE POLICY stock_counts_owner_select
  ON public.stock_counts FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY stock_counts_owner_insert
  ON public.stock_counts FOR INSERT TO authenticated
  WITH CHECK (
    private.is_owner()
    AND status IN ('draft', 'counting')
    AND created_by = (SELECT auth.uid())
    AND posted_by IS NULL
    AND posted_transaction_id IS NULL
  );

CREATE POLICY stock_counts_owner_update
  ON public.stock_counts FOR UPDATE TO authenticated
  USING (private.is_owner() AND status IN ('draft', 'counting'))
  WITH CHECK (
    private.is_owner()
    AND status IN ('draft', 'counting', 'cancelled')
    AND posted_by IS NULL
    AND posted_transaction_id IS NULL
  );

CREATE POLICY stock_counts_owner_delete
  ON public.stock_counts FOR DELETE TO authenticated
  USING (private.is_owner() AND status = 'draft');

-- 19. stock_count_items (editable only when parent count is draft/counting)
CREATE POLICY stock_count_items_owner_select
  ON public.stock_count_items FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY stock_count_items_owner_insert
  ON public.stock_count_items FOR INSERT TO authenticated
  WITH CHECK (
    private.is_owner()
    AND EXISTS (
      SELECT 1
      FROM public.stock_counts AS sc
      WHERE sc.id = stock_count_id
        AND sc.status IN ('draft', 'counting')
    )
  );

CREATE POLICY stock_count_items_owner_update
  ON public.stock_count_items FOR UPDATE TO authenticated
  USING (
    private.is_owner()
    AND EXISTS (
      SELECT 1
      FROM public.stock_counts AS sc
      WHERE sc.id = stock_count_id
        AND sc.status IN ('draft', 'counting')
    )
  )
  WITH CHECK (
    private.is_owner()
    AND EXISTS (
      SELECT 1
      FROM public.stock_counts AS sc
      WHERE sc.id = stock_count_id
        AND sc.status IN ('draft', 'counting')
    )
  );

CREATE POLICY stock_count_items_owner_delete
  ON public.stock_count_items FOR DELETE TO authenticated
  USING (
    private.is_owner()
    AND EXISTS (
      SELECT 1
      FROM public.stock_counts AS sc
      WHERE sc.id = stock_count_id
        AND sc.status IN ('draft', 'counting')
    )
  );

-- 20, 22, 23. Import, backup, audit (SELECT only for Owner)
CREATE POLICY import_jobs_owner_select
  ON public.import_jobs FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY backup_history_owner_select
  ON public.backup_history FOR SELECT TO authenticated
  USING (private.is_owner());

CREATE POLICY audit_logs_owner_select
  ON public.audit_logs FOR SELECT TO authenticated
  USING (private.is_owner());
