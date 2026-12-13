# StockWise — Milestone 1 Implementation Report (Database & Security)

- **Project:** StockWise — Self-hosted UMKM Inventory Management System
- **Milestone:** Milestone 1 — Database & Security
- **Date:** 2026-12-13
- **Git Branch:** `main`
- **Base M0 Commit:** `0bdb213` (`chore: establish StockWise M0 foundation`)
- **Dependency Checkpoint Commit:** `1107ba4` (`chore: add Supabase CLI development dependency`)
- **Status:** Completed and verified locally on Docker-backed Supabase stack (uncommitted working tree pending review; no remote Supabase project created or linked; Milestone 2 not started).

---

## 1. Part A — Dependency Checkpoint Summary

Before starting Milestone 1, the working tree changes introduced by installing Supabase CLI were audited:

- **Modified files:** `package.json`, `package-lock.json`
- **Dependency diff in `package.json`:**
  - Added `supabase`: `^3.6.0` (`devDependencies`)
  - Updated `zod`: `^3.24.4` → `^4.6.7` (`dependencies`)
  - Updated `vitest`: `^3.1.3` → `^5.1.2` (`devDependencies`)
- **Verification before commit:**
  - `npm ls --depth=0`: exited with code `0` (lockfile consistent with `package.json` and `node_modules`).
  - `npx supabase --version`: `3.6.0`.
  - `npm audit`: `found 0 vulnerabilities`.
  - Secret scan across `package.json` and `package-lock.json`: `0` credentials detected (only a SHA-512 package integrity hash substring matched `eyJ`).
  - `npm run check`: Prettier, ESLint, `tsc --noEmit`, and Vitest (`5` files, `17/17` tests) all passed.
- **Separate commit created (M0 not amended):**
  ```text
  [main 1107ba4] chore: add Supabase CLI development dependency
   2 files changed, 435 insertions(+), 358 deletions(-)
  ```

---

## 2. Part B — Local Supabase Initialization

- Inspected existing `supabase/` directory (`migrations/.gitkeep`, `tests/.gitkeep`, `.temp/cli-latest`). No `config.toml` or `config.jsonc` existed.
- Executed `npx supabase init` (Supabase CLI `v3.6.0`), which generated `supabase/config.jsonc`, `supabase/.gitignore`, and `supabase/README.md` without overwriting existing files.
- Hardened and tuned `supabase/config.jsonc` for StockWise V1 security invariants and local Docker memory efficiency:
  - `api.schemas`: `["public"]` (`private` schema is never exposed via PostgREST; `graphql_public` removed).
  - `api.auto_expose_new_tables`: `false` (requires explicit least-privilege `GRANT`s on all new `public` objects created by `postgres`, compatible with Supabase CLI `v3.6.0`).
  - `auth.enable_signup`: `false` (no public signup).
  - `auth.enable_anonymous_sign_ins`: `false`.
  - `auth.minimum_password_length`: `8`.
  - `auth.additional_redirect_urls`: local `http://localhost:3000`, `http://127.0.0.1:3000`, `/id/login`, `/en/login`.
  - Disabled unused local services (`realtime`, `edge_runtime`, `analytics`, `storage.vector`) to keep Docker memory usage well within the 7.42 GiB allocation.

---

## 3. Complete Database Schema Summary (26 Tables)

All 26 tables specified in Master Technical Spec Section D2/D3 are implemented with UUID primary keys (except singleton tables `business_settings` and `system_operations` using `SMALLINT PRIMARY KEY CHECK (id = 1)`), `TIMESTAMPTZ` timestamps, `DATE` business dates, and `NUMERIC` types for quantities and monetary values.

Tables are segregated across two schemas:

- **`public` (22 tables):** Exposed business/configuration tables protected by Row Level Security (RLS) and explicit least-privilege `GRANT`/`REVOKE`.
- **`private` (4 tables):** Non-exposed internal staging and system-guard tables; inaccessible to PostgREST, `anon`, and `authenticated`.

### Identity & Configuration (3 tables — `public`)

| #   | Table                      | Key Columns & Invariants                                                                                                                                                                                                                                                                                                                                                                    |
| --- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `public.profiles`          | `user_id` PK FK `auth.users(id)`, `full_name`, `role CHECK (role = 'owner')`, `preferred_language IN ('id','en')`. Hard single-Owner invariant via `CREATE UNIQUE INDEX uq_profiles_single_owner ON public.profiles ((true))`.                                                                                                                                                              |
| 2   | `public.business_settings` | Singleton `id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1)`, `business_name` (defaults `''`; no placeholder), `business_type`, `currency_code IN ('IDR','USD','SGD','MYR')`, `timezone` (`Asia/Jakarta`), `expiry_warning_days`, `onboarding_step` (`1..5`), `onboarding_completed`, `onboarding_completed_at`. CHECK constraint forbids completing onboarding with blank `business_name`. |
| 3   | `public.feature_flags`     | `feature_key` PK restricted to `('barcode_scanner','expiry_tracking','import_export','backup_restore')`, `enabled`, `config JSONB`, `updated_at`, `updated_by` FK `profiles`. Core Inventory and PWA are excluded (always on).                                                                                                                                                              |

