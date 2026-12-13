# StockWise — Milestone 2 Implementation Report (Inventory Transaction Engine)

- **Project:** StockWise — Self-hosted UMKM Inventory Management System
- **Milestone:** Milestone 2 — Inventory Transaction Engine
- **Date:** 2026-12-13
- **Git Branch:** `feature/m2-inventory-engine`
- **Base M1 Commit:** `cbac06f` (`feat: implement StockWise M1 database and security`)
- **Status:** Implemented and verified locally on Docker-backed Supabase stack (no Milestone 3 UI started; no remote Supabase project connected).

---

## 1. Completed PostgreSQL Engine Functions

All business mutations run atomically in PostgreSQL using `NUMERIC` arithmetic, `SECURITY DEFINER`, `SET search_path = ''`, fully qualified relations, explicit `REVOKE ALL FROM PUBLIC, anon, authenticated`, and `GRANT EXECUTE TO authenticated` (plus `service_role`) exclusively on public RPC entry points.

### Public RPC Entry Points (`public` schema — exposed via PostgREST)

1. **`public.rpc_create_and_post_inventory_transaction(...)`** (`20261213000900`)
   - Supports `opening_stock`, `stock_in`, `stock_out`, `adjustment`.
   - Enforces `private.require_owner()` and `private.assert_not_in_maintenance()`.
   - Enforces transaction-scoped advisory idempotency lock (`stockwise:idempotency:<uuid>`) + canonical SHA-256 `request_hash` (idempotent replay returns `idempotent_replay = true`; payload conflict raises `23505`).
   - Deterministic locking: creates missing `inventory_balances` rows (`ON CONFLICT DO NOTHING`) and locks affected `inventory_balances` (`ORDER BY product_id ASC, location_id ASC FOR UPDATE`) and `batch_inventory_balances` (`ORDER BY product_id ASC, location_id ASC, batch_id ASC FOR UPDATE`) to prevent deadlocks and stock-out races.
   - Enforces unit conversion, `allows_decimal` integer constraint, duplicate `opening_stock` rejection, archived product receive rejection, `expiry_tracking` feature flag enforcement, moving weighted average cost, deterministic zero-balance dust absorption, FEFO (`expiry_date ASC, received_at ASC, id ASC`) with business-local date expiry exclusion (expired batches permitted only for `reason_code = 'expired'`), and audit logging.
2. **`public.rpc_reverse_inventory_transaction(...)`** (`20261213000900`)
   - Atomic full reversal of a posted non-reversal transaction using a **2-phase net-effect** architecture:
     - **Phase 1 (Lock & Validate Final Net State):** Locks affected `inventory_balances` (`ORDER BY product_id ASC, location_id ASC`) and `batch_inventory_balances` (`ORDER BY product_id ASC, location_id ASC, batch_id ASC`) deterministically, aggregates net exact-inverse deltas (`-original.quantity_delta`, `-original.value_delta`) per `(product_id, location_id)` and per `(product_id, location_id, batch_id)`, and validates all **final** invariants (`aggregate qty >= 0`, `batch qty >= 0`, `total_value >= 0`, and `total_value = 0` at `NUMERIC(20,4)` precision whenever `aggregate qty = 0`) **before** inserting any reversal header, item, movement, or consuming a transaction number.
     - **Phase 2 (Apply Exact 1:1 Inverse):** Creates reversal header, mirrors every original item, allocation, and movement 1:1 with exact `-original.quantity_delta`, `-original.value_delta`, and original `unit_cost_snapshot` (never clamping, altering, merging, reordering, or recomputing value), updates `inventory_balances` once per `(product_id, location_id)` and `batch_inventory_balances` once per `(product_id, location_id, batch_id)`, and writes the audit log.
   - Prevents reversing another `reversal` (`22023`) or double-reversing (`23505`).
   - Preserves legitimate zero-cost inventory (`quantity_on_hand > 0, total_value = 0`) and eliminates false rejections on multi-item opposite-direction adjustments and expiry-tracked `stock_count_adjustment` reversals.
3. **`public.rpc_post_stock_count(...)`** (`20261213000900`)
   - Locks `stock_counts` (`draft`/`counting`), ensures all items have `counted_quantity IS NOT NULL`, locks balances & batch balances deterministically.
   - Enforces optimistic version checking (`balance_version_snapshot` vs live `version`), raising SQLSTATE `40001` with stale item details on mismatch.
   - Handles both zero-variance posting (`posted_transaction_id = NULL`) and variance posting (`stock_count_adjustment` transaction + movements + balance updates + immutable `posted` state).
4. **`public.rpc_set_feature_enabled(...)`** (`20261213000800`)
   - Restricts toggles strictly to the 4 V1 modules (`barcode_scanner`, `expiry_tracking`, `import_export`, `backup_restore`); rejects Coming Soon keys (`22023`).
   - Enforces disable dependencies: blocks disabling `expiry_tracking` while positive expiry/batch stock or open stock counts referencing expiry products exist; blocks disabling `import_export` during active import jobs; blocks disabling `backup_restore` during active restore sessions.
   - Records audited changes via `private.write_audit_log(...)`.
