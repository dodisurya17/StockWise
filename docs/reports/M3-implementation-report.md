# StockWise — Milestone 3 Implementation Report (Core UI & Business Workflows)

- **Project:** StockWise — Self-hosted UMKM Inventory Management System
- **Milestone:** Milestone 3 — Core UI & Business Workflows (including Post-Audit Hardening)
- **Date:** 2026-12-14
- **Git Branch:** `feature/m3-core-ui-workflows`
- **Base Commit:** `fb8528f26641d4968c56172c569ba3a47c6bdff2` (`feat: implement StockWise M2 inventory engine`, merged fast-forward into `main`)
- **Status:** Implemented, audit-hardened, and verified locally (uncommitted working tree pending final review; no remote push or `supabase db push` executed; Milestone 4 not started).

---

## 1. Approved M3 Design Decisions & Post-Audit Hardening Implemented

1. **Dashboard Stock Movement Chart (Recharts):**
   - Installed `recharts` (`0` vulnerabilities) and lazy-loaded the chart via `next/dynamic(..., { ssr: false })` inside a `'use client'` wrapper (`src/components/dashboard/StockMovementChart.tsx` -> `src/components/dashboard/StockMovementChartInner.tsx`).
   - Includes `<Skeleton />` loading fallback, empty state, responsive layout, `accessibilityLayer={false}` inside the `aria-hidden="true"` chart container (preventing WCAG `aria-hidden-focus` conflicts), visible summary text, and a screen-reader `sr-only` data table (`<caption>` + per-day rows).
2. **Toast Notifications (Sonner):**
   - Installed `sonner` and mounted one shared `<Toaster />` (`src/components/ui/sonner.tsx`) in `src/app/[locale]/layout.tsx`, styled to StockWise design tokens.
   - Inline validation errors use `FormField` (`role="alert"`) and `aria-invalid` on primary forms; transient operational feedback uses translated ID/EN toasts.
3. **Forward-Only Schema Corrections (M1/M2 Migrations Untouched):**
   - **`supabase/migrations/20261213001000_business_settings_default_unit.sql`:**
     - Added nullable `default_unit_id UUID REFERENCES public.units(id) ON DELETE RESTRICT` to `public.business_settings` with supporting partial index and least-privilege column grant `GRANT UPDATE (default_unit_id) TO authenticated`.
     - Added deterministic, upgrade-safe backfill helper `private.backfill_business_settings_default_unit()` (never assigns an arbitrary unit; uses single unambiguous active product base unit, canonical active `pcs` when no active products exist, or sole active unit; otherwise preserves all business/catalog data and transitions safely to onboarding recovery at Step 3).
     - Enforced `default_unit_id IS NOT NULL` + active unit validation before `onboarding_completed = true` via `chk_business_settings_onboarding_consistency` and `private.validate_business_settings_default_unit()`.
     - Prevented deactivating or deleting the currently selected default unit via `private.protect_default_business_unit()`.
     - Preselected `default_unit_id` on new product creation (`src/app/[locale]/(app)/products/new/page.tsx`) as an overridable default.
     - Verified with 26 pgTAP assertions covering fresh install and all 5 upgrade branches including sole-active-unit fallback when `pcs` is inactive (`supabase/tests/08_default_unit_settings.test.sql`).
   - **`supabase/migrations/20261213001100_stock_opname_decimal_and_idempotency.sql`:**
     - Added nullable `post_idempotency_key` & `post_request_hash` (with status constraint) to `public.stock_counts` without modifying legacy `posted` or `cancelled` records, preserving M1 immutability trigger `trg_stock_counts_protect_final` intact.
     - Legacy M2 posted variance sessions remain safely replayable via `inventory_transactions.idempotency_key` fallback; newly posted sessions (both zero-variance and variance-producing) record `post_idempotency_key` & `post_request_hash` atomically for exact idempotent retries.
     - Added trigger `trg_stock_count_items_validate_decimal` and hardened `public.rpc_post_stock_count` to enforce `units.allows_decimal` across drafts and atomic postings.
     - Verified with 17 pgTAP assertions (`supabase/tests/09_stock_opname_decimal_and_idempotency.test.sql`), genuine isolated M2-to-M3 populated upgrade tests (Scenario A: posted + cancelled opnames + multi-unit catalog; Scenario B: inactive `pcs` + sole active unit `box`), and regenerated `src/types/database.ts` via `npm run db:types`.
4. **Local Supabase Auth Redirects, Safe PKCE Callback & Recovery Session Isolation:**
   - Added `http://localhost:3000/auth/callback` and `http://127.0.0.1:3000/auth/callback` to `auth.additional_redirect_urls` in `supabase/config.jsonc` (local config only).
   - Excluded `auth/callback` from `next-intl` locale prefixing in `src/proxy.ts` so PKCE callbacks reach `src/app/auth/callback/route.ts` cleanly in production mode (verified via E2E regression test).
   - Hardened `src/app/auth/callback/route.ts` with `exchangeCodeForSession`, strict internal-path validation (`src/lib/security/redirect.ts`), Owner verification (signing out non-Owner sessions), and cryptographic recovery AMR validation (`src/lib/security/recovery.ts`).
   - Separated password-recovery (`resetPasswordAction` + `/reset-password`, strictly requiring JWT `amr: recovery` and signing out after update) from authenticated password change (`changeOwnerPasswordAction` in Settings, requiring `currentPassword` re-authentication).
   - Replaced untrusted `x-forwarded-host`/`x-forwarded-proto` header trust with canonical origin resolution (`src/lib/security/origin.ts`) and validated `locale` strictly against `SUPPORTED_LOCALES` in all authentication actions.