### Product & Master Data (7 tables — `public`)

| #   | Table                             | Key Columns & Invariants                                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 4   | `public.categories`               | `id` UUID PK, case-insensitive unique `name`, nullable self-FK `parent_id` (`ON DELETE RESTRICT`), `is_active`. `CHECK (parent_id <> id)` + `trg_categories_prevent_cycle` blocks multi-hop hierarchy cycles.                                                                                                                                                                                                                  |
| 5   | `public.units`                    | `id` UUID PK, case-insensitive unique `code` and `name`, `symbol`, `dimension IN ('count','mass','volume','length','area','other')`, `allows_decimal`, `is_active`.                                                                                                                                                                                                                                                            |
| 6   | `public.products`                 | `id` UUID PK, case-insensitive unique `sku`, `name`, `category_id` FK, `base_unit_id` FK, `purchase_price >= 0`, `selling_price >= 0` (reference only), `min_stock_level >= 0`, `tracks_expiry`, `image_path`, `is_active`, `archived_at` (consistency CHECK). Trigger `trg_products_protect_history` blocks physical deletion, `base_unit_id` changes, and `tracks_expiry` changes once history/batches/positive stock exist. |
| 7   | `public.product_barcodes`         | `id` UUID PK, `product_id` FK `CASCADE`, `barcode TEXT UNIQUE` (preserves leading zeros, trimmed), `is_primary`. Partial unique index `uq_product_barcodes_one_primary` enforces at most one primary barcode per product.                                                                                                                                                                                                      |
| 8   | `public.product_unit_conversions` | `id` UUID PK, `product_id` FK `CASCADE`, `from_unit_id` FK `RESTRICT`, `conversion_factor NUMERIC(18,6) > 0`, unique `(product_id, from_unit_id)`. Trigger `trg_product_unit_conversions_validate` rejects duplicating `base_unit_id` and enforces matching unit `dimension`.                                                                                                                                                  |
| 9   | `public.suppliers`                | `id` UUID PK, `name`, `contact_person`, `phone`, `email`, `address`, `notes`, `is_active`. Referenced via `ON DELETE RESTRICT` by transactions and batches.                                                                                                                                                                                                                                                                    |
| 10  | `public.locations`                | `id` UUID PK, `name`, case-insensitive unique `code`, `address`, `is_default`, `is_active`. Partial unique indexes enforce one default location (`uq_locations_single_default`) and one active V1 location (`uq_locations_v1_single_active`).                                                                                                                                                                                  |

### Inventory Engine (7 tables — `public`)

| #   | Table                                           | Key Columns & Invariants                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 11  | `public.stock_batches`                          | `id` UUID PK, `product_id` FK, `batch_number`, `manufactured_date`, `expiry_date`, `supplier_id` FK, `received_at`. Unique `(product_id, batch_number)`. FEFO index `(product_id, expiry_date ASC, received_at ASC, id ASC)`. Trigger `trg_stock_batches_validate` requires `products.tracks_expiry = true` and `expiry_date IS NOT NULL`.                                                                                                                                                                                     |
| 12  | `public.inventory_transactions`                 | `id` UUID PK, unique `transaction_number`, `transaction_type IN ('opening_stock','stock_in','stock_out','adjustment','stock_count_adjustment','reversal')`, `supplier_id`, `reference_number`, `reason_code`, `notes`, `created_by`, `posted_by`, `posted_at`, unique `idempotency_key`, `request_hash`, unique `reversal_of_transaction_id`. Enforces valid `reason_code` on `stock_out`, mandatory `reason_code` + `notes` on `adjustment`, reversal link integrity, and strict immutability (`private.prevent_mutation()`). |
| 13  | `public.inventory_transaction_items`            | `id` UUID PK, `transaction_id` FK, `product_id` FK, `location_id` FK, `entered_quantity > 0`, `entered_unit_id` FK, `conversion_factor_snapshot > 0`, `base_quantity > 0` (checked against `round(entered_quantity * conversion_factor_snapshot, 4)`), `movement_direction IN (-1, 1)`, `unit_cost >= 0`. Immutable + deferred allocation-sum constraint trigger.                                                                                                                                                              |
| 14  | `public.inventory_transaction_item_allocations` | `id` UUID PK, `transaction_item_id` FK, nullable `batch_id` FK, `allocated_quantity > 0`. Partial unique indexes for `(transaction_item_id, batch_id)` and null-batch per item. Trigger enforces batch requirement vs `products.tracks_expiry` and batch ownership; immutable; deferred triggers verify allocation sum equals `base_quantity` and matching `stock_movements` record exists before commit.                                                                                                                      |
| 15  | `public.stock_movements`                        | `id` UUID PK, unique `allocation_id` FK, `transaction_id` FK, `product_id` FK, `location_id` FK, nullable `batch_id` FK, `quantity_delta <> 0`, `unit_cost_snapshot >= 0`, `value_delta` (sign consistent with `quantity_delta`). Indexed by `(product_id, created_at DESC, id)` and `(location_id, created_at DESC)`. Trigger validates parent allocation/item metadata and exact signed quantity; strictly append-only (`private.prevent_mutation()`).                                                                       |
| 16  | `public.inventory_balances`                     | Composite PK `(product_id, location_id)`, `quantity_on_hand >= 0`, `average_unit_cost >= 0`, `total_value >= 0`, `version >= 0`, `updated_at`. Zero-balance CHECK: `quantity_on_hand > 0 OR total_value = 0`.                                                                                                                                                                                                                                                                                                                  |
| 17  | `public.batch_inventory_balances`               | Composite PK `(product_id, location_id, batch_id)`, `quantity_on_hand >= 0`, `version >= 0`, `updated_at`. Trigger enforces `batch.product_id = product_id` and `products.tracks_expiry = true`.                                                                                                                                                                                                                                                                                                                               |