5. **`public.rpc_reconcile_inventory_balance(...)`** (`20261213000800`)
   - Read-only Owner audit RPC (remains permitted during active maintenance).
   - Verifies: (a) `inventory_balances` quantity, `total_value`, and `average_unit_cost` against `stock_movements` ledger, (b) expiry-tracked aggregate vs sum of `batch_inventory_balances`, (c) each batch balance vs per-batch ledger sum, (d) allocation-to-item sum and 1:1 allocation-to-movement links, and (e) exact-inverse integrity between every `'reversal'` transaction and its original transaction's movements (product, location, batch, quantity, value, and `unit_cost_snapshot`).

### Internal Engine Helpers (`private` schema — never directly callable by `anon` or `authenticated`)

- Sequence `private.inventory_tx_number_seq`
- `private.get_business_today()`
- `private.next_transaction_number(TEXT)`
- `private.compute_request_hash(JSONB)`
- `private.resolve_active_location(UUID)`
- `private.is_feature_enabled(TEXT)`
- `private.build_transaction_result(UUID, BOOLEAN)`

---

## 2. TypeScript Domain Calculation Layer & Generated Types

- `src/lib/inventory/decimal.ts` — Exact `BigInt` fixed-point arithmetic (half-away-from-zero rounding matching PostgreSQL `ROUND(numeric, scale)`).
- `src/lib/inventory/calculations.ts` — Pure domain helpers for unit conversion, moving weighted average cost, FEFO allocation planning, stock availability status, expiry warning thresholds, and reconciliation checks (explicitly non-authoritative preview/validation layer; PostgreSQL remains sole authority).
- `src/lib/inventory/contracts.ts` — Zod validation schemas and TypeScript contracts for all 5 RPCs.
- `src/types/database.ts` — Regenerated cleanly via `npm run db:types`; exposes all 5 public RPCs in `Database['public']['Functions']` with zero `private.*` leakage.

---

## 3. Verification Results

| Gate                           | Command / Scope                                                                                                                                                                               | Result                                                                                                      |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Fresh DB Reset                 | `npx supabase db reset --yes` (9 migrations + `seed.sql`)                                                                                                                                     | **PASS** (exit `0`)                                                                                         |
| pgTAP Database Suites          | `npx supabase test db` (`01`..`07`)                                                                                                                                                           | **PASS** — **`Files=7, Tests=309`** (`01`: 63, `02`: 53, `03`: 23, `04`: 42, `05`: 26, `06`: 24, `07`: 78)  |
| Live Multi-Session Concurrency | Parallel PostgREST HTTP RPCs (`5 x 4` Stock Out race on 10 stock; `{A,B}` vs `{B,A}` cross-product deadlock test; `3x` concurrent identical `idempotency_key` race; post-race reconciliation) | **PASS** (exact 2 ok / 3 rejected, balance `2.0000`, 0 deadlocks, 1 tx + 2 replays, `is_consistent = true`) |
| Type Generation                | `npm run db:types`                                                                                                                                                                            | **PASS** (`src/types/database.ts` UTF-8 LF, 5 RPCs typed)                                                   |
| Quality Check                  | `npm run check` (Prettier, ESLint, `tsc --noEmit`, Vitest)                                                                                                                                    | **PASS** — **`8 test files, 40/40 unit tests`**                                                             |
| Production Build               | `npm run build`                                                                                                                                                                               | **PASS** (Next.js `16.5.1` Turbopack, `31/31` pages)                                                        |
| Dependency Audit               | `npm audit`                                                                                                                                                                                   | **PASS** — **`found 0 vulnerabilities`**                                                                    |

---

## 4. Key Architecture Decisions & Remaining Risks

1. **Exact-Inverse 2-Phase Net-Effect Reversal & Valuation Invariant:** Outgoing transactions hitting `quantity_on_hand = 0` absorb 4-decimal rounding dust into the final outgoing allocation's `value_delta` and reset `average_unit_cost = 0, total_value = 0`. Reversals **never** clamp, alter, merge, reorder, or recompute `value_delta` — every reversal applies exact `-original.quantity_delta` and `-original.value_delta` with the original `unit_cost_snapshot` and batch allocation, validating final net invariants per `(product_id, location_id)` and per `(product_id, location_id, batch_id)` in Phase 1 before any ledger write in Phase 2. Legitimate zero-cost inventory (`new_qty > 0, total_value = 0`) remains supported, and multi-item opposite-direction `adjustment` and expiry `stock_count_adjustment` reversals succeed whenever the final net state is valid.
2. **Expiry Date Boundary Policy:** Batches with `expiry_date < business_today` (computed via `business_settings.timezone`) are treated as expired and excluded from normal Stock Out; `reason_code = 'expired'` permits allocating expired batches in FEFO order.
3. **Remaining Risks / Deferred Items:**
   - Remote Supabase staging deployment (`supabase db push`) remains deferred per M1/M2 rules until staging infrastructure is provisioned.
   - Transaction RPC Server Actions, UI workflows, and Playwright E2E coverage belong to **Milestone 3** (not started).