---

## 2. Completed Milestone 3 Stages

- **Stage 1 — UI Primitives, Infrastructure, Shell & Auth:**
  - UI primitives (`input`, `textarea`, `label`, `select`, `checkbox`, `switch`, `dialog`, `table`, `tabs`, `alert`, `sonner`, extended `dropdown-menu`).
  - Shared components (`FormField`, `StatCard`, `ConfirmDialog`, `SearchInput`, `PaginationBar`, `DateRangePicker`, `FileUpload`, keyboard-navigable accessible `ProductCombobox`).
  - Server Action infrastructure (`src/lib/actions/{result,error-mapper,auth}.ts`), private image binary magic-byte validator & signed URL helpers (`src/lib/storage/{images,images-server}.ts`), and app context loader (`src/lib/queries/app-context.ts`).
  - Auth pages (`/login`, `/forgot-password`, `/reset-password`, `/auth/callback`), Owner-protected server layouts (`(app)/layout.tsx`, `(setup)/layout.tsx`, `[locale]/page.tsx`), `localeDetection: false` enforcing Indonesian default, and upgraded `AppShell`/`AppHeader`/`AppSidebar`/`LanguageSwitcher` persisting `preferred_language`.
- **Stage 2 — 5-Step Resumable Onboarding & Settings Core:**
  - `/setup` 5-step wizard persisting step progress (`onboarding_step`), default location (`Gudang Utama`), mandatory active `default_unit_id` (preselecting `pcs`), business presets strictly scoped to the 4 V1 feature keys via `rpc_set_feature_enabled`, and final review/completion.
  - `/settings` covering Business Profile (with private `business-assets` logo upload), Preferences, Inventory & Units (`UnitsManager`), Owner Account & password change, plus honest read-only status for Milestone 4 modules.
- **Stage 3 — Master Data Modules:**
  - `/categories` (hierarchy + client & DB cycle prevention + FK-safe deletion).
  - `/suppliers` and `/suppliers/[id]` (CRUD + mobile Delete action + Stock In transaction history).
  - `/products`, `/products/new`, `/products/[id]`, `/products/[id]/edit` (preselected `default_unit_id`, SKU generator, private `product-images` upload & signed URLs, archive/unarchive, history-locked `base_unit_id`/`tracks_expiry`, barcodes manager & conversions with accessible icon-button names, Opening Stock dialog via `rpc_create_and_post_inventory_transaction` preserving idempotency key on retry and re-enabling after Opening Stock reversal).
- **Stage 4 — Inventory Transactions & Stock History / Full Reversal:**
  - `/stock-in`, `/stock-out` (with non-authoritative FEFO batch allocation preview & non-POS sale note), `/adjustments` (mandatory reason & notes, before/change/after preview) — all posting atomically via `rpc_create_and_post_inventory_transaction` with client UUID `idempotency_key` and `try/catch/finally` retry safety.
  - `/stock-history` (Transactions + append-only Movement Ledger tabs, business-timezone filtering, pagination, mobile Reversed status badge & mobile transaction/product detail links) and `/stock-history/[id]` (immutable detail + atomic Full Reversal dialog calling `rpc_reverse_inventory_transaction` with safe idempotent retry).
- **Stage 5 — Stock Opname Workflow:**
  - `/stock-opname`, `/stock-opname/new` (strict category/selected scope validation), `/stock-opname/[id]` capturing `system_quantity_snapshot` and `balance_version_snapshot`, enforcing `units.allows_decimal` across UI/Action/DB, avoiding mid-post `router.refresh()` remount races, preserving idempotency keys across failed/zero-variance retries, atomic posting via `rpc_post_stock_count`, and SQLSTATE `40001` stale-item conflict detection + snapshot refresh recovery.
- **Stage 6 — Dashboard & Core Reports:**
  - Shared canonical metrics query (`src/lib/queries/inventory-metrics.ts`) guaranteeing 100% parity between `/dashboard` and `/reports`.
  - `/dashboard` (KPI cards never summing heterogeneous units, weighted-average valuation estimate, quick actions, lazy-loaded Recharts 14-day movement chart, low/out-of-stock widget, recent transactions, top moving products).
  - `/reports` covering all 9 V1 views (`current_stock`, `low_stock`, `out_of_stock`, `stock_movement`, `stock_in`, `stock_out`, `inventory_valuation`, `expiry` when enabled, `stock_opname`) with print-friendly layout (CSV/XLSX export deferred to M4).