### Stock Opname (2 tables — `public`)

| #   | Table                      | Key Columns & Invariants                                                                                                                                                                                                                                                                                                                                                                                      |
| --- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 18  | `public.stock_counts`      | `id` UUID PK, unique `count_number`, `location_id` FK, `status IN ('draft','counting','posted','cancelled')`, `created_by`, `posted_by`, unique `posted_transaction_id`. Posting consistency CHECK + `trg_stock_counts_protect_final` makes `posted` and `cancelled` sessions immutable.                                                                                                                      |
| 19  | `public.stock_count_items` | `id` UUID PK, `stock_count_id` FK `CASCADE`, `product_id` FK, nullable `batch_id` FK, `system_quantity_snapshot >= 0`, `counted_quantity >= 0`, stored generated column `variance_quantity = counted_quantity - system_quantity_snapshot`, `balance_version_snapshot >= 0`. Partial unique indexes per product/batch; trigger blocks edits once parent count is finalized and validates batch tracking rules. |

### Import, Backup, Audit, Restore & System Operations (7 tables — 3 `public` + 4 `private`)

| #   | Table                             | Schema    | Key Columns & Invariants                                                                                                                                                                                                                                                                                                       |
| --- | --------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 20  | `public.import_jobs`              | `public`  | `id`, `import_type`, `file_format IN ('csv','xlsx')`, `original_filename`, `storage_path`, `status`, `duplicate_policy`, row counters, `error_summary JSONB`, unique `idempotency_key`, `created_by`, `expires_at`.                                                                                                            |
| 21  | `private.import_job_rows`         | `private` | `id`, `import_job_id` FK `CASCADE`, `row_number >= 1`, unique `(import_job_id, row_number)`, `raw_payload`, `normalized_payload`, `validation_status`, `error_messages JSONB`, `created_product_id`.                                                                                                                           |
| 22  | `public.backup_history`           | `public`  | `id`, `action_type IN ('backup','restore')`, `filename`, `backup_version`, `schema_version`, `file_format = 'zip'`, `checksum_sha256` (64-hex regex), `record_counts JSONB`, `file_size_bytes`, `storage_path`, `status`, `created_by`, `completed_at`, `expires_at`, `error_message`.                                         |
| 23  | `public.audit_logs`               | `public`  | `id`, `actor_id` FK `profiles`, `action`, `entity_type`, `entity_id`, `details JSONB`, `created_at`. Strictly append-only (`private.prevent_mutation()`).                                                                                                                                                                      |
| 24  | `private.restore_sessions`        | `private` | `id`, `source_owner_id`, `source_owner_metadata`, `backup_format_version`, `schema_version`, `app_version`, `archive_storage_path`, `archive_checksum_sha256`, `status`, `validation_summary`, `operation_token`, `created_by`, `expires_at`.                                                                                  |
| 25  | `private.restore_staging_records` | `private` | `id`, `restore_session_id` FK `CASCADE`, `source_table`, `source_record_key`, unique `(restore_session_id, source_table, source_record_key)`, `payload JSONB`, `validation_status`, `error_messages JSONB`.                                                                                                                    |
| 26  | `private.system_operations`       | `private` | Singleton `id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1)`, `operation_id`, `operation_type IN ('backup','restore','maintenance')`, `state IN ('idle','active','recovery_required')`, `owner_id`, `fencing_token >= 0`, `lease_expires_at`, `heartbeat_at`, `started_at`, `recovery_metadata`. Seeded with `(1, 'idle', 0)`. |

---

## 4. Migration Files & Seed Data Created

All schema and policy changes are committed as ordered SQL migrations under `supabase/migrations/`:

1. `supabase/migrations/20261213000100_init_schemas_and_security_helpers.sql` — `pgcrypto`, `private` schema, default privilege revocations, `private.touch_updated_at()`, `private.prevent_mutation()`.
2. `supabase/migrations/20261213000200_identity_and_configuration_tables.sql` — `profiles`, `business_settings`, `feature_flags`, `private.is_owner()`, `private.require_owner()`.
3. `supabase/migrations/20261213000300_product_and_master_tables.sql` — `categories` (+ cycle guard), `units`, `products`, `product_barcodes`, `product_unit_conversions` (+ dimension validator), `suppliers`, `locations`.
4. `supabase/migrations/20261213000400_inventory_engine_tables.sql` — `stock_batches`, `inventory_transactions`, `inventory_transaction_items`, `inventory_transaction_item_allocations`, `stock_movements`, `inventory_balances`, `batch_inventory_balances`, `stock_counts`, `stock_count_items`, deferred allocation/movement invariants, and `private.protect_product_history()`.
5. `supabase/migrations/20261213000500_import_backup_audit_and_internal_tables.sql` — `import_jobs`, `private.import_job_rows`, `backup_history`, `audit_logs`, `private.restore_sessions`, `private.restore_staging_records`, `private.system_operations`, maintenance lock functions (`private.is_maintenance_active()`, `private.assert_not_in_maintenance()`, `private.trg_block_during_maintenance()`), `private.write_audit_log()`, and maintenance triggers on master/opname tables.
6. `supabase/migrations/20261213000600_rls_grants_and_authorization.sql` — RLS activation on all 26 tables, full privilege revocations, least-privilege `GRANT`s, and Owner-only RLS policies.
7. `supabase/migrations/20261213000700_private_storage_buckets_and_policies.sql` — Private Storage buckets and Owner-only `storage.objects` RLS policies.

### Baseline Seed Data (`supabase/seed.sql`)

- Fully idempotent (`ON CONFLICT DO NOTHING`) with deterministic UUIDs for seeded units and default location.
- Seeds:
  - `private.system_operations` singleton (`id = 1`, `state = 'idle'`, `fencing_token = 0`).
  - `public.business_settings` singleton (`id = 1`, `business_name = ''`, `currency_code = 'IDR'`, `timezone = 'Asia/Jakarta'`, `expiry_warning_days = [30, 14, 7, 1]`, `onboarding_step = 1`, `onboarding_completed = false`).
  - `public.feature_flags`: 4 locked V1 modules (`barcode_scanner`, `expiry_tracking`, `import_export`, `backup_restore`), all `enabled = false`.
  - `public.units`: 8 default units (`pcs`, `box`, `carton`, `kg`, `gram`, `liter`, `ml`, `pack`).
  - `public.locations`: 1 default active location `Gudang Utama` (`code = 'MAIN'`).
- Contains zero placeholder business names, zero demo products/transactions, and zero hardcoded credentials.

---

## 5. RLS Policies & Security Architecture

### Defense-in-Depth Layers

1. **Authentication Boundary:** `auth.enable_signup = false` and `auth.enable_anonymous_sign_ins = false` in `supabase/config.jsonc`; single Owner provisioned exclusively via local CLI bootstrap.
2. **Schema Isolation:** `api.schemas = ["public"]` ensures PostgREST rejects requests targeting `private`. All privileges on `private.*` tables are revoked from `PUBLIC`, `anon`, and `authenticated`.
3. **Explicit Privileges + RLS (`000600`) & Global Function Defaults (`000100` / `000600`):**
   - `ENABLE ROW LEVEL SECURITY` on all 26 tables (22 `public`, 4 `private`).
   - `ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;` executed globally (without `IN SCHEMA`) as the migration-owner role (`postgres`), because per-schema `REVOKE` in PostgreSQL does **not** override PostgreSQL's built-in global `PUBLIC` `EXECUTE` grant on newly created functions.
   - `REVOKE ALL` from `PUBLIC`, `anon`, `authenticated` on all tables, sequences, and functions in `public` and `private` (plus per-schema `ALTER DEFAULT PRIVILEGES` revocations). Supabase-managed roles (such as `supabase_admin`) are not altered by migrations.
   - `anon` receives **zero** table grants, **zero** `private` schema grants, **zero** function `EXECUTE` grants, and **zero** RLS policies.
   - `authenticated` receives `USAGE` on `private` and `EXECUTE` **solely** on the two boolean RLS predicates: `private.is_owner()` and `private.is_maintenance_active()`. Internal RPC helpers (`private.require_owner()`, `private.assert_not_in_maintenance()`, `private.write_audit_log()`) remain directly inaccessible to `anon` and `authenticated` and are called exclusively from `SECURITY DEFINER` (`SET search_path = ''`) public RPC entry points owned by `postgres` or `service_role`.
   - Every future public RPC entry point (`public.rpc_*` in Milestone 2+) MUST be placed in `public` (the sole schema exposed by PostgREST), declare `SECURITY DEFINER SET search_path = ''`, explicitly run `REVOKE ALL ON FUNCTION ... FROM PUBLIC, anon, authenticated;`, and `GRANT EXECUTE ... TO authenticated;` only where required.
   - Every RLS policy specifies `TO authenticated` and gates on `private.is_owner()`.