---

## 3. Verification Results

| Gate                        | Command / Scope                                                                                          | Result                                                                                                                                                                                                                                                                                                                |
| :-------------------------- | :------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fresh DB Reset              | `npx supabase db reset --yes` (11 migrations + `seed.sql`)                                               | **PASS**                                                                                                                                                                                                                                                                                                              |
| Isolated M2→M3 Upgrade Test | Disposable DBs `stockwise_upgrade_verify_a` & `_b` (M1–M2 + populated data + posted/cancelled opname→M3) | **PASS** — both `001000` & `001100` applied cleanly; legacy posted/cancelled rows bit-for-bit untouched; legacy & zero-variance replay + `rpc_reconcile_inventory_balance` `is_consistent = true`                                                                                                                     |
| pgTAP Database Suites       | `npx supabase test db` (`01`..`09`, incl. 26 assertions in `08` + 17 assertions in `09`)                 | **PASS** — **`Files=9, Tests=352`**                                                                                                                                                                                                                                                                                   |
| Type Generation             | `npm run db:types`                                                                                       | **PASS** (`src/types/database.ts` synced with all 11 migrations)                                                                                                                                                                                                                                                      |
| Code Quality & Unit Tests   | `npm run check` (Prettier, ESLint 0 errors/0 warnings, `tsc --noEmit`, Vitest)                           | **PASS** — **`15 test files, 69/69 unit tests`** (incl. `security-hardening.test.ts` & `m3-regressions.test.tsx`)                                                                                                                                                                                                     |
| Production Build            | `npm run build` (Next.js `16.5.1` Turbopack)                                                             | **PASS** (`40/40` static/dynamic routes compiled cleanly)                                                                                                                                                                                                                                                             |
| Playwright E2E Suite        | `npm run test:e2e` (fresh local Supabase + production build, desktop & `360px` mobile routes)            | **PASS** — **`11 passed, 0 failed, 1 skipped`** (`foundation.spec.ts` 10/10 desktop+mobile incl. `/auth/callback`; `m3-core-workflows.spec.ts` 1 passed on desktop + 8-route 360px check + `rpc_reconcile_inventory_balance` `is_consistent = true`, 1 intentionally skipped stateful duplicate on `mobile-chromium`) |
| Patch Whitespace & M1/M2    | `git diff --check` & `git diff --name-only supabase/migrations/`                                         | **PASS** (clean; 0 M1/M2 migrations modified)                                                                                                                                                                                                                                                                         |

---

## 4. Security & Integrity Verification Summary

- Zero direct client/Server Action writes to `inventory_balances`, `batch_inventory_balances`, `stock_movements`, `stock_batches`, `inventory_transactions`, `feature_flags`, or `audit_logs`.
- All protected pages, Server Actions, and Route Handlers enforce Owner authentication server-side via `src/lib/security/owner.ts` using user-scoped Supabase server clients (`SUPABASE_SECRET_KEY` is never imported or shipped to runtime app code).
- All private images (`product-images`, `business-assets`) validate file size, extension, MIME type, and binary magic bytes (rejecting SVG and spoofed files) and are rendered via short-lived server-signed URLs.
- All PostgreSQL/PostgREST errors are mapped centrally to localized, sanitized user messages without leaking SQL or stack traces.

---

## 5. Remaining Limitations, Non-Blocker Warnings & Deferred Scope (Milestone 4+)

- **Non-blocker M3 polish items noted during audit (tracked for follow-up / M4):**
  - Image replacement actions (`updateProductAction`, `saveOnboardingStep1Action`, `updateBusinessProfileAction`) delete the previous storage object before DB `.update()` completes; reordering to update DB first and delete old object after commit will eliminate broken-image risk on DB update failure.
  - High-volume scaling beyond PostgREST `max_rows = 1000` / `.limit(500)` client-side date filtering in `reports/page.tsx`, `stock-history/page.tsx`, and `inventory-metrics.ts` should migrate to DB-side date predicates/RPC aggregation when dataset sizes grow.
  - Complete `aria-describedby` wiring across all `FormField` inputs, custom `Tabs` arrow-key navigation, `DialogDescription` on 3 secondary CRUD dialogs (`CategoryManager`, `SupplierManager`, `UnitsManager`), explicit protection against deactivating/changing `dimension` on non-default units actively referenced by products, and migrating remaining `(app)/*` pages from `requireAuthenticatedAppContext()` to `requirePageAppContext(locale)`.
  - Direct URL `?report=expiry` guard when `expiry_tracking` is disabled and `error-mapper.ts` message differentiation when `expiry_tracking` is off vs cannot be turned off.
- **Deferred Milestone 4+ scope (per Master Spec J3):**
  - Camera/keyboard Barcode Scanner UI, dedicated Expiry Alerts UI module, CSV/XLSX Import & Export, full Feature Management toggle UI, PWA manifest/service worker, and Application Backup/Restore UI.
  - Remote Supabase staging deployment (`supabase db push`) and Vercel/Netlify production testing remain deferred to **Milestone 5** per project rules.