4. **Least-Privilege Access Matrix for `authenticated` Owner:**
   - **Read-only directly (no direct `INSERT`/`UPDATE`/`DELETE`):** `feature_flags`, `stock_batches`, `inventory_transactions`, `inventory_transaction_items`, `inventory_transaction_item_allocations`, `stock_movements`, `inventory_balances`, `batch_inventory_balances`, `import_jobs`, `backup_history`, `audit_logs`.
   - **Column-restricted `UPDATE` only:** `profiles` (`full_name`, `preferred_language` for own `user_id` only; `role` immutable), `locations` (`name`, `address` only), `business_settings` (`id = 1` only; no `INSERT`/`DELETE`).
   - **Archive-only (`SELECT`/`INSERT`/`UPDATE`, no `DELETE`):** `products`, `units`.
   - **Master CRUD (`SELECT`/`INSERT`/`UPDATE`/`DELETE`):** `categories`, `product_barcodes`, `product_unit_conversions`, `suppliers` (FK `RESTRICT` prevents deleting referenced records).
   - **Draft/Counting Opname (`stock_counts`, `stock_count_items`):** Writable only while `status IN ('draft', 'counting')`; RLS `WITH CHECK` blocks directly setting `status = 'posted'`, `posted_by`, or `posted_transaction_id`.
5. **Maintenance Lock Enforcement (Spec E9, H4, H5):** `private.assert_not_in_maintenance()` acquires `pg_advisory_xact_lock_shared(hashtext('stockwise:maintenance_gate'))` and rejects business writes with SQLSTATE `55P03` whenever `private.system_operations.state <> 'idle'`, while reads remain permitted. `trg_profiles_maintenance_guard` also blocks direct `public.profiles` mutations during maintenance because application backup manifests capture source Owner metadata (`Master Spec H4`), while authentication and `private.is_owner()` reads remain uninterrupted.
6. **Application-Layer Owner Authorization Helpers:**
   - Implemented in `src/lib/security/owner.ts` (re-exported via `src/lib/security/index.ts`) with `import 'server-only'`.
   - Exports `getAuthenticatedOwner()`, `requireAuthenticatedOwner()`, `AuthenticationRequiredError` (`401`), and `OwnerAuthorizationError` (`403`).
   - Uses `createSupabaseServerClient()` (never `SUPABASE_SECRET_KEY`), validating both `supabase.auth.getUser()` and `public.profiles` (`role = 'owner'`).
7. **Generated TypeScript Database Types:**
   - Generated from local `public` schema into `src/types/database.ts` and formatted with Prettier.

---

## 6. Private Storage Buckets & Policies

Configured via `supabase/migrations/20261213000700_private_storage_buckets_and_policies.sql`:

| Bucket ID         | Public  | File Size Limit            | Allowed MIME Types                                                                                                                 | Write Policy During Maintenance                         |
| ----------------- | ------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `product-images`  | `false` | `5,242,880` bytes (5 MB)   | `image/jpeg`, `image/png`, `image/webp`                                                                                            | Blocked (`NOT private.is_maintenance_active()`)         |
| `business-assets` | `false` | `5,242,880` bytes (5 MB)   | `image/jpeg`, `image/png`, `image/webp`                                                                                            | Blocked (`NOT private.is_maintenance_active()`)         |
| `stockwise-temp`  | `false` | `26,214,400` bytes (25 MB) | `text/csv`, `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`, `application/zip`, `application/x-zip-compressed` | Allowed for Owner (required for backup/restore staging) |

- All `storage.objects` policies apply exclusively `TO authenticated` and require `private.is_owner()`.
- `image/svg+xml` is prohibited across all buckets to prevent stored XSS vectors.
- `application/octet-stream` is prohibited from `stockwise-temp` so wildcard binary uploads cannot bypass MIME restrictions.
- **Upload Handler Contract (M3/M4, Master Spec E3, H2, H6):** Future upload flows MUST send explicit `Content-Type` headers matching the bucket allowlist and MUST validate file extension, official MIME type, and binary file signature (_magic bytes_, e.g. JPEG/PNG/WebP headers or `PK\x03\x04` for XLSX/ZIP) before processing or staging.
- `anon` and authenticated non-Owner users have zero read or write access to any bucket.

---

## 7. Secure Admin Bootstrap CLI

Implemented for local single-Owner provisioning (`npm run admin:bootstrap`):

- **Files created:**
  - `scripts/admin-bootstrap.mjs` — interactive CLI entrypoint.
  - `scripts/lib/bootstrap-admin.mjs` — testable validation, `.env.local` parser, and provisioning core.
  - `scripts/lib/bootstrap-admin.d.mts` — strict TypeScript declarations for unit testing.
- **Security guarantees:**
  - Reads `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_SECRET_KEY` strictly from local environment / `.env.local` (never hardcoded, never logged).
  - Requires interactive TTY raw mode for password and password-confirmation prompts so characters are never echoed or passed via CLI arguments/shell history.
  - Enforces password complexity (`>= 8` chars, lowercase, uppercase, digit) and email normalization via Zod.
  - Pre-flight checks both `public.profiles` count (`= 0`) and `auth.admin.listUsers` (`= 0`) before creating any account.
  - Creates confirmed Supabase Auth user and inserts `public.profiles` (`role = 'owner'`).
  - Performs compensating rollback (`auth.admin.deleteUser`) if inserting `public.profiles` fails.
  - Records a sanitized `owner_bootstrapped` entry in `public.audit_logs` without storing credentials.

---

## 8. pgTAP Database Test Results

Three pgTAP suites were created in `supabase/tests/`:

- `supabase/tests/01_schema_and_constraints.test.sql` (63 assertions)
- `supabase/tests/02_rls_and_authorization.test.sql` (53 assertions — includes direct `private.*` helper denial, `profiles` maintenance-lock guard, global default privilege verification for future `postgres`-owned functions, and protected `SECURITY DEFINER` public RPC simulation)
- `supabase/tests/03_storage_and_rollback_integrity.test.sql` (23 assertions — includes exact `allowed_mime_types`, official IANA XLSX MIME verification, `application/octet-stream` prohibition, and SVG prohibition across all 3 buckets)

### Initial Run (Failures Caught & Fixed)

Running `npx supabase test db` on the initial migration set caught two genuine SQL defects and two test plan count mismatches:

```text
/myFiles/Sis-Dev/StockWise/supabase/tests/01_schema_and_constraints.test.sql ..........
# Failed test 53: "inventory_transactions requires valid reason_code for stock_out"
#       caught: no exception
#       wanted: 23514
# Looks like you planned 62 tests but ran 63
Failed 1/62 subtests
/myFiles/Sis-Dev/StockWise/supabase/tests/02_rls_and_authorization.test.sql ...........
# Looks like you planned 38 tests but ran 39
All 38 subtests passed
/myFiles/Sis-Dev/StockWise/supabase/tests/03_storage_and_rollback_integrity.test.sql ..
# Failed test 14: "Deferred trigger rejects transaction item missing allocations and rolls back subtransaction"
#       caught: 42883: function pg_catalog.coalesce(numeric, integer) does not exist
#       wanted: 23514
# Failed test 16: "Deferred trigger rejects allocation missing stock_movements record and rolls back subtransaction"
#       caught: 42883: function pg_catalog.coalesce(numeric, integer) does not exist
#       wanted: 23514
# Looks like you failed 2 tests of 17
Failed 2/17 subtests

Test Summary Report
-------------------
/myFiles/Sis-Dev/StockWise/supabase/tests/01_schema_and_constraints.test.sql        (Wstat: 0 Tests: 63 Failed: 2)
  Failed tests:  53, 63
  Parse errors: Bad plan.  You planned 62 tests but ran 63.
/myFiles/Sis-Dev/StockWise/supabase/tests/02_rls_and_authorization.test.sql         (Wstat: 0 Tests: 39 Failed: 1)
  Failed test:  39
  Parse errors: Bad plan.  You planned 38 tests but ran 39.
/myFiles/Sis-Dev/StockWise/supabase/tests/03_storage_and_rollback_integrity.test.sql (Wstat: 0 Tests: 17 Failed: 2)
  Failed tests:  14, 16
Files=3, Tests=119,  0 wallclock secs ( 0.06 usr  0.01 sys +  0.03 cusr  0.06 csys =  0.16 CPU)
Result: FAIL
```

**Root causes and fixes applied:**

1. In `20261213000400_inventory_engine_tables.sql`, `chk_inventory_tx_stock_out_reason` evaluated `FALSE OR NULL` as `NULL` (which PostgreSQL `CHECK` permits). Fixed by adding explicit `reason_code IS NOT NULL`.
2. In `20261213000400` and `20261213000500`, `pg_catalog.coalesce(...)` failed because `COALESCE` is a SQL keyword construct rather than a `pg_catalog` function. Replaced with standard `COALESCE(...)`.
3. Updated `plan(62)` → `plan(63)` in `01_schema_and_constraints.test.sql` and `plan(38)` → `plan(39)` in `02_rls_and_authorization.test.sql`.

### Final Verified Run (After M1 Hardening Patch & Fresh `supabase db reset --yes`)

```text
Target: local stack (127.0.0.1:54322)
/myFiles/Sis-Dev/StockWise/supabase/tests/01_schema_and_constraints.test.sql .......... ok
/myFiles/Sis-Dev/StockWise/supabase/tests/02_rls_and_authorization.test.sql ........... ok
/myFiles/Sis-Dev/StockWise/supabase/tests/03_storage_and_rollback_integrity.test.sql .. ok
All tests successful.
Files=3, Tests=139,  1 wallclock secs
Result: PASS
```

---

## 9. Local Supabase Runtime Verification

### Fresh Database Reset & Migration Replay (`npx supabase db reset --yes`)

```text
Target: local stack (127.0.0.1:54322)
Resetting local database...
Recreating database...
Initialising schema...
Seeding globals from roles.sql...
Skipping migration .gitkeep... (file name must match pattern "<timestamp>_name.sql")
Applying migration 20261213000100_init_schemas_and_security_helpers.sql...
Applying migration 20261213000200_identity_and_configuration_tables.sql...
Applying migration 20261213000300_product_and_master_tables.sql...
Applying migration 20261213000400_inventory_engine_tables.sql...
Applying migration 20261213000500_import_backup_audit_and_internal_tables.sql...
Applying migration 20261213000600_rls_grants_and_authorization.sql...
Applying migration 20261213000700_private_storage_buckets_and_policies.sql...
Seeding data from supabase/seed.sql...
Restarting containers...
Finished supabase db reset on branch main.
```

### Live HTTP Runtime Security & Bootstrap Verification (`127.0.0.1:54321`)

Executed via a temporary scratch verification script outside the repository (followed by a clean `npx supabase db reset --yes` to remove test records):

```text
PASS: Public signup is blocked by GoTrue (signup_disabled)
PASS: PostgREST does not expose private schema (HTTP 406)
PASS: Anonymous SELECT on public.products denied (42501)
PASS: Live bootstrapOwnerAccount created single Owner + audit log
PASS: Live bootstrapOwnerAccount rejects second Owner creation
PASS: Bootstrapped Owner signs in via email/password
PASS: Authenticated Owner reads seeded business_settings via PostgREST
PASS: Authenticated Owner denied direct inventory_balances INSERT via PostgREST (42501)

ALL LIVE RUNTIME SECURITY CHECKS PASSED.
```

---

## 10. Quality Gate Results

### Initial `npm run check` Failure (Caught & Fixed)

Before adding `scripts/lib/bootstrap-admin.d.mts`, TypeScript strict mode rejected the ESM import in unit tests:

```text
> stockwise@1.0.0-alpha.0 typecheck
> tsc --noEmit

tests/unit/bootstrap-admin.test.ts(6,8): error TS7016: Could not find a declaration file for module '../../scripts/lib/bootstrap-admin.mjs'. 'C:/myFiles/Sis-Dev/StockWise/scripts/lib/bootstrap-admin.mjs' implicitly has an 'any' type.
```

After adding `scripts/lib/bootstrap-admin.d.mts` and running `npm run format`, all quality gates passed:

### Final `npm run check` Output

```text
> stockwise@1.0.0-alpha.0 check
> npm run format:check && npm run lint && npm run typecheck && npm run test

> prettier --check .
Checking formatting...
All matched files use Prettier code style!

> eslint .
(0 errors, 0 warnings)

> tsc --noEmit
(0 errors)

> vitest run
 RUN  v5.1.2 C:/myFiles/Sis-Dev/StockWise

 ✓ tests/unit/i18n-format.test.ts (3 tests) 80ms
 ✓ tests/unit/navigation-and-constants.test.ts (3 tests) 16ms
 ✓ tests/unit/i18n-messages.test.ts (3 tests) 23ms
 ✓ tests/unit/bootstrap-admin.test.ts (6 tests) 28ms
 ✓ tests/unit/ui-states.test.tsx (4 tests) 228ms
 ✓ tests/unit/supabase-env.test.ts (4 tests) 205ms
 ✓ tests/unit/owner-authorization.test.ts (3 tests) 12ms

 Test Files  7 passed (7)
      Tests  26 passed (26)
   Duration  5.57s
```

### Final `npm run build` Output

```text
▲ Next.js 16.5.1 (Turbopack)
✓ Running next.config.ts took 319ms
✓ Compiled successfully in 2.4s
  Finished TypeScript in 6.3s ...
✓ Generating static pages using 11 workers (31/31) in 794ms
```

### Security & Dependency Checks

- `npm audit`: `found 0 vulnerabilities`.
- Secret scan (`sb_secret_|sb_publishable_|eyJhbGci|service_role_key`) across `supabase/config.jsonc`, `supabase/seed.sql`, `supabase/migrations/*.sql`, `scripts/*`, `src/lib/security/*`, and `src/types/database.ts`: **0 matches**.

---

## 11. Docker Resource Usage

Docker Engine `29.10.1` allocated `7,967,862,784` bytes (`7.421 GiB`).

### Post-Start Snapshot (~761.7 MiB / 10.0%)

```text
NAME                          CPU %     MEM USAGE / LIMIT     MEM %
supabase_studio_StockWise     0.06%     284.8MiB / 7.421GiB   3.75%
supabase_pg_meta_StockWise    0.42%     103.9MiB / 7.421GiB   1.37%
supabase_storage_StockWise    0.02%     155.3MiB / 7.421GiB   2.04%
supabase_rest_StockWise       0.12%     7.398MiB / 7.421GiB   0.10%
supabase_inbucket_StockWise   0.00%     8.418MiB / 7.421GiB   0.11%
supabase_auth_StockWise       0.00%     10.97MiB / 7.421GiB   0.14%
supabase_kong_StockWise       0.06%     101.1MiB / 7.421GiB   1.33%
supabase_db_StockWise         0.05%     89.75MiB / 7.421GiB   1.18%
```

### Final Post-Reset Snapshot (~635.2 MiB / 8.36%)

```text
NAME                          CPU %     MEM USAGE / LIMIT     MEM %
supabase_db_StockWise         0.05%     93.65MiB / 7.421GiB   1.23%
supabase_studio_StockWise     0.00%     221MiB / 7.421GiB     2.91%
supabase_pg_meta_StockWise    0.42%     104.6MiB / 7.421GiB   1.38%
supabase_storage_StockWise    0.06%     82.84MiB / 7.421GiB   1.09%
supabase_rest_StockWise       0.13%     12.98MiB / 7.421GiB   0.17%
supabase_inbucket_StockWise   0.00%     7.531MiB / 7.421GiB   0.10%
supabase_auth_StockWise       0.00%     11.76MiB / 7.421GiB   0.15%
supabase_kong_StockWise       0.02%     100.8MiB / 7.421GiB   1.33%
```

---

## 12. Known Issues & Remaining Work

### Known Environment / Operational Notes

1. **Docker CLI PATH on current Windows session:** Docker Desktop was installed under `C:\Users\tudis\AppData\Local\Programs\DockerDesktop\resources\bin`, which was not yet in the inherited shell `PATH`. Commands invoking `docker` or `supabase` required prepending that directory to `PATH` (will resolve automatically after restarting the terminal/session or updating User PATH).
2. **`package.json` `db:types` hardened for cross-platform UTF-8:** Replaced shell redirection (`>`) with `scripts/gen-db-types.mjs` (`npm run db:types`), which invokes local Supabase CLI (`v3.6.0`, targeting the local stack by default without `--remote`) directly via `process.execPath` (no `shell: true`), writes UTF-8 without BOM with LF line endings, and runs Prettier automatically.
3. **Line endings & obsolete `.gitkeep`:** Added `.gitattributes` enforcing `eol=lf` across text files (with explicit binary rules) and removed obsolete `supabase/migrations/.gitkeep` so `supabase db reset` replays migrations without skip warnings.
4. **Supabase CLI v3 config format:** `supabase init` generated `supabase/config.jsonc` (CLI v3 default) instead of legacy `config.toml`; `"auto_expose_new_tables": false` is supported and active in CLI `v3.6.0`.
5. **Formal M2 Contract — `public.rpc_set_feature_enabled`:** Intentionally deferred to Milestone 2 (`public.feature_flags` is read-only to `authenticated` in M1). Milestone 2 MUST implement `public.rpc_set_feature_enabled(p_feature_key TEXT, p_enabled BOOLEAN, p_config JSONB DEFAULT NULL)` in schema `public` as `SECURITY DEFINER SET search_path = ''`, explicitly `REVOKE ALL FROM PUBLIC, anon, authenticated;` + `GRANT EXECUTE TO authenticated;`, call `private.require_owner()` and `private.assert_not_in_maintenance()`, validate `p_feature_key` against the 4 locked V1 modules (`barcode_scanner`, `expiry_tracking`, `import_export`, `backup_restore`) and disable-dependency rules, update `public.feature_flags` (`enabled`, `config`, `updated_by`), and record an audit entry via `private.write_audit_log()`.
6. **Remote migration verification deferred:** Per Milestone 1 constraints ("Do not create or link a remote production project"), remote `supabase db push` verification is deferred until a dedicated staging/production Supabase project is provisioned.
7. **Working tree status:** Milestone 1 artifacts (including the M1 hardening patch) remain uncommitted pending final approval; previous M0 and dependency commits are preserved untouched.

### Remaining Milestones (Not Started)

- **Milestone 2 — Inventory Transaction Engine:** Atomic RPCs (`rpc_create_and_post_inventory_transaction`, `rpc_reverse_inventory_transaction`, `rpc_post_stock_count`, `rpc_set_feature_enabled`, `rpc_reconcile_inventory_balance`), moving weighted average cost, FEFO batch allocation, idempotency + payload hashing, deterministic locking, and concurrency/rollback pgTAP tests.
- **Milestone 3 — Core UI & Business Workflows:** Auth flows, 5-step onboarding wizard, Dashboard, Products/Categories/Units/Suppliers CRUD, Stock In/Out/Adjustment/Opname/History UI, and Reports.
- **Milestone 4 — Selected Modules:** Barcode scanner, Expiry alerts, CSV/XLSX Import/Export, Feature Management, PWA, and Application Backup/Restore + maintenance lease orchestration.
- **Milestone 5 — QA & Hardening:** Security/RLS audit, reconciliation tests, mobile/a11y checks, Vercel + Netlify deployments, and disaster restore test.
- **Milestone 6 — Digital Product Packaging:** Commercial distribution ZIP, separated demo data, documentation guides, import templates, and video tutorial scripts.
