# StockWise — Milestone 4 Implementation Plan (Optional Modules)

- **Project:** StockWise — Self-hosted UMKM Inventory Management System
- **Milestone:** Milestone 4 — Optional Modules & Feature Management
- **Baseline Branch / Commit:** `main` @ `837696b2e6a3ef959e255ff3b387184bb1651db7` (M0–M3 complete, pushed to `origin/main`)
- **Reference Spec:** `docs/Stockwise_Master_Technical_Spec_V1_0.md` (Sections A–L)
- **Status:** **REVISED PLAN — FINAL PRODUCT & TECHNICAL DECISIONS LOCKED (AWAITING FINAL GO-AHEAD FOR IMPLEMENTATION)** (No code, dependencies, or migrations modified)

---

## 1. Executive Summary & M0–M3 Readiness Baseline

Milestone 4 delivers the remaining V1 capabilities defined in Master Spec J3 without modifying Core Inventory ledger invariants or M1–M3 migrations (`000100`–`001100`):

1. **Feature Management UI & Feature-Gated Shell** _(shared prerequisite enabling all 4 locked V1 toggles)_
2. **Barcode Scanner** (`barcode_scanner` — keyboard wedge + lazy-loaded HTTPS camera scan)
3. **Expiry Alerts** (`expiry_tracking` — dedicated in-app batch alerts & guided expired disposal)
4. **CSV/XLSX Import & Export** (`import_export` — chunked, server-validated staging/commit & sanitized exports)
5. **PWA** _(always-on, non-toggleable — manifest, icons, safe static-only Service Worker, offline fallback)_
6. **Backup & Restore** (`backup_restore` — ZIP/JSONL + media assets, persistent maintenance lock + fencing token, safety backup, atomic full restore + balance rebuild)

### What M0–M3 Already Provides vs. What M4 Must Build

| Capability           | Already Built in M0–M3                                                                                                                                                                                                                                                                                                                                 | Remaining Work in M4                                                                                                                                                                                                                                                                                                                                                              |
| :------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Feature Flags**    | `public.feature_flags` seeded with 4 locked keys (`seed.sql`); `public.rpc_set_feature_enabled` with disable-dependency checks & audit logging (`000800`); `ShellContextData.enabledFeatures` (`app-context.ts`).                                                                                                                                      | Interactive Feature Management UI in Settings (replacing read-only placeholder in `SettingsWorkspace.tsx:515-551`), Coming Soon non-interactive cards, feature-gated navigation in `AppSidebar`/`MobileNavigation`, and full `error-mapper.ts` mapping for disable-dependency errors.                                                                                             |
| **Barcode Scanner**  | `product_barcodes` (`TEXT`, leading-zero safe, global unique, 1 primary); `ProductCombobox` & product search match barcodes; `loadTransactionFormBootstrap` loads `barcodes[]`; `next.config.ts` sets `Permissions-Policy: camera=(self)`.                                                                                                             | Reusable `BarcodeScannerDialog` (keyboard wedge + lazy-loaded camera scanner), integration into Products, Stock In/Out/Adjustments, and Stock Opname (`stock-opname/[id]/page.tsx` needs barcode loading + quick scan focus/increment).                                                                                                                                           |
| **Expiry Alerts**    | `stock_batches`, `batch_inventory_balances`, FEFO engine in `rpc_create_and_post_inventory_transaction`, `evaluateExpiryStatus()` / `planFefoAllocations()`, `loadCanonicalInventoryMetrics()` (`expiryBatches`, `expiredBatchCount`, `expiringSoonBatchCount`), `business_settings.expiry_warning_days`, basic `reports?report=expiry` tab.           | Dedicated Expiry Alerts UI (`/expiry` or enhanced alerts hub + Dashboard actionable widget), threshold filter tabs (`expired`, `<=1d`, `<=7d`, `<=14d`, `<=30d`), quick guided disposal to Stock Out (`reason_code=expired`), strict feature-disabled route guard, and config sync.                                                                                               |
| **Import & Export**  | `public.import_jobs`, `private.import_job_rows` (`000500`); private bucket `stockwise-temp` (25 MB cap, CSV/XLSX/ZIP MIME whitelist, `000700`); `rpc_set_feature_enabled` blocks disabling `import_export` during active jobs (`000800`).                                                                                                              | Forward-only Import RPCs (create, chunked stage/validate, chunked idempotent commit, cancel, cleanup), `/api/imports/*` & `/api/exports/*` route handlers, lazy-loaded CSV/XLSX parser/generator, CSV formula-injection neutralization, downloadable templates & error reports, and Export buttons across Reports/Products/History.                                               |
| **PWA**              | `viewport.themeColor = '#2563EB'` (`[locale]/layout.tsx`); `src/proxy.ts` excludes file-extension paths (`.*\\..*`).                                                                                                                                                                                                                                   | `src/app/manifest.ts` (or `public/manifest.webmanifest`), 192×192 & 512×512 PNG icons, `public/sw.js` with strict static-only caching rules, `/offline.html` localized fallback, SW registration component, and `/sw.js` `no-cache` headers in `next.config.ts`.                                                                                                                  |
| **Backup & Restore** | `public.backup_history`, `private.restore_sessions`, `private.restore_staging_records`, `private.system_operations` singleton + `is_maintenance_active()` + `assert_not_in_maintenance()` + 11 table maintenance triggers (`000500`), storage media RLS blocking writes during maintenance (`000700`), `rpc_reconcile_inventory_balance()` (`000800`). | Forward-only Maintenance & Backup/Restore RPCs (acquire/heartbeat/release/owner-recovery with `fencing_token`, backup recording, restore session staging/validation, atomic full-restore commit with controlled trigger fencing & ledger balance rebuild), `/api/backups/*` endpoints, browser streaming ZIP orchestrator, maintenance banner, and Backup/Restore UI in Settings. |

---

## 2. Shared Prerequisite: Feature Management UI & Maintenance Banner (Phase 0)

Before individual optional modules are wired, complete the shared M4 control plane:

- **Feature Management UI (`src/components/settings/FeatureManagementTab.tsx`):**
  - Replace the read-only M3 placeholder in `SettingsWorkspace.tsx` (`modules` tab).
  - Display **Always On** non-toggleable badges for **Core Inventory** and **PWA** (never in `feature_flags`).
  - Provide interactive `Switch` toggles for the 4 locked V1 keys (`barcode_scanner`, `expiry_tracking`, `import_export`, `backup_restore`) calling a new Server Action `setFeatureEnabledAction` -> `public.rpc_set_feature_enabled`.
  - Display **Coming Soon (V2+)** modules (PO, POS/Sales, Multi-user, Multi-warehouse, Recipe deduction, Accounting, Offline sync) strictly as disabled read-only informational items (Master Spec B3 & K10).
- **Feature-Gated Navigation:** Pass `shell.enabledFeatures` from `AppShell.tsx` to `AppSidebar.tsx` and `MobileNavigation.tsx` so optional routes appear only when enabled.
- **Maintenance State Visibility:** Expose `maintenanceState` (`idle | active | recovery_required`) from `loadAppContextForOwner()` (via a read-only `rpc_get_maintenance_status()` or safe query) so `AppShell` displays a clear banner when maintenance/recovery is active.
- **Error Mapper Hardening (`src/lib/actions/error-mapper.ts`):** Add explicit localized mappings for `import_export` disable dependency, `backup_restore` disable dependency, `expiry_tracking` disable dependency vs. feature-disabled errors, and fencing-token / restore-validation errors.
- **Scoped M3 Polish (Locked to Exactly 4 Items — Decision #6):**
  1. **Image replacement ordering:** Update `src/lib/actions/products.ts`, `src/lib/actions/onboarding.ts`, and `src/lib/actions/settings.ts` so the database reference update succeeds **before** deleting the previous media object (preventing broken image pointers if the DB update fails).
  2. **Direct `/reports?report=expiry` route guard:** Guard direct navigation to `/reports?report=expiry` when `expiry_tracking` is disabled (server-side check returning a clean feature-disabled state instead of exposing expiry data).
  3. **`expiry_tracking` error mapping:** Separate feature-disabled errors from active-batch/open-opname disable-dependency errors in `src/lib/actions/error-mapper.ts`.
  4. **Consistent page context loading:** Standardize all `(app)/*` Server Component pages on `requirePageAppContext(locale)`.
  - _Scope boundary:_ Unrelated M3 technical debt remains outside Phase 0 unless a new security blocker is discovered.

---

## 3. Detailed Module Plans

---

### Module 1: Barcode Scanner (`barcode_scanner`)

#### 3.1.1 Functional Requirements (Master Spec B2, D3, G4, J2)

- Support retail barcode standards: **EAN-13, EAN-8, UPC-A, UPC-E, Code 128**.
- Preserve leading zeros end-to-end (`TEXT` storage; never parse barcodes as `Number`).
- Support two scan modes controlled by `feature_flags.config` (`keyboard_wedge`, `camera_scan`) with manual entry always available as fallback:
  1. **Keyboard wedge scanner** (USB/Bluetooth HID): captures rapid keystroke bursts terminated by `Enter`/`Tab` without hijacking normal typing in unrelated inputs.
  2. **Camera scanner**: activates only on secure context (`https://` or `localhost`/`127.0.0.1`), after explicit user action & browser camera permission, with camera selector (prefer rear `environment` camera on mobile) and torch/close controls.
- Integration points across M3 workflows:
  - **Products (`/products`, `/products/new`, `/products/[id]`):** Quick lookup/search by scan, fill `primaryBarcode` in `ProductForm`, and add secondary barcodes in `ProductDetailClient`.
  - **Stock In / Stock Out / Adjustments (`/stock-in`, `/stock-out`, `/adjustments`):** Scan opens/selects matching product line; if product is already present in a line with default unit, optionally increments quantity by 1 (or focuses line for Stock In cost/batch input).
  - **Stock Opname (`/stock-opname/[id]`):** Scan locates the matching product row, scrolls/focuses its `countedQuantity` input, and optionally supports "+1 scan increment" mode for fast shelf counting.
- Unmatched barcode feedback: clear localized warning ("Barcode tidak ditemukan") with quick link/suggestion to search manually or create product (on `/products`).

#### 3.1.2 Database Changes

> **APPROVED SCOPE DEVIATION (M4 Phase 3, 2026-12-14).** This section originally read "None required". The project owner explicitly approved **one** forward-only schema change for Phase 3 because barcode symbology identity could not be preserved, looked up, or deduplicated correctly with `barcode TEXT UNIQUE` alone. The approval covers exactly `supabase/migrations/20261214000080_product_barcodes_symbology_identity.sql` (and its pgTAP suite `12_barcode_symbology_identity.test.sql`). It does **not** authorize any other schema change, and no historical M1–M3 or M4 Phase 0–2 migration was modified.

**Why the migration is necessary.** The same digits are a different identity under different symbologies (`01234565` is simultaneously a valid EAN-8, a valid UPC-E and a valid numeric Code 128 payload), while different encodings can be the same product (UPC-E ↔ UPC-A ↔ EAN-13 all denote one GTIN). A raw-string unique constraint cannot express either fact: it blocks legitimate coexistence and it permits equivalent duplicates.

**Final identity architecture (`public.product_barcodes`):**

| Column          | Meaning                                                                                                                                                                                                                                                                                                                                             |
| :-------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `barcode`       | Original payload, preserved byte-for-byte (leading zeros intact). For an AIM `]E0` scan this is the full 13-digit transmitted GTIN. Never parsed as a number.                                                                                                                                                                                       |
| `symbology`     | `EAN_13`, `EAN_8`, `UPC_A`, `UPC_E`, `CODE_128`, `EAN_UPC` or `UNKNOWN`. Defaults to `UNKNOWN`; never inferred. `EAN_UPC` is the **family-level** value for `]E0`: a 13-digit packet that does not establish whether the symbol was EAN-13, UPC-A or UPC-E. Exact symbologies come only from the camera decoder (ZXing) or an explicit user choice. |
| `canonical_key` | Identity key computed **only by PostgreSQL** (`BEFORE INSERT OR UPDATE` trigger; a client-supplied value is overwritten). `GTIN13:<13 digits>` for EAN-13 / EAN_UPC / UPC-A (zero-padded) / UPC-E (expanded), `EAN_8:<8>`, `CODE_128:<payload>`, `UNKNOWN:<payload>`.                                                                               |

- `UNIQUE (canonical_key)` replaces `UNIQUE (barcode)`. Equivalent GTIN encodings therefore collide (`SQLSTATE 23505`) whether they were stored as EAN-13, UPC-A, UPC-E or `EAN_UPC`, while EAN-8 / UPC-E / Code 128 sharing the same digits coexist.
- `symbology` has a `CHECK`; `canonical_key` is `NOT NULL` with a blank default and a `CHECK (canonical_key <> '')`, so a missing trigger fails loudly. RLS, grants, the maintenance guard and `uq_product_barcodes_one_primary` are unchanged.
- Invalid payloads are rejected with distinct `23514` messages (wrong length, bad check digit, invalid UPC-E structure, unsupported characters, unsupported symbology).
- **Indexed lookup:** `public.rpc_find_product_barcodes(keys, legacy_raw)` resolves one scan in PostgreSQL. It is Owner-only (`private.require_owner()`), enforces the `barcode_scanner` flag, takes arrays as bound parameters (barcode characters can never alter the query), caps candidates, and uses `uq_product_barcodes_canonical_key` and `idx_product_barcodes_barcode` (verified with `EXPLAIN` on 50,000 rows: a `BitmapOr` of those two indexes, no sequential scan). Matching is **exact and case-sensitive**; there is no case-folding fallback and no `lower()` index.

**How legacy `UNKNOWN` values are handled (data-safety rules).**

- Every pre-existing row becomes `UNKNOWN`. Symbology is **never** inferred from digit count, a valid check digit, or a numeric-only payload. A legacy `4006381333931` stays `UNKNOWN` even though it is a valid EAN-13.
- Nothing is deleted, merged, re-assigned or re-typed by the migration. Because the old `UNIQUE (barcode)` guaranteed raw uniqueness, the all-`UNKNOWN` backfill cannot collide under the new key; a defensive pre-flight still aborts the **whole** migration (single transaction, no partial change) naming the colliding record ids.
- Legacy rows that are 12/13-digit zero-padding aliases of each other on different products are **preserved** and reported by `private.legacy_barcode_identity_overlaps()` plus a migration `WARNING` listing both record ids, for manual resolution.
- A trigger rejects creating a barcode that is an alias of another product's legacy `UNKNOWN` row (`23505`), so a legacy row can never be silently shadowed by a confirmed identity. Unrelated updates (e.g. `is_primary`) never re-validate legacy rows.
- The Owner classifies a legacy row **explicitly** (`classifyLegacyBarcodeAction`, Product detail page). Only `UNKNOWN` rows are eligible, the payload must satisfy the chosen symbology, and any resulting collision is reported instead of resolved silently.

#### 3.1.3 UI & Workflow Changes

- **Selected Library (Decision #1 — Locked):** Use **`@zxing/browser` + `@zxing/library`** loaded strictly via `next/dynamic(..., { ssr: false })` inside `src/components/barcode/CameraBarcodeReader.tsx`. Do **not** use `html5-qrcode`. Pin verified versions, audit transitive dependencies (`npm audit`), and verify bundle isolation (zero ZXing code in initial page bundles).
- New reusable client component `src/components/barcode/BarcodeScannerDialog.tsx` + lazy-loaded camera engine `src/components/barcode/CameraBarcodeReader.tsx`.
- New hook `src/lib/barcode/use-keyboard-wedge.ts` preserving **keyboard-wedge HID** support as a first-class fallback (configurable inter-keystroke threshold, e.g., `< 50ms`, minimum length `>= 4`, ignores modifier chords and non-scanner textareas unless scan mode is active).
- Add scan trigger buttons (rendered only when `enabledFeatures.barcode_scanner === true`) to:
  - `ProductListClient.tsx` (beside `SearchInput`)
  - `ProductForm.tsx` (beside Primary Barcode field)
  - `ProductDetailClient.tsx` (beside Add Barcode field)
  - `TransactionWorkbench.tsx` (header scan bar + `loadTransactionFormBootstrap` passing `barcodeScannerEnabled`)
  - `StockCountWorkspace.tsx` (scan bar + update `stock-opname/[id]/page.tsx` to load `product_barcodes` and `barcodeScannerEnabled`).
- For expiry-tracked products in Stock Opname with multiple batches: scanning selects/highlights all matching batch rows and focuses the earliest-expiry batch instead of blindly incrementing an ambiguous batch.

**Normalization & lookup rules (single implementation: `src/lib/barcode/barcode-utils.ts`, used by every workflow).**

1. Input is normalized as a string (control characters stripped, trimmed); leading zeros are significant (`00123456` never matches `123456`).
2. **Typed input** is looked up by exactly one identity key: camera scans use the symbology reported by ZXing; HID scans use a supported AIM identifier; manual input uses an explicit user choice. Scanner-provided symbology can never be overridden by an incompatible manual choice (`symbology_conflict`; even `EAN_13` does not override a `]E0` family scan). Scan metadata carries a `typed` flag so the parser's display guess is never mistaken for an authority (`getAuthoritativeSymbology`).
3. **Untyped input** evaluates every legitimate identity (`getIdentityCandidates`), including Code 128 for any printable payload, so a numeric Code 128 that also passes a GTIN check digit is found.
4. Legacy `UNKNOWN` rows match only by exact raw payload or pure 12/13-digit zero-padding aliases and never outrank a typed match.
5. Outcome: one product → `matched`; several products sharing one identity → `duplicate`; several products under different identities (untyped input) → `ambiguous`; none → `not_found`. `duplicate`/`ambiguous` always require explicit user selection — nothing is auto-chosen.
6. **Lookup is server-side and indexed.** Each scan calls `lookupBarcodeAction`, which plans the candidate identity keys and legacy raw forms from the scan alone, asks PostgreSQL for just those rows (`rpc_find_product_barcodes`), and applies the same pure matching rules to the result. The barcode catalog is **never** sent to the browser or searched client-side, so correctness does not depend on catalog size or on PostgREST's `max_rows` (which is not raised). A miss is a miss: nothing is retried with a different case.
7. **Exact, case-sensitive identity.** Code 128 distinguishes upper and lower case, so `StockWise01` and `stockwise01` are different identities that may coexist on different products, and each exact scan resolves its own product. Payloads are never lowercased or uppercased, in storage, in the identity key (`CODE_128:<payload>`), in legacy `UNKNOWN` matching (`UNKNOWN:<payload>`) or in lookup. Only numeric GTIN payloads are normalized, and only by their documented GS1 rules (zero-padding / UPC-E expansion).
8. **Product detail comes from the server, by the resolved id.** For a uniquely resolved product the action loads the minimum detail the scanning workflow renders, through the Owner's RLS-scoped client and keyed by the resolved product id; the product is never searched for again in a client-side array. `ambiguous`, `duplicate`, `not_found` and `invalid` outcomes return no product data. The context decides what is returned:
   - **Products:** the list row for that product. If the (size-limited) list the page rendered does not contain it, a result card with a link to the product detail page is shown, so a successful scan is never presented as not found.
   - **Stock In / Stock Out / Adjustment:** the full transaction product (units, balance, expiry batches) built by the same code as the page bootstrap (`assembleTransactionProduct`). The eligibility rule is unchanged: archived products are unusable for Stock In, and for Stock Out and Adjustments unless they still hold stock; an ineligible archived product is reported as archived, not as not found. The product is merged into the workflow's list by id, never duplicated.
   - **Stock Opname:** every row of that product inside **that** session (one per batch), merged into the workspace by row id with its draft and stale state, even when the session has more than 1,000 rows. A product with no row in the session is reported as not in the session.
     Consecutive in-flight scans build on each other: the workbench's lines and the opname drafts and rows are mirrored in refs that are updated synchronously.
9. **Persistence** requires an explicit symbology whenever a payload is valid under more than one (`requiresExplicitSymbologyChoice`); unambiguous payloads (e.g. `ABC-123`, `00899123456`) are accepted without a choice. Create, add, and classify all share `resolvePersistedBarcode` and pre-check identity conflicts **before** creating a product, so a conflict never leaves an orphan product.
10. Errors are distinct: empty, too long, invalid characters, invalid length, invalid check digit, invalid structure, symbology conflict, unsupported AIM identifier, invalid AIM payload, duplicate identity, legacy identity conflict.

**Known limitations that are outside barcode scanning (documented, not changed).** The general
catalog pages still load their lists with PostgREST's default 1,000-row response cap and filter or paginate
them in memory: the Products list (products and its barcode text search), the Stock In / Out / Adjustment
product pickers, and the Stock Opname page's item list. Barcode scanning no longer depends on those lists
(see rule 8), but manual browsing, text search and manual product selection in those pages remain limited
to the loaded rows until they are given server-side pagination and search.

**AIM symbology identifiers (ISO/IEC 15424 / GS1 General Specifications) — meaning and deliberately supported behavior.** Standard transmission only; add-on data is **never stripped or discarded**: any identifier that carries it is rejected whole and its payload is never looked up.

| Identifier      | Meaning                                                       | Handling                                                                                                                                 |
| :-------------- | :------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------- |
| `]E0`           | EAN-13 / UPC-A / UPC-E, 13 digits, no add-on                  | **Supported** → `EAN_UPC` (family). Full 13-digit payload preserved; identity = GTIN-13. 12, 8, 15 or 18 digits ⇒ `invalid_aim_payload`. |
| `]E1`           | Two-digit EAN/UPC add-on (supplement only)                    | **Rejected** (`EAN_UPC_ADDON_2`).                                                                                                        |
| `]E2`           | Five-digit EAN/UPC add-on (supplement only)                   | **Rejected** (`EAN_UPC_ADDON_5`).                                                                                                        |
| `]E3`           | EAN-13 / UPC-A / UPC-E **with** add-on data (15 or 18 digits) | **Rejected** (`EAN_UPC_WITH_ADDON`); the base GTIN is not looked up behind the scenes.                                                   |
| `]E4`           | EAN-8, 8 digits                                               | **Supported** → `EAN_8`. Any other length ⇒ `invalid_aim_payload`.                                                                       |
| `]C0`           | Standard Code 128                                             | **Supported** → `CODE_128`. Empty payload ⇒ `invalid_aim_payload`.                                                                       |
| `]C1`           | GS1-128 (FNC1 in first symbol position)                       | **Rejected** (`GS1_128`), never treated as ordinary Code 128.                                                                            |
| `]C2`           | Code 128 with FNC1 in second symbol position                  | **Rejected** (`CODE_128_FNC1_SECOND_POSITION`): a different data format that is not implemented.                                         |
| `]C4`           | ISBT-128                                                      | **Rejected** (`ISBT_128`): a different data format that is not implemented.                                                              |
| any other `]cm` | Other symbologies (e.g. `]d2` Data Matrix, `]Q3` QR)          | **Rejected** (`UNSUPPORTED_AIM_SYMBOLOGY`).                                                                                              |

_Sources and confidence._ `]E0`, `]E3`, `]E4` are taken from the GS1 General Specifications symbology-identifier table (as reproduced in a GS1 change notification). `]E1`/`]E2` (supplement-only packets) and `]C2` (FNC1 in second position) are corroborated by vendor AIM identifier tables (Zebra, NCR, Honeywell). `]C4` = ISBT-128 is stated in the project owner's specification and one vendor table; the ISO/IEC 15424 text itself was not available to verify `]E1`, `]E2` and `]C4`. Because all three are rejected, only their diagnostic label depends on that; no behavior does. Supporting any of them requires implementing its complete parsing and data handling first.

No scanner-specific profile exists. A scanner that emits a non-standard payload must be handled by an explicit, documented profile added later; standard parsing is never weakened globally.

#### 3.1.4 Security & Authorization Requirements

- Feature flag `barcode_scanner` read server-side from `context.enabledFeatures` (never trusted solely from client state).
- Camera access restricted to same-origin via existing `Permissions-Policy: camera=(self)` (`next.config.ts:22`).
- Strict input sanitization on scanned string (trim control characters, enforce 1–128 char length matching DB check constraint `product_barcodes`).
- Camera media streams (`MediaStreamTrack.stop()`) MUST be released deterministically on dialog close, route unmount, or decode success to prevent lingering hardware access.
- Barcode lookup uses existing Owner-authenticated queries/props (no anonymous barcode lookup endpoint).

#### 3.1.5 Dependencies on M0–M3 Features

- M1 `product_barcodes` table & constraints.
- M2 `rpc_set_feature_enabled` for toggling `barcode_scanner`.
- M3 `ProductCombobox`, `TransactionWorkbench`, `StockCountWorkspace`, `ProductForm`, `ProductDetailClient`, `ProductListClient`, and `loadTransactionFormBootstrap` (which already loads `barcodes[]`).

#### 3.1.6 Edge Cases & Failure Recovery

- **Insecure context (plain HTTP on LAN IP):** Browser blocks `getUserMedia`; UI gracefully hides/disables camera tab with clear HTTPS explanation and keeps keyboard wedge + manual input functional.
- **Camera permission denied / no camera device:** Display localized inline alert (`role="alert"`) with retry/fallback to keyboard wedge or manual entry; never crash dialog.
- **Duplicate scan bounce:** Debounce identical barcode reads (e.g., 1,200 ms cooldown) to prevent accidental double-increments in Stock Out / Opname.
- **Leading zeros (`00123456`, `0899...`):** Keep strictly as `string` everywhere; verified in unit & E2E tests.
- **Archived product scanned on Stock In:** Show clear warning that archived products cannot receive Stock In (matching DB rule).

#### 3.1.7 Automated Tests & Acceptance Criteria

- **Unit (`Vitest`):** Keyboard wedge detector timing/filtering, barcode normalization preserving leading zeros, multi-batch opname match behavior, camera permission error state rendering.
- **E2E (`Playwright`):**
  - Enable `barcode_scanner` in Feature Management -> scan button appears in Products, Stock In/Out, and Stock Opname.
  - Simulate keyboard-wedge barcode entry (`0899123456789` + `Enter`) in Stock Out & Stock Opname -> selects exact product and updates/focuses line.
  - Unmatched barcode shows clear non-destructive error message.
  - Disable `barcode_scanner` -> scan triggers disappear while manual barcode fields remain readable.
- **Acceptance Criteria:** Initial JS bundle size does not include camera decoder library; camera stream always stops on close; works smoothly at `360px` mobile viewport.

#### 3.1.8 Implementation Risks

- **`@zxing/browser` & `@zxing/library` maintenance-mode status:** Upstream ZXing-JS repositories are effectively in low-activity/maintenance mode. Mitigate by locking verified releases, auditing transitive dependencies with `npm audit`, isolating all ZXing imports behind a thin internal adapter (`CameraBarcodeReader.tsx`) so the decoder engine can be swapped cleanly in the future, and keeping keyboard-wedge HID + manual barcode entry as zero-dependency fallbacks.
- **Browser & device camera compatibility:** `getUserMedia`, rear-camera selection (`facingMode: 'environment'`), torch control, and close-range macro autofocus vary across iOS Safari (especially standalone PWA mode), Android Chrome/WebView, and Firefox desktop. Mitigate with defensive feature detection, explicit camera device selector when multiple cameras exist, deterministic `MediaStreamTrack.stop()` cleanup, and immediate fallback to keyboard-wedge HID or manual entry.
- **Node.js 24 runtime requirement.** `@zxing/library@0.23.0` declares `engines.node >= 24.0.0`. The project is standardized on **Node.js 24 LTS**: `.nvmrc` (`24`), `package.json` `engines` (`node >=24`, `npm >=11`), `.npmrc` (`engine-strict=true`), and CI (`node-version-file: .nvmrc`). Node 22 is **not** a supported runtime for this dependency set. Vercel offers Node 24.x (GA) and Netlify defaults new sites to Node 24; **existing Netlify sites must be switched manually** (set `NODE_VERSION=24` or rely on `.nvmrc`), and Vercel projects must select Node.js 24.x in Project Settings. Deployment targets were not exercised from this repository.
- **ZXing maintenance status.** Both ZXing packages are pinned to exact versions (`@zxing/browser` `0.2.1`, `@zxing/library` `0.23.0`, no ranges) and remain upstream low-activity/maintenance-mode projects. All ZXing code stays behind `CameraBarcodeReader.tsx`, is loaded only through `next/dynamic(..., { ssr: false })`, and is absent from entry bundles (verified from the build manifests and a network-level E2E assertion), so the engine can be swapped without touching workflows.
- **Physical scanner compatibility: NOT VERIFIED.** No physical USB/Bluetooth HID scanner or physical camera was available. HID behavior is verified only by software keyboard-event simulation, and camera behavior only against a mocked ZXing reader. Real-device compatibility (scan speed, terminator and prefix configuration, AIM identifier emission, rear-camera selection, iOS Safari standalone mode) must be validated on hardware before relying on it in production. This does not block Phase 3 completion.
- **Keyboard wedge false positives:** Fast typists or password autofill could trigger naive listeners; mitigate by binding wedge capture to an explicit scan input/toggle or strict inter-keystroke delta + focus rules.

---

### Module 2: Expiry Alerts (`expiry_tracking`)

#### 3.2.1 Functional Requirements (Master Spec B2, D7, E6, F8, F9)

- Dedicated in-app **Expiry Alerts** view (`/expiry`) active only when `expiry_tracking` feature flag is enabled (zero email/WhatsApp/push notifications in V1).
- Categorize positive-balance batches (`batch_inventory_balances.quantity_on_hand > 0`) strictly against **business-timezone today** (`business_settings.timezone`) using configurable `business_settings.expiry_warning_days` (default `[30, 14, 7, 1]`):
  - **Expired (`expiry_date < business_today`)**
  - **Expiring Soon buckets** derived from sorted `expiry_warning_days` (e.g., `<= 1 day`, `<= 7 days`, `<= 14 days`, `<= 30 days`)
  - **Safe (`> max(warning_days)`)** (optional view/filter)
- Display per-batch details: Product Name, SKU, Batch Number, Expiry Date, Days Remaining / Overdue, Quantity On Hand + Base Unit, Estimated Valuation (using product `average_unit_cost`), and Alert Status Badge.
- **Guided Expired Disposal Action:** From any expired batch row, provide a quick action ("Buang / Catat Kedaluwarsa") linking to `/stock-out?productId=...&reason=expired&qty=...` (or opening a focused disposal confirmation calling `rpc_create_and_post_inventory_transaction` with `transaction_type = 'stock_out'`, `reason_code = 'expired'`, and explicit `batch_id` — which M2 `000900:762-842` already supports!).
- **Dashboard Actionable Widget:** Upgrade Dashboard expiry area (when `expiry_tracking` is enabled) to include a compact "Batch Mendekati / Lewat Kedaluwarsa" list (top 5–8 most urgent batches) linking directly to `/expiry`.
- **Route Guard:** Direct navigation to `/expiry` or `/reports?report=expiry` when `expiry_tracking = false` must display a clean feature-disabled state (with link to Settings -> Feature Management) instead of exposing raw batch tables.
- **Disable Dependency UX:** Attempting to turn off `expiry_tracking` in Feature Management while positive batch stock or open expiry stock counts exist displays the exact blocking count/guidance (enforced server-side by `rpc_set_feature_enabled`).

#### 3.2.2 Database Changes

- **None required** for core expiry alerts (all tables, indexes `idx_stock_batches_fefo` / `idx_stock_batches_expiry_date`, FEFO RPC, and disable-dependency checks in `rpc_set_feature_enabled` already exist in M1–M2).
- Optional non-breaking enhancement: ensure `business_settings.expiry_warning_days` updates also stay aligned with `feature_flags.config.warning_days` (or designate `business_settings.expiry_warning_days` as single canonical source of truth in Settings & metrics).

#### 3.2.3 UI & Workflow Changes

- New route `src/app/[locale]/(app)/expiry/page.tsx` + client workspace `src/components/expiry/ExpiryAlertsWorkspace.tsx` (summary KPI cards, urgency bucket filter tabs, search by product/SKU/batch, print-friendly + Export CSV/XLSX hook when `import_export` is also enabled, responsive cards at `360px`).
- Add `expiry` item to `APP_ROUTES` & `MAIN_NAV_ITEMS` under **Operations** (visible only when `enabledFeatures.expiry_tracking === true`; Decision #3).
- Support pre-filled query parameters (`productId`, `reason=expired`, optional `batchId`) or direct guided disposal modal calling `createAndPostInventoryTransactionAction` with `reason_code: 'expired'` + UUID idempotency key.
- Guard `/reports?report=expiry` server-side in `src/app/[locale]/(app)/reports/page.tsx` when `expiry_tracking` is disabled (included in Phase 0 M3 Polish).
- Update `src/app/[locale]/(app)/dashboard/page.tsx` to render urgent expiry batch preview card when `expiry_tracking` is enabled.

#### 3.2.4 Security & Authorization Requirements

- Hiding navigation is **never** sufficient: `/expiry` and `/reports?report=expiry` Server Components must enforce `requirePageAppContext(locale)` (Owner auth + onboarding) **and** check `context.enabledFeatures.expiry_tracking === true` server-side before querying or returning batch alert data.
- Guided disposal uses existing `createAndPostInventoryTransactionAction` -> `rpc_create_and_post_inventory_transaction` (which independently enforces `private.require_owner()`, `private.assert_not_in_maintenance()`, `private.is_feature_enabled('expiry_tracking')`, and blocks non-`expired` reasons from consuming expired batches).
- Never auto-delete expired stock; every disposal must be an explicit, audited ledger transaction.

#### 3.2.5 Dependencies on M0–M3 Features

- M1 `stock_batches`, `batch_inventory_balances`, `business_settings.expiry_warning_days`.
- M2 `rpc_create_and_post_inventory_transaction` (explicit `batch_id` + `reason_code = 'expired'`) and `rpc_set_feature_enabled`.
- M3 `evaluateExpiryStatus()`, `loadCanonicalInventoryMetrics()`, `TransactionWorkbench`, `ReportsWorkspace`, and `SettingsWorkspace` (`expiryWarningDays`).

#### 3.2.6 Edge Cases & Failure Recovery

- **Timezone boundary crossing (e.g., `Asia/Jakarta` UTC+7 vs UTC):** Always compute `businessToday` via `getBusinessLocalDateIso(context.settings.timezone)` (UI/Server) matching PostgreSQL `private.get_business_today()`.
- **Custom unsorted or duplicate `expiry_warning_days`:** Deduplicate and sort ascending before bucket classification.
- **Disposing an already-consumed batch (concurrent tab):** DB RPC rejects insufficient batch balance (`23514`); UI maps error cleanly and refreshes data.
- **Disabling `expiry_tracking` when stock exists:** `rpc_set_feature_enabled` rejects with `23514`; UI explains why and links to `/expiry` to clear/dispose remaining batch stock or close open stock counts first.

#### 3.2.7 Automated Tests & Acceptance Criteria

- **Unit (`Vitest`):** Bucket classification across custom thresholds, timezone boundary date comparisons, and feature-disabled route guard rendering.
- **pgTAP (existing `05`, `06` + regression):** Confirm expired batch normal-sale block, `reason_code = 'expired'` disposal, and `expiry_tracking` disable dependency block.
- **E2E (`Playwright`):**
  - Enable `expiry_tracking` -> create expiry-tracked product -> Stock In 2 batches (1 expired date, 1 near-expiry date) -> verify `/expiry` shows both in correct buckets -> attempt normal Stock Out of expired batch fails -> execute guided expired disposal (`reason_code = 'expired'`) -> verify batch balance becomes `0` and `rpc_reconcile_inventory_balance` is consistent -> verify `360px` mobile layout has 0 overflow.

#### 3.2.8 Implementation Risks

- **Threshold mismatch between `business_settings.expiry_warning_days` and `feature_flags.config.warning_days`:** Must enforce a single canonical source (`business_settings.expiry_warning_days`) so Dashboard, `/expiry`, and `/reports?report=expiry` never disagree.

---

### Module 3: CSV/XLSX Import & Export (`import_export`)

#### 3.3.1 Functional Requirements (Master Spec H1, H2, H3, H6, H8, K9)

- **Feature-gated** by `import_export` flag (both UI and server/DB RPCs).
- **Import Capabilities:**
  - Accepted formats: **`.csv` and `.xlsx` only** (explicitly reject `.xls`, `.xlsm`, macro-enabled, encrypted, or malformed files).
  - Hard limits: **10 MB file size**, **10,000 data rows per job**, **< 1 MB chunk payload** per server/RPC call.
  - Supported M4 import types (**Decision #2 — Locked**):
    1. **Products** (`product_name`, `sku`, `barcode`, `category`, `description`, `base_unit`, `purchase_price`, `selling_price`, `minimum_stock`, `tracks_expiry`):
       - **NEVER overwrites existing products** (Master Spec H1 & K9). Duplicate SKU or barcode is rejected (or skipped if `duplicate_policy = 'skip'`, never updated).
       - `category` (when provided) must match an existing active category (case-insensitive trimmed match; no silent category creation in V1).
       - `base_unit` must match an existing active unit (by code or name).
    2. **Opening Stock** (`sku`, `quantity`, `unit`, `unit_cost`, `batch_number`, `expiry_date`, `manufactured_date`):
       - Must post through the authoritative inventory engine logic (`opening_stock` transactions + allocations + `stock_movements` + balance updates), **never** writing `inventory_balances` directly.
       - Respects `tracks_expiry` + `expiry_tracking` feature flag, `allows_decimal`, unit conversion factor, and duplicate opening-stock rules.
    - **Categories Import Deferred to V2:** Even though the M1 database `import_jobs.import_type` CHECK constraint already permits `'categories'`, M4 UI, templates, Server Actions, and Route Handlers must **not** expose Categories Import (allow only `'products'` and `'opening_stock'` in M4).
  - **Selected Parser/Writer Stack (Decision #1 — Locked):**
    - **CSV:** `papaparse` **v5.7.1 or newer verified safe release**.
    - **XLSX:** `read-excel-file` (reading) + `write-excel-file` (writing) — **not** ExcelJS and **not** vulnerable SheetJS `xlsx` 0.18.x.
    - Pre-installation gate: verify current versions, transitive dependencies, client/server bundle sizes, compatibility with **Next.js 16.5.1** (App Router / Turbopack/Webpack), and run `npm audit` immediately after installation.
  - **Downloadable Templates:** Provide localized CSV & XLSX templates for each import type.
  - **Hosting-Safe Workflow (Master Spec H2 & H8):**
    1. Request signed upload URL to `stockwise-temp` (`imports/{jobId}/{uuid}.{ext}`) -> browser uploads raw file directly to Supabase Storage (bypasses Next.js 1 MB serverless body limit).
    2. Browser lazy-loads parser to validate structure & preview sample rows.
    3. Browser sends normalized rows in bounded chunks (e.g., 200–500 rows/call, < 1 MB) to Server Action / Route Handler -> DB staging RPC writes `private.import_job_rows` and runs authoritative server-side validation for every row.
    4. Owner reviews validation summary (valid vs. invalid counts + row-level error preview) and clicks Confirm Commit.
    5. Commit executes in bounded idempotent chunks via DB RPC (partial success allowed: valid rows commit, invalid rows remain recorded with reasons); progress bar updates cleanly.
    6. Owner can download an **Import Error Report** (CSV/XLSX) containing original row numbers and localized failure reasons.
    7. Cleanup expired `stockwise-temp` objects and staging rows past `expires_at` (24h).
- **Export Capabilities:**
  - Formats: **CSV (UTF-8 with BOM option for Excel compatibility) and XLSX**.
  - Entities: Products, Current Stock, Stock Movements, Stock In, Stock Out, Expiry (when enabled), Stock Opname, and Import Errors.
  - Respect active page filters (search, category, status, date range, includeArchived) and cap at **10,000 rows/export** (with explicit warning if truncated).
  - **CSV Formula Injection Protection (Master Spec H3):** Prefix any untrusted cell starting with `=`, `+`, `-`, `@`, `\t`, or `\r` with a leading single quote (`'`) or neutral escape when serializing CSV.
  - **XLSX Cell Type Safety:** Write all untrusted text fields strictly as string cells (never formula cells); write validated numbers & dates with proper numeric/date cell types; preserve barcodes/SKUs as text (leading-zero safe).

#### 3.3.2 Database Changes (Forward-Only Migration `20261214000100_import_export_rpcs.sql`)

Tables `public.import_jobs` and `private.import_job_rows` already exist from M1 (`000500`), and `authenticated` currently has `SELECT`-only on `import_jobs` and zero access to `private.import_job_rows`. Add `SECURITY DEFINER` (`SET search_path = ''`) RPCs:

1. `public.rpc_create_import_job(p_import_type, p_file_format, p_original_filename, p_storage_path, p_duplicate_policy, p_idempotency_key)` — enforces Owner, not-in-maintenance, `import_export` enabled, creates `import_jobs` row (`status = 'uploaded'`), supports idempotent replay.
2. `public.rpc_stage_import_rows(p_import_job_id, p_rows JSONB)` — inserts/validates a chunk of rows into `private.import_job_rows` (checks SKU/barcode uniqueness within DB & within job, unit existence & `allows_decimal`, category existence, expiry rules, numeric bounds) and updates job counters (`total_rows`, `valid_rows`, `invalid_rows`, `status = 'staging' | 'validated'`).
3. `public.rpc_commit_import_chunk(p_import_job_id, p_chunk_size INTEGER DEFAULT 200)` — locks job `FOR UPDATE`, processes next batch of `validation_status = 'valid'` rows idempotently (`processed` / `skipped` / `failed`), inserts products/barcodes OR calls internal/authoritative opening-stock posting logic (using deterministic per-row/per-chunk idempotency key so retries never duplicate!), updates counters, transitions to `completed` / `completed_with_errors`, and writes `audit_logs`.
4. `public.rpc_get_import_job_errors(p_import_job_id, p_limit, p_offset)` — Owner-only read of invalid/failed rows from `private.import_job_rows` for UI preview & error report download.
5. `public.rpc_cancel_import_job(p_import_job_id)` & `public.rpc_cleanup_expired_import_jobs()` — marks cancelled/expired jobs and deletes expired `private.import_job_rows` (storage cleanup triggered by server route).

- All RPCs: explicit `REVOKE ALL FROM PUBLIC, anon, authenticated; GRANT EXECUTE TO authenticated, service_role;`.

#### 3.3.3 UI & Workflow Changes

- Dedicated route `src/app/[locale]/(app)/import-export/page.tsx` under **Operations** navigation (visible only when `enabledFeatures.import_export === true`, and independently enforced server-side via `requirePageAppContext(locale)` + `enabledFeatures.import_export` check — Decision #3):
  - Multi-step Import Wizard (Select Type [`Products` or `Opening Stock` only] & Download Template -> Upload & Client Parse -> Validation Review -> Chunked Commit & Progress -> Summary & Error Report Download).
  - Recent Import Jobs history table with status badges, row counts, cancel action (for open jobs), and error report download.
- Export buttons (`Export CSV`, `Export XLSX`) integrated into:
  - `ReportsWorkspace.tsx` (replacing `reports.exportDeferredNote` when `import_export` is enabled, honoring active tab + date range + `includeArchived`).
  - `ProductListClient.tsx` (respecting active filters).
  - `StockHistoryClient.tsx` (respecting active tab + filters).
  - `ExpiryAlertsWorkspace.tsx` (when both `expiry_tracking` & `import_export` are enabled).
- Route Handlers:
  - `POST /api/imports/upload-url` — verifies Owner + `import_export` + file metadata (ext/MIME/size <= 10 MB), creates signed upload URL on `stockwise-temp`.
  - `POST /api/imports/validate-file` — verifies uploaded object magic bytes (`PK\x03\x04` for XLSX without macros/encrypted OLE2; UTF-8 text validation for CSV) before staging.
  - `GET /api/exports/[entity]` (or `POST`) — verifies Owner + `import_export`, runs paged queries (up to 10,000 rows), streams sanitized CSV or XLSX attachment with `Content-Disposition: attachment` and `Cache-Control: no-store`.

#### 3.3.4 Security & Authorization Requirements

- Owner auth + `import_export` feature flag verified server-side in every Page, Route Handler, Server Action, and PostgreSQL RPC (hiding navigation is not sufficient).
- Reject `'categories'` import requests at the M4 Server Action / Route Handler / RPC boundary (deferred to V2; allow `'products'` and `'opening_stock'` only).
- Magic-byte inspection on uploaded files (reject spoofed `.xlsx` that is actually `.xls` OLE2 `D0 CF 11 E0`, macro-enabled `xl/vbaProject.bin`, ZIP bombs, or SVG/HTML).
- Client preview is strictly non-authoritative: every row is re-validated in PostgreSQL RPCs before commit.
- CSV formula neutralization on all exported untrusted text cells (`=`, `+`, `-`, `@`, `\t`, `\r`).
- Avoid vulnerable SheetJS (`xlsx` npm 0.18.x) and heavy `exceljs`; use verified `papaparse >= 5.7.1`, `read-excel-file`, and `write-excel-file`, verified via `npm audit` and Next.js 16.5.1 compatibility checks.
- Never allow `import_export` to be disabled while an active job exists (already enforced by `rpc_set_feature_enabled`).

#### 3.3.5 Dependencies on M0–M3 Features

- M1 `import_jobs`, `private.import_job_rows`, `stockwise-temp` bucket, maintenance triggers.
- M2 `rpc_create_and_post_inventory_transaction` (for Opening Stock posting) and `rpc_set_feature_enabled`.
- M3 `Products`, `Categories`, `Units`, `ReportsWorkspace`, `StockHistoryClient`, and `error-mapper.ts`.

#### 3.3.6 Edge Cases & Failure Recovery

- **Mid-commit network drop / browser reload:** Because each chunk commits atomically in DB and marks rows `processed`/`failed`, resuming or retrying `rpc_commit_import_chunk` only processes remaining `valid` rows — zero duplicate products or opening-stock ledger entries.
- **Duplicate SKUs/barcodes inside the same uploaded file:** Staging validation checks both existing DB records and earlier rows within the same `import_job_id` so intra-file duplicates are caught before commit.
- **Row count > 10,000 or file > 10 MB:** Rejected immediately on client AND server with clear localized limit message.
- **Leading zeros in CSV/XLSX barcodes & SKUs:** Parser must read barcode/SKU columns as raw strings; templates format barcode columns as Text (`@`).
- **Maintenance mode activated mid-import:** Staging/commit RPC calls `assert_not_in_maintenance()` and fails safely (`55P03`) without partial corruption.
- **Orphaned uploads in `stockwise-temp`:** Cleanup job/action removes expired objects past `expires_at` (24h).

#### 3.3.7 Automated Tests & Acceptance Criteria

- **Unit (`Vitest`):** CSV formula injection sanitization (`=CMD(...)`, `+1`, `-1`, `@SUM`, `\t=1`), XLSX magic-byte & macro-rejection validator, row normalizer (leading-zero preservation, decimal/boolean parsing, intra-file duplicate detection).
- **pgTAP (`supabase/tests/10_import_export_rpcs.test.sql`):** Auth/RLS isolation of `private.import_job_rows`, `import_export` flag enforcement, non-overwrite duplicate policy (`reject` & `skip`), chunked Opening Stock posting creating exact ledger movements + `rpc_reconcile_inventory_balance = true`, idempotent chunk retry, and `import_export` disable block during active jobs.
- **E2E (`Playwright`):**
  - Enable `import_export` -> import CSV with valid + invalid product rows -> verify validation preview -> commit -> verify valid products created, invalid rows excluded, error report downloadable.
  - Import Opening Stock CSV -> verify stock balances & movement ledger updated accurately and reconciled.
  - Export Products & Reports to CSV/XLSX -> verify `200 OK`, `Content-Disposition`, formula payload neutralized, and `360px` mobile layout clean.

#### 3.3.8 Implementation Risks

- **Serverless timeout / memory limits on 10,000-row XLSX:** Mitigate with browser-side chunked parsing for imports, paged DB reads (`500`–`1000` rows/page) for exports, and hard 10,000-row cap.
- **Opening Stock import performance & lock contention:** Committing in chunks (e.g., 100–200 rows per RPC call) with deterministic product-ID ordering prevents deadlocks and fits well within serverless timeouts.

---

### Module 4: Progressive Web App — PWA (Always-On)

#### 3.4.1 Functional Requirements (Master Spec A3, B2, D3, J4, K7)

- Always enabled (never appears as a toggle in `public.feature_flags`).
- **Web App Manifest** (`src/app/manifest.ts` -> `/manifest.webmanifest`):
  - `name: "StockWise"`, `short_name: "StockWise"`, `start_url: "/id/dashboard"`, `scope: "/"`, `display: "standalone"`, `background_color: "#F8FAFC"`, `theme_color: "#2563EB"`, Indonesian/clean description, and PNG icons **192×192**, **512×512**, plus maskable variant.
- **Service Worker (`public/sw.js`):**
  - Pre-caches only static offline fallback page (`/offline.html`) and static app icons.
  - Uses cache-first / stale-while-revalidate **STRICTLY** for immutable Next.js static assets (`/_next/static/*`, `/icons/*`, static fonts).
  - For document navigations (`request.mode === 'navigate'`): **Network-only** with fallback to `/offline.html` when offline — **NEVER caches authenticated HTML/RSC responses**.
  - Explicitly bypasses (network-only, zero caching) all:
    - `/api/*`, `/auth/*`, Supabase URLs (`*.supabase.co`, `:54321`, `/storage/v1/*`, `/rest/v1/*`, `/auth/v1/*`),
    - `POST`/`PUT`/`PATCH`/`DELETE` requests and Next.js Server Action requests (`Next-Action` header, `RSC: 1` header),
    - Signed URLs (any URL containing `token=` or `/storage/v1/object/sign/`).
  - Cleans up old cache versions on `activate` and clears any non-static runtime caches defensively on logout (`postMessage({ type: 'CLEAR_RUNTIME_CACHES' })`).
- **Offline Fallback Page (`public/offline.html`):**
  - Lightweight, self-contained bilingual (ID/EN) static page explaining that internet connectivity is required for StockWise inventory data and providing a "Coba Lagi / Retry" button. Explicitly states no offline stock mutations are queued.
- **Installability & Update UX:**
  - Lightweight client `PwaRegistrar` mounted in `src/app/[locale]/layout.tsx` registering `/sw.js` in production/secure contexts (skipping registration during Playwright tests if needed or handling cleanly without breaking E2E).

#### 3.4.2 Database Changes

- **None.**

#### 3.4.3 UI & Workflow Changes

- Add `public/icons/icon-192x192.png`, `public/icons/icon-512x512.png`, `public/icons/icon-512x512-maskable.png`, and `public/offline.html`.
- Add `src/app/manifest.ts` (Next.js App Router Metadata API) and `public/sw.js`.
- Add `src/components/pwa/PwaRegistrar.tsx` mounted in `src/app/[locale]/layout.tsx` + update `metadata` (`appleWebApp`, `icons`, `manifest`).
- Add `/sw.js` headers in `next.config.ts`:
  - `Content-Type: application/javascript; charset=utf-8`
  - `Cache-Control: no-cache, no-store, must-revalidate`
  - `Content-Security-Policy: default-src 'self'; script-src 'self'` (for the SW script).
- Note on `src/proxy.ts`: `matcher` already excludes `.*\\..*`, so `/manifest.webmanifest`, `/sw.js`, `/offline.html`, and `/icons/*` bypass `next-intl` automatically without modifying locale routing!

#### 3.4.4 Security & Authorization Requirements (Master Spec K7 — NON-NEGOTIABLE)

- **Zero private/business data in Cache Storage:** No inventory balances, products, transactions, RSC payloads, API JSON, auth cookies/tokens, signed URLs, or backup files may ever be stored in Cache Storage or IndexedDB.
- **Zero offline write queueing / background sync:** Offline write attempts fail cleanly rather than fabricating unauthoritative local stock state.
- Service Worker scope & script strictly served from same origin with `no-cache` headers so security updates propagate immediately.

#### 3.4.5 Dependencies on M0–M3 Features

- M0 `next.config.ts`, `src/proxy.ts`, `src/app/[locale]/layout.tsx`.
- M3 `signOutAction` / `AppHeader` logout hook (to optionally notify SW to purge any stray cache on sign-out).

#### 3.4.6 Edge Cases & Failure Recovery

- **Stale SW serving outdated `/_next/static` chunk after deploy:** Versioned cache key (`stockwise-static-v1`), `activate` deletes older caches, and `/sw.js` uses `no-cache, no-store, must-revalidate` so browser checks for updates on every navigation.
- **User goes offline while viewing a form:** Navigation shows `/offline.html`; Server Action submission hits existing `try/catch/finally` error handler with localized network error toast and preserves `idempotency_key` until connectivity returns.
- **Unsupported browser / non-HTTPS LAN dev:** `PwaRegistrar` checks `'serviceWorker' in navigator` and silently skips on failure without throwing console crashes.

#### 3.4.7 Automated Tests & Acceptance Criteria

- **Unit (`Vitest`):** Pure cache-policy helper (`isCacheableStaticRequest(url, method, headers)`) verifying that `/_next/static/*` and `/icons/*` return `true`, while `/id/dashboard`, `/api/*`, `POST`, `RSC: 1`, `Next-Action`, Supabase endpoints, and signed URLs all return `false`.
- **E2E (`Playwright` against production build):**
  - `GET /manifest.webmanifest` returns `200` with valid JSON (`display: "standalone"`, 192×192 and 512×512 icons).
  - `GET /sw.js` returns `200` with `Cache-Control: no-cache, no-store, must-revalidate`.
  - `GET /offline.html` returns `200` and renders clean fallback without overflow at `360px`.
  - Register SW, navigate authenticated routes, inspect `caches.keys()` and cached URLs -> assert **zero** authenticated HTML/RSC/API/signed URLs are present in Cache Storage.

#### 3.4.8 Implementation Risks

- **Caching RSC payloads inadvertently:** Next.js App Router sends `GET` requests with `RSC: 1` header to page URLs. The SW fetch handler MUST explicitly ignore any request containing `RSC`, `Next-Router-Prefetch`, or `Next-Action` headers, and only cache explicit static path prefixes (`/_next/static/`, `/icons/`, `/offline.html`).

---

### Module 5: Backup & Restore (`backup_restore`)

#### 3.5.1 Functional Requirements (Master Spec E9, H4, H5, H6, H7, H8, K8)

- **Feature-gated** by `backup_restore` flag — enforced **server-side** on every Page, Server Action, Route Handler, and DB RPC (hiding the Settings tab is not sufficient; Decision #3).
- **Mandatory Honest Disclaimer (Master Spec H4 & K8):** Prominently state in UI that Application Backup covers business data & media assets only — **NOT** Auth passwords/credentials, Supabase platform settings, or server infrastructure (full infrastructure backup remains Supabase/host responsibility).
- **ZIP Engine & Anti-ZIP-Bomb Policy (Decision #1 — Locked):**
  - Use **`fflate` v0.8.4 or newer verified safe release** (never use versions affected by known ZIP parsing vulnerabilities; verify transitive deps and run `npm audit`).
  - Enforce explicit, configurable resource limits during both archive inspection and streaming decompression:
    - Compressed archive size limit (default `25 MB`, aligned with `stockwise-temp` cap).
    - Cumulative decompressed size limit (default `100 MB`, tracked continuously per inflated chunk — abort immediately upon breach, never buffer unbounded output).
    - Maximum ZIP entry count (default `2,500` entries — prevents directory/metadata flooding).
    - Maximum single-entry uncompressed size (default `25 MB` for any JSONL file, `5 MB` for any single media asset).
    - Maximum compression ratio sanity check (e.g., flag/reject extreme expansion anomalies > `100:1` beyond small header files) and strict filename whitelist (`manifest.json`, `data/<table>.jsonl`, `assets/product-images/*`, `assets/business-assets/*` only; reject `..`, leading `/`, null bytes, Windows drive prefixes, symlinks, encrypted entries, and unexpected files).
- **Backup Archive Format:**
  - `manifest.json`: `format_version` (`"1.0"`), `backup_id` (UUID), `app_version`, `schema_version` (latest migration timestamp), `created_at`, `source_owner` (`{ user_id, full_name, email }`), `tables` (per-table record count, byte size, `sha256`), `assets` (per-file bucket, path, byte size, `sha256`), `total_entries`, and `total_uncompressed_bytes`.
  - `data/<table>.jsonl` for **17 archived tables**:
    - **16 Restorable Business Tables:** `business_settings`, `feature_flags`, `categories`, `units`, `products`, `product_barcodes`, `product_unit_conversions`, `suppliers`, `locations`, `stock_batches`, `inventory_transactions`, `inventory_transaction_items`, `inventory_transaction_item_allocations`, `stock_movements`, `stock_counts`, `stock_count_items`.
    - **1 Archive-Only Provenance Table (`audit_logs` — Decision #5 — Locked):** `data/audit_logs.jsonl` IS exported inside the backup archive for historical inspection/portability, but is **NEVER written over or used to replace local `public.audit_logs` during restore**. Local `public.audit_logs` remains strictly append-only at all times; on successful restore, the system appends a new `application_restore_completed` audit record containing restore provenance (`backup_id`, archive/manifest `sha256`, backup `created_at`, `schema_version`, restore timestamp, and Owner `user_id`).
  - `assets/product-images/...` and `assets/business-assets/...` for referenced media files.
  - **Strictly Excluded:** Auth passwords/tokens, Supabase secrets, `inventory_balances`, `batch_inventory_balances` (rebuilt deterministically from `stock_movements`), `backup_history`, `import_job_rows`, `restore_sessions`, `restore_staging_records`, `system_operations`.
- **Orphan Media Policy During Restore (Decision #4 — Option B Locked):**
  - **Never automatically delete** existing or orphaned objects in `product-images` or `business-assets` during restore.
  - Preserve all existing objects in both buckets; during restore, upload/sync only the media objects referenced by the archive.
  - After restore finalization, generate an **Orphan Media Report** listing storage objects in `product-images` and `business-assets` not currently referenced by `products.image_path` or `business_settings.logo_path` (recording object path, bucket, size, `created_at`, and `first_detected_orphan_at`).
  - Provide **Orphan Media Cleanup** strictly as a **separate, explicitly authorized Owner operation** gated by:
    1. A configurable **grace period** (default `7 days` after detection / restore completion, configurable by Owner with minimum safe floor, e.g., `>= 24 hours`),
    2. Explicit Owner confirmation displaying exact objects to remove, and
    3. Real-time **database reference re-verification** right before deleting each object (skip any object that became referenced again since report generation).
- **Maintenance Lock & Fencing Token Protocol (Master Spec E9):**
  - Persistent state in `private.system_operations` (`idle | active | recovery_required`) with monotonic `fencing_token`, `operation_id`, `lease_expires_at` (default 5 min), and `heartbeat_at`.
  - Transitioning `idle -> active` acquires exclusive `pg_advisory_xact_lock(hashtext('stockwise:maintenance_gate'))` to drain in-flight writers cleanly before flipping persistent state.
  - Orchestrator heartbeats lease every ~30s and passes `fencing_token` to every backup/restore RPC.
  - Expired lease or aborted restore moves system to `recovery_required` (blocks normal business writes until Owner inspects & runs explicit recovery action, incrementing `fencing_token` to invalidate zombie tabs).

#### 3.5.2 Seven-Stage Restore & Backup Architecture (Decision #7 — Hosting-Safe Separation)

Backup and Restore **MUST NEVER** assume that an entire large archive can be processed inside a single PostgreSQL RPC or a single serverless HTTP request. Both workflows are orchestrated as bounded, resumable stages where heavy archive streaming runs client-side/storage-direct and every server/RPC step stays strictly within serverless request & DB statement limits:

|                        Stage                         | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Execution Context                                                                                                      | Live Data Impact                                                                                               |
| :--------------------------------------------------: | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------- |
|               **1. Upload & Staging**                | Owner selects `.zip` archive -> server issues short-lived signed upload URL to `stockwise-temp` (`restores/{sessionId}/{uuid}.zip`) -> browser uploads directly to Supabase Storage (bypasses Next.js/Vercel/Netlify request body limits). Creates `restore_sessions` row (`status = 'uploaded'`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Browser -> Supabase Storage + tiny RPC                                                                                 | **None** (live DB & media untouched)                                                                           |
|  **2. Archive Validation & Integrity Verification**  | Verify ZIP magic bytes (`PK\x03\x04`), entry count limit, per-entry & cumulative decompressed size limits (streaming `fflate`, anti-ZIP-bomb), strict path whitelist (anti-traversal), `manifest.json` schema, `format_version` & `schema_version` compatibility, and per-file SHA-256 checksums for all JSONL & asset files. Server independently verifies archive size/magic bytes on `stockwise-temp` before allowing staging.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Browser streaming (`fflate` + `SubtleCrypto`) + lightweight Server Route verification                                  | **None**                                                                                                       |
|      **3. Data Staging & Validation (Chunked)**      | Browser reads each of the **16 restorable tables** from `data/<table>.jsonl` and posts bounded chunks (`<= 250–500 rows` or `<= 512 KB` JSON per request) to `rpc_stage_restore_records` (`private.restore_staging_records`). After all chunks arrive, `rpc_validate_restore_session` runs chunked/set-based validation in PostgreSQL (required columns, enum/check rules, FK integrity across staged tables, ledger movement balance sanity, `tracks_expiry`/`allows_decimal` consistency). Owner sees pre-check summary and enters typed confirmation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Bounded chunked Server Actions -> PostgreSQL staging tables                                                            | **None** (writes only to `private.restore_staging_records`)                                                    |
|            **4. Safety Backup Creation**             | Acquire persistent maintenance lock (`operation_type = 'restore'`, returns `operation_id` + `fencing_token`). Execute the paginated Backup workflow (paginated `rpc_export_table_page` + media asset fetch + streaming `fflate` ZIP + upload to `stockwise-temp` + SHA-256 verification + `backup_history` record with `action_type = 'safety_backup'`). Restore cannot proceed unless `safety_backup_id` is recorded and verified.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Browser + paginated read RPCs + `stockwise-temp`                                                                       | **Read-only lock active** (normal writers blocked with `55P03`; live data still unmodified)                    |
| **5. Maintenance / Fencing-Controlled Finalization** | Split explicitly into **5A (Atomic DB Commit)** and **5B (Idempotent Media Sync & Orphan Report)**:<br>• **5A:** Single PostgreSQL RPC `rpc_commit_restore_session(p_session_id, p_fencing_token, p_safety_backup_id)` reads **already-staged** rows inside Postgres (zero HTTP payload transfer), verifies Owner + `fencing_token` + `safety_backup_id`, replaces the **16 restorable tables** in FK-safe order (preserving `public.audit_logs` append-only!), remaps `source_owner_id -> auth.uid()`, rebuilds `inventory_balances` & `batch_inventory_balances` deterministically from `stock_movements`, advances `private.inventory_tx_number_seq`, appends `application_restore_completed` to `public.audit_logs`, records `backup_history` (`restore`), and executes `rpc_reconcile_inventory_balance()` inside the same transaction.<br>• **5B:** Upload/restore referenced media files from archive into `product-images` & `business-assets` in bounded per-file/small-batch requests (never deleting existing objects), generate the **Orphan Media Report** (Option B), then release maintenance lock (`idle`). | 5A: Single PostgreSQL transaction (internal staging read)<br>5B: Bounded per-file Storage sync + read-only orphan scan | **5A: Live DB atomically replaced**<br>**5B: Missing/updated archive media added; existing objects preserved** |
|  **6. Post-Restore Reconciliation & Verification**   | Mandatory in-transaction `rpc_reconcile_inventory_balance() -> is_consistent = true` gate during 5A (abort/rollback on any discrepancy), followed by post-commit verification check confirming: `system_operations.state = 'idle'`, restored counts match `manifest.json`, `application_restore_completed` audit entry exists, referenced media objects are readable, and Orphan Media Report is stored/displayed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | In-TX DB assertion + post-commit Server verification                                                                   | Read-only verification                                                                                         |
|         **7. Recovery or Rollback Behavior**         | Deterministic handling for every interruption point (detailed matrix below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | DB automatic rollback + Owner Recovery UI (`rpc_recover_maintenance_lock`)                                             | Preserves data integrity & safety backup at every point                                                        |

#### 3.5.3 Hosting, Database, Memory, Storage & Limit Specifications (Decision #7)

##### A. Target Platform Execution Limits

| Target Environment                                 | HTTP Request Timeout                                             | Request Body Limit                              | Runtime Memory                     | How StockWise M4 Fits Safely                                                                                                                                                                                             |
| :------------------------------------------------- | :--------------------------------------------------------------- | :---------------------------------------------- | :--------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Vercel Hobby**                                   | `10s` (default) / up to `60s` (`maxDuration` with Fluid Compute) | `4.5 MB` (Next.js Server Action default `1 MB`) | `1024 MB`                          | Direct-to-Storage signed uploads bypass body limit; every staging/export chunk stays `<= 512 KB` and `< 2s`; Stage 5A DB commit runs inside Postgres from local staging tables (`< 5s` target for max supported backup). |
| **Vercel Pro**                                     | Up to `300s`                                                     | `4.5 MB` (Server Action `1 MB`)                 | `1024–3008 MB`                     | Same bounded chunking guarantees wide safety margin.                                                                                                                                                                     |
| **Netlify (Free / Pro)**                           | `10s` sync functions (`26s` Pro)                                 | `6 MB` (Server Action `1 MB`)                   | `1024 MB`                          | **Critical design constraint:** Keeping every HTTP route/action `< 8s` and `<= 512 KB` ensures full compatibility even on strict 10-second serverless tiers.                                                             |
| **Self-Hosted (Node.js / Docker + Reverse Proxy)** | Proxy configurable (`30s–60s` typical Nginx default)             | Proxy configurable (`1 MB–10 MB` Nginx default) | Host RAM (often `512 MB–2 GB` VPS) | Bounded chunking prevents reverse-proxy `413 Payload Too Large` / `504 Gateway Timeout` and keeps Node.js RSS well below `150 MB` per active restore.                                                                    |

##### B. Database Transaction Limits & Expected Duration

- **Staging & Export RPCs (Stages 3 & 4):** Short, bounded transactions (`<= 500` rows per call, target `< 500 ms`, well under Supabase default PostgREST/authenticated statement timeout of `8s`).
- **Atomic Finalization RPC (`rpc_commit_restore_session`, Stage 5A):**
  - Reads exclusively from `private.restore_staging_records` (local Postgres heap, zero network round-trips per row) and applies set-based SQL (`DELETE` leaf->root, `INSERT ... SELECT` root->leaf, ordered `stock_movements` balance rebuild, and `rpc_reconcile_inventory_balance()`).
  - Sets explicit transaction-local `SET LOCAL statement_timeout = '25s'` (capped & tested against hosting timeout; target execution `< 5s` at max supported dataset so it safely clears even a `10s` serverless HTTP gateway!).
  - Holds maintenance write-block via `private.system_operations.state = 'active'` (already enforced before Stage 5A starts, so no concurrent user write transactions contend on table locks).

##### C. Memory & Storage Requirements

- **Browser Memory:** `fflate` streaming decompression/compression processes one ZIP entry at a time; peak browser RAM stays bounded (`~1.5x–2x` compressed archive + current entry buffer, well within mobile/desktop browser limits for `<= 25 MB` compressed / `<= 100 MB` uncompressed).
- **Serverless / Node Memory:** Route Handlers never load entire 25 MB ZIP files into RAM; they issue signed Storage URLs and relay `<= 512 KB` JSON chunks (`< 50 MB` peak server memory).
- **Supabase Storage (`stockwise-temp`):** Requires at least **2× maximum archive size (`>= 50 MB`)** of temporary headroom during Restore because both the uploaded restore archive (`<= 25 MB`) and the automatically generated Safety Backup (`<= 25 MB`) coexist until expiry/cleanup. Expired objects are cleaned up after `24h` (Safety Backup retention policy configurable, e.g., kept downloadable until explicitly removed or expired).
- **PostgreSQL Staging Storage:** `private.restore_staging_records` transiently stores JSONB rows for the active restore session (`~1.5x–2x` JSONL size) and is purged automatically upon completion, cancellation, or 24h expiry via `rpc_cleanup_expired_restore_sessions()`.

##### D. Maximum Supported Backup Size & Configurable Limits

All limits are defined in a central typed configuration module (`src/lib/constants/backup-limits.ts`, overridable via validated environment/config bounds where safe):

| Limit Parameter                  | Default V1 Cap                  | Enforced At                                                       |
| :------------------------------- | :------------------------------ | :---------------------------------------------------------------- |
| `MAX_BACKUP_COMPRESSED_BYTES`    | `25 MB`                         | Client, Storage bucket policy (`stockwise-temp`), Server Route    |
| `MAX_BACKUP_UNCOMPRESSED_BYTES`  | `100 MB`                        | Client (`fflate` streaming counter) & Server verification         |
| `MAX_ZIP_ENTRIES`                | `2,500`                         | Client (`fflate` entry gate) & Manifest validator                 |
| `MAX_SINGLE_JSONL_BYTES`         | `25 MB`                         | Streaming ZIP extractor                                           |
| `MAX_SINGLE_MEDIA_BYTES`         | `5 MB`                          | Streaming ZIP extractor & Storage bucket policy                   |
| `MAX_COMPRESSION_RATIO`          | `100:1` _(for entries > 64 KB)_ | Streaming ZIP anti-ZIP-bomb guard                                 |
| `MAX_TOTAL_RESTORE_ROWS`         | `50,000` rows across 16 tables  | `rpc_stage_restore_records` & `rpc_validate_restore_session`      |
| `STAGING_CHUNK_MAX_ROWS`         | `250` rows/call                 | Orchestrator & `rpc_stage_restore_records`                        |
| `STAGING_CHUNK_MAX_BYTES`        | `512 KB`/call                   | Server Action / Route Handler                                     |
| `MAINTENANCE_LEASE_SECONDS`      | `300s` (heartbeat every `30s`)  | `rpc_acquire_maintenance_lock` / `rpc_heartbeat_maintenance_lock` |
| `ORPHAN_MEDIA_GRACE_PERIOD_DAYS` | `7 days` (min `1 day`)          | Orphan Media Cleanup action & UI                                  |

##### E. Retry & Recovery Behavior Matrix (Stage 7)

| Failure / Interruption Point                                                 | System State                                     | Live DB State                                                       | Safe Recovery / Retry Action                                                                                                                                                                                                                                         |
| :--------------------------------------------------------------------------- | :----------------------------------------------- | :------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Stage 1–2 (Upload or Archive Validation fails)**                           | `idle`                                           | Untouched                                                           | Fix archive or retry upload; temp file expires/cleaned.                                                                                                                                                                                                              |
| **Stage 3 (Network drop / tab closed mid-staging)**                          | `idle`                                           | Untouched                                                           | Resume staging remaining chunks for same `session_id` (idempotent by `(session_id, table_name, line_number)`) or cancel session & purge staging rows.                                                                                                                |
| **Stage 4 (Safety Backup fails or tab crashes)**                             | `active` -> lease expires -> `recovery_required` | Untouched                                                           | Owner runs **Maintenance Recovery** (`rpc_recover_maintenance_lock`), incrementing `fencing_token` and returning system to `idle`. No live data was altered.                                                                                                         |
| **Stage 5A (DB commit error, reconciliation failure, or DB timeout)**        | `recovery_required`                              | **100% rolled back by PostgreSQL** (identical to pre-restore state) | PostgreSQL guarantees full rollback; Safety Backup remains intact in `stockwise-temp` & `backup_history`. Owner inspects error detail and runs Maintenance Recovery to return to `idle`.                                                                             |
| **Stage 5B (Partial media upload failure or tab closed after 5A succeeded)** | `active` / `recovery_required`                   | **New restored DB is already committed & reconciled**               | Re-run **idempotent Media Sync** for missing archive assets only (never re-runs 5A DB replace; never deletes existing objects); once media sync finishes (or Owner acknowledges partial media state), release/recover lock to `idle` and review Orphan Media Report. |
| **Zombie browser tab resumes after Owner Recovery**                          | `idle` (new higher `fencing_token`)              | Protected                                                           | Every stale RPC call carries the old `fencing_token` and is immediately rejected by PostgreSQL.                                                                                                                                                                      |

##### F. Exact Atomicity Guarantees & Boundaries

- **Strictly Atomic (All-or-Nothing inside ONE PostgreSQL Transaction — Stage 5A):**
  - Replacement of all **16 restorable business tables**,
  - Owner ID remapping (`source_owner_id -> auth.uid()`),
  - Deterministic rebuild of `inventory_balances` and `batch_inventory_balances` from `stock_movements`,
  - Advancement of `private.inventory_tx_number_seq`,
  - Mandatory `rpc_reconcile_inventory_balance() -> is_consistent = true` assertion,
  - Append-only insertion of `application_restore_completed` into `public.audit_logs` (without touching prior local audit rows),
  - Recording of `backup_history` (`action_type = 'restore'`).
  - _If ANY step fails, PostgreSQL rolls back the entire Stage 5A transaction cleanly._
- **Explicitly Outside the DB Transaction Boundary (Eventually Consistent, Idempotent, Non-Destructive — Stage 5B):**
  - Supabase Storage (`product-images`, `business-assets`) is an external object store and cannot participate in PostgreSQL 2PC.
  - Because **Option B** preserves all existing media objects and never auto-deletes orphans during restore, Stage 5B is strictly additive/idempotent: interrupting or retrying Stage 5B can never corrupt database integrity or permanently delete media. Orphan cleanup only happens later in a separate, grace-period-protected, DB-verified Owner action.

##### G. Pre-Implementation Proof Requirement (Before Coding Phase 5)

Before implementing Phase 5 in production code, execute and document a **lightweight verification prototype/benchmark** proving the architecture holds on Vercel/Netlify and self-hosted targets:

1. **Synthetic Max-Scale Benchmark:** Populate a local test dataset approaching V1 bounds (e.g., `2,000` products, `25,000` `stock_movements`, `10,000` `inventory_transactions`, `100` sample media files) and measure:
   - Total Stage 3 chunk count, max chunk payload (`<= 512 KB`), and per-chunk latency (`< 2s`),
   - Total Stage 5A `rpc_commit_restore_session` execution time inside Postgres (must clear `< 8s` for 10s serverless tier compatibility, with `statement_timeout` headroom verified),
   - Peak browser memory during `fflate` ZIP build & streaming extract,
   - Peak Node.js memory on Route Handlers (`< 150 MB`).
2. **Failure & Recovery Simulation:** Prove (a) forced reconciliation failure rolls back 100% of live data, (b) stale `fencing_token` from a simulated zombie tab is rejected after `rpc_recover_maintenance_lock`, and (c) interrupted Stage 5B media sync resumes idempotently without deleting existing files.
3. **Artifact:** Record benchmark numbers and pass/fail proof in `docs/plans/M4-backup-restore-feasibility-proof.md` (or Phase 5 checkpoint note) before merging Phase 5.

#### 3.5.4 Database Changes (Forward-Only Migrations `20261214000200_maintenance_and_backup_rpcs.sql` & `20261214000300_atomic_restore_commit_rpc.sql`)

1. **Maintenance, Export & Backup RPCs (`000200`):**
   - `public.rpc_get_system_operation_status()` — Owner-only read of `private.system_operations` (state, operation_type, lease_expires_at, fencing_token, recovery_metadata).
   - `public.rpc_acquire_maintenance_lock(p_operation_type TEXT, p_lease_seconds INTEGER DEFAULT 300)` — acquires `pg_advisory_xact_lock(hashtext('stockwise:maintenance_gate'))`, increments `fencing_token`, sets `state = 'active'`, writes `audit_logs`.
   - `public.rpc_heartbeat_maintenance_lock(p_operation_id UUID, p_fencing_token BIGINT, p_lease_seconds INTEGER DEFAULT 300)` — extends lease only if `operation_id` & `fencing_token` match and `state = 'active'`.
   - `public.rpc_release_maintenance_lock(p_operation_id UUID, p_fencing_token BIGINT)` — sets `state = 'idle'` (clearing `operation_id`/`operation_type`).
   - `public.rpc_mark_maintenance_recovery_required(p_operation_id UUID, p_fencing_token BIGINT, p_reason TEXT)` & `public.rpc_recover_maintenance_lock(p_reason TEXT)` — Owner-controlled recovery from stale/expired leases or failed ops; increments `fencing_token` (invalidating any zombie orchestrator), resets `state = 'idle'`, records `audit_logs`.
   - `public.rpc_record_backup_history(...)` / `public.rpc_complete_backup_history(...)` — records backup & safety-backup lifecycle in `public.backup_history` + `audit_logs`.
   - `public.rpc_export_table_page(p_table_name TEXT, p_limit INTEGER, p_offset INTEGER, p_fencing_token BIGINT)` — Owner-only paginated export of the 17 whitelisted archive tables (deterministic `ORDER BY` primary key) while maintenance lock is held.
2. **Restore Staging, Controlled Trigger Fencing, Atomic Commit & Orphan Media Tracking (`000300`):**
   - **Controlled Restore Fencing in Existing Trigger Functions (CRITICAL):**
     - M1/M2 triggers (`private.prevent_mutation()`, `private.assert_not_in_maintenance()`, `private.protect_finalized_stock_count()`, `private.validate_stock_count_item()`, `private.protect_product_history()`, `private.validate_stock_batch()`, `private.protect_default_business_unit()`) rightfully block normal mutations & maintenance-time writes.
     - **Important Security Bonus from Decision #5:** Because `public.audit_logs` is **never** deleted or overwritten during restore, `trg_audit_logs_append_only` (`BEFORE UPDATE OR DELETE ON public.audit_logs`) does **NOT** receive any restore bypass and remains 100% immutable unconditionally!
     - Add an internal helper `private.is_authorized_restore_commit()` returning `TRUE` **ONLY** when:
       1. `current_setting('stockwise.restore_fencing_token', true)` is a valid `BIGINT` matching `private.system_operations.fencing_token`, AND
       2. `private.system_operations.state = 'active' AND operation_type = 'restore'`, AND
       3. `current_setting('stockwise.restore_session_id', true)` matches an active `private.restore_sessions` row in `status = 'committing'`.
     - Only `public.rpc_commit_restore_session` (`SECURITY DEFINER`) can set these transaction-local GUCs via `SET LOCAL`, strictly after verifying `private.require_owner()` and `p_fencing_token`. Normal callers, direct SQL, and non-restore RPCs can **never** trigger this bypass; all immutability & maintenance triggers remain 100% enforced outside an authorized atomic restore commit!
   - **Storage Media Restoration Policy (Option B):** Media sync (Stage 5B) uploads/updates referenced archive objects in `product-images` & `business-assets` only after Stage 5A succeeds (either immediately after releasing DB write lock or under a dedicated Owner restore-media condition) and **never** deletes existing objects during restore.
   - **Orphan Media Tracking & Explicit Grace-Period Cleanup:**
     - Add `public.orphan_media_records` (or `private.orphan_media_records` exposed via Owner-only RPCs `rpc_record_orphan_media_report`, `rpc_list_orphan_media_candidates`, `rpc_verify_orphan_media_for_deletion`) storing `bucket_id`, `object_path`, `size_bytes`, `detected_at`, `grace_until`, `source_restore_session_id`, and `status ('pending_grace' | 'eligible' | 'deleted' | 're_referenced')`.
     - `rpc_verify_orphan_media_for_deletion(p_orphan_ids UUID[])` enforces Owner auth, checks `now() >= grace_until`, **re-queries live `products.image_path` and `business_settings.logo_path` inside PostgreSQL** to exclude any re-referenced object, and returns only confirmed safe paths for deletion + logs cleanup in `public.audit_logs`.
   - `public.rpc_create_restore_session(...)`, `public.rpc_stage_restore_records(p_session_id, p_records JSONB)`, `public.rpc_validate_restore_session(p_session_id)`, `public.rpc_cancel_restore_session(p_session_id)`.
   - `public.rpc_commit_restore_session(p_session_id UUID, p_fencing_token BIGINT, p_safety_backup_id UUID)` — atomic full restore of the **16 restorable business tables** (preserving `public.audit_logs`), Owner ID remapping, deterministic rebuild of `inventory_balances` & `batch_inventory_balances` from `stock_movements` (replaying M2 weighted-average rules), `private.inventory_tx_number_seq` advance, mandatory `rpc_reconcile_inventory_balance()` assertion, and append-only `application_restore_completed` audit log containing full restore provenance.
   - `public.rpc_cleanup_expired_restore_sessions()`.

#### 3.5.5 UI & Workflow Changes

- Add **Backup & Restore** tab/section in `SettingsWorkspace.tsx` (visible when `enabledFeatures.backup_restore === true`, plus always showing Recovery controls if `system_operations.state === 'recovery_required'`; server-side verified on load and on every action — Decision #3).
  - Honest disclaimer banner (Application Backup vs. Supabase Platform Backup).
  - **Create Backup** card: progress stepper (Acquire Lock -> Export Data & Media -> Build & Verify ZIP -> Upload & Download), automatic browser download, and Backup History table with checksum, size, record counts, and status.
  - **Restore Backup** card: 7-stage progress UI (Upload -> Archive & Integrity Validation -> Chunked Data Staging & Pre-Check Summary -> Typed Confirmation Dialog -> Safety Backup -> Atomic DB Finalization & Reconciliation -> Media Sync & Orphan Report).
  - **Orphan Media Management** panel (Option B): displays post-restore Orphan Media Report with grace-period countdown, allows Owner to inspect unreferenced files, and unlocks explicit "Hapus Media Orphan Terpilih" cleanup only after grace period elapses (with live DB re-verification before deletion).
  - **Maintenance Recovery Panel:** Shown when `state = 'recovery_required'` or expired active lease; displays operation metadata and Owner-only "Pulihkan Mode Pemeliharaan" button.
- Global Maintenance Banner in `AppShell.tsx` whenever `maintenanceState !== 'idle'`.
- Route Handlers: `/api/backups/upload-url`, `/api/backups/download-url`, `/api/backups/verify-archive`, and `/api/backups/orphan-media/cleanup` (all Owner + `backup_restore` server-side verified).

#### 3.5.6 Security & Authorization Requirements

- Owner-only authentication + `backup_restore` flag check enforced server-side on every endpoint, Server Action, and RPC.
- Never include Auth credentials, session tokens, or `SUPABASE_SECRET_KEY` in backup archives or `backup_history`.
- Strict `fflate >= 0.8.4` ZIP hardening: reject path traversal (`../`, leading `/`), ZIP bombs (streaming cumulative expanded bytes > `100 MB`, entry count > `2,500`, ratio anomaly), unexpected files outside `manifest.json`/`data/`/`assets/`, invalid SHA-256 checksums, and future/unsupported `schema_version`.
- Local `public.audit_logs` remains strictly append-only (`trg_audit_logs_append_only` never bypassed); historical archive audit logs cannot overwrite local audit provenance.
- Strict `fencing_token` verification prevents split-brain or zombie browser tabs from mutating data after recovery.
- Orphan media cleanup requires explicit Owner authorization, grace period expiration, and real-time DB reference verification.
- `backup_restore` cannot be disabled while an active restore session exists (enforced by M2 `rpc_set_feature_enabled`).

#### 3.5.7 Dependencies on M0–M3 Features

- M1 `backup_history`, `audit_logs`, `private.restore_sessions`, `private.restore_staging_records`, `private.system_operations`, maintenance triggers, `stockwise-temp` bucket (25 MB cap).
- M2 `rpc_reconcile_inventory_balance`, `rpc_set_feature_enabled`, and M2 weighted-average valuation rules (`000900`).
- M3 `SettingsWorkspace`, `AppShell`, `ConfirmDialog`, `error-mapper.ts`, and `images-server.ts`.

#### 3.5.8 Edge Cases & Failure Recovery

- Covered by the **7-Stage Retry & Recovery Behavior Matrix (Section 3.5.3.E)** above, plus:
  - **Restoring backup from another Owner account (e.g., new Supabase instance):** `source_owner_id` is remapped to current `auth.uid()` across all `created_by`/`posted_by`/`updated_by`/`actor_id` columns of the 16 restorable tables while preserving the current Owner's `profiles` and local `audit_logs`.
  - **Post-restore transaction numbering collision:** `private.inventory_tx_number_seq` is advanced past the maximum numeric suffix present in restored `inventory_transactions.transaction_number`.
  - **Restoring backup where `business_settings.default_unit_id` references a unit:** Restoring `units` before `business_settings` in FK-safe order ensures `chk_business_settings_onboarding_consistency` and `trg_business_settings_validate_default_unit` pass cleanly.
  - **Orphan object re-referenced during grace period:** `rpc_verify_orphan_media_for_deletion` re-checks live DB references before deletion and automatically skips/marks any re-referenced object as `re_referenced`.

#### 3.5.9 Automated Tests & Acceptance Criteria

- **Unit (`Vitest`):** Manifest schema & version-compatibility validator, SHA-256 verification, `fflate` ZIP path-traversal / entry-count (`> 2,500`) / decompressed-size (`> 100 MB`) / compression-ratio anti-ZIP-bomb rejection, weighted-average balance rebuild parity helper, and orphan grace-period eligibility logic.
- **pgTAP (`supabase/tests/11_maintenance_and_backup_restore.test.sql`):**
  - Acquire/heartbeat/release maintenance lock + verify normal business writes fail with `55P03` while locked.
  - Fencing token mismatch rejected; Owner recovery increments `fencing_token` and invalidates old token.
  - Full restore commit on populated DB: replaces 16 restorable tables, **preserves existing local `audit_logs` untouched** and appends `application_restore_completed` with provenance metadata, remaps `source_owner_id -> auth.uid()`, rebuilds `inventory_balances` & `batch_inventory_balances` from `stock_movements`, passes `rpc_reconcile_inventory_balance() = true`, advances `inventory_tx_number_seq`, and leaves all immutability triggers (`trg_audit_logs_append_only`, `trg_stock_counts_protect_final`, `trg_stock_movements_append_only`) enforced.
  - Corrupted/unbalanced staged restore triggers full PostgreSQL rollback with live data 100% intact.
  - Orphan media verification RPC enforces grace period and blocks deletion of any re-referenced object.
  - `backup_restore` disable blocked while active restore session exists.
- **Pre-Implementation Feasibility Proof:** Max-scale synthetic dataset benchmark proving latency, payload size, and memory fit within Vercel/Netlify serverless limits and self-hosted targets (Section 3.5.3.G).
- **E2E (`Playwright`):**
  - Enable `backup_restore` -> create backup ZIP -> verify `backup_history` entry -> mutate live inventory & upload an extra image -> restore from backup ZIP -> verify pre-mutation DB data restored accurately, local `audit_logs` preserved + `application_restore_completed` appended, extra image preserved and listed in Orphan Media Report (blocked from cleanup during grace period), and `rpc_reconcile_inventory_balance = true`.

#### 3.5.10 Implementation Risks

- **Weighted-average balance rebuild precision during restore:** `inventory_balances.average_unit_cost` & `total_value` must be rebuilt from `stock_movements` in exact chronological order (`created_at ASC, id ASC`) using `quantity_delta` and `value_delta` so `rpc_reconcile_inventory_balance()` passes with `0` discrepancies (including reversals and zero-balance resets).
- **High complexity of atomic restore across 16 tables & self-referential FKs:** Must define and test an exact FK-safe deletion order (leaf -> root) and insertion order (root -> leaf), handling self-referential FKs (`categories.parent_id`, `inventory_transactions.reversal_of_transaction_id`).
- **Hosting 10-second serverless ceiling on Stage 5A:** Mitigated by keeping Stage 5A strictly set-based inside PostgreSQL reading from pre-staged local rows (zero HTTP data ingestion during commit) and proving execution time `< 8s` via the pre-implementation synthetic benchmark.
- **Browser memory pressure on 25 MB ZIP / 100 MB expanded:** Mitigated by streaming `fflate` entry-by-entry and enforcing hard limits before full inflation.

---

## 4. Recommended Implementation Order & Rationale

```mermaid
flowchart LR
  P0["Phase 0: Feature Management UI & Gated Nav"] --> P1["Phase 1: PWA (Always-On)"]
  P0 --> P2["Phase 2: Expiry Alerts"]
  P0 --> P3["Phase 3: Barcode Scanner"]
  P2 --> P4["Phase 4: CSV/XLSX Import & Export"]
  P3 --> P4
  P4 --> P5["Phase 5: Backup & Restore + Maintenance Lock"]
```

| Order | Phase                                                                                 | Rationale                                                                                                                                                                                                                                                                                                                                                                                                             |
| :---: | :------------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **0** | **Feature Management UI, Feature-Gated Nav, Error Mapper & 4 Scoped M3 Polish Items** | Unlocks runtime toggling of all 4 V1 flags via `rpc_set_feature_enabled`, establishes shared `AppShell` navigation gating + maintenance banner, and lands the 4 approved M3 polish fixes cleanly before M4 modules build on them.                                                                                                                                                                                     |
| **1** | **PWA (Always-On)**                                                                   | Zero DB changes, lowest risk, immediately establishes static-only Service Worker & `/sw.js` cache headers early so every subsequent M4 E2E test automatically validates zero private-data caching.                                                                                                                                                                                                                    |
| **2** | **Expiry Alerts (`expiry_tracking`)**                                                 | Zero DB changes (reuses M1–M3 batch/FEFO/metrics engine), quick high-value win, and finalizes `/expiry` data shape before Import/Export adds Expiry CSV/XLSX export.                                                                                                                                                                                                                                                  |
| **3** | **Barcode Scanner (`barcode_scanner`)**                                               | One approved forward-only migration (symbology identity, §3.1.2) + UI/UX with lazy-loaded exact-pinned `@zxing/browser` + `@zxing/library` (`BarcodeScannerDialog`) with keyboard-wedge HID fallback; cleanly integrates across Products, Transactions, and Stock Opname without touching backend schema.                                                                                                             |
| **4** | **CSV/XLSX Import & Export (`import_export`)**                                        | Introduces first M4 DB migration (`import_jobs` / `private.import_job_rows` RPCs for `products` & `opening_stock` only) and establishes the hosting-safe `stockwise-temp` signed-upload + chunked-staging pattern reused by Backup/Restore.                                                                                                                                                                           |
| **5** | **Backup & Restore (`backup_restore`)**                                               | Highest architectural complexity (7-stage separation, maintenance lock, fencing tokens, streaming `fflate` ZIP, 16-table atomic restore preserving local `audit_logs` + ledger balance rebuild + reconciliation + Option B orphan media tracking). Executing last ensures it covers the finalized M4 schema/config, reuses Phase 4 chunking patterns, and includes a pre-implementation hosting/DB feasibility proof. |

---

## 5. Cross-Module Dependencies

| Source Module                    | Interacts With                                                                                                      | Dependency / Integration Detail                                                                                                                                                                                                                                                                                                                                |
| :------------------------------- | :------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Feature Management (Phase 0)** | All 4 optional modules                                                                                              | Controls visibility & server-side enforcement via `rpc_set_feature_enabled` + disable dependency guards.                                                                                                                                                                                                                                                       |
| **Barcode Scanner**              | Products, Transactions, Stock Opname                                                                                | Reads `product_barcodes`; integrates into `ProductListClient`, `ProductForm`, `ProductDetailClient`, `TransactionWorkbench`, and `StockCountWorkspace`.                                                                                                                                                                                                        |
| **Expiry Alerts**                | Stock Out, Reports, Dashboard, Import/Export                                                                        | Shares `loadCanonicalInventoryMetrics()`; disposal invokes `rpc_create_and_post_inventory_transaction` (`reason_code=expired`); Export buttons activate when `import_export` is also enabled.                                                                                                                                                                  |
| **CSV/XLSX Import & Export**     | Products, Categories, Units, Opening Stock, Expiry, Reports, History                                                | Opening Stock import posts through authoritative inventory engine + honors `expiry_tracking` flag; Exports hook into Products, Reports, Stock History, and Expiry Alerts.                                                                                                                                                                                      |
| **PWA**                          | All routes & Auth Logout                                                                                            | Must strictly exclude all authenticated routes, `/api/*`, `/auth/*`, signed URLs, and backup downloads from Cache Storage; clears runtime cache on sign-out.                                                                                                                                                                                                   |
| **Backup & Restore**             | 16 restorable business tables, append-only `audit_logs`, Media Storage (Option B), Maintenance Lock, Reconciliation | Maintenance lock blocks all M3/M4 writers (`55P03`) including `rpc_set_feature_enabled`, imports, transactions, and media uploads; Stage 5A restore commit replaces 16 business tables while preserving local `audit_logs` append-only and invokes `rpc_reconcile_inventory_balance()`; Stage 5B preserves existing media and produces an Orphan Media Report. |

---

## 6. Proposed Git Branch Strategy

- **Base Branch:** `main` (`837696b`).
- **Feature Branch:** Create `feature/m4-optional-modules` from `main` (consistent with M1–M3 convention: `feature/m2-inventory-engine`, `feature/m3-core-ui-workflows`).
- **Commit Cadence on `feature/m4-optional-modules`:**
  - Keep work cleanly checkpointed in atomic, verified phase commits (Phase 0+1, Phase 2+3, Phase 4, Phase 5) — or squash/fast-forward cleanly after full M4 audit before merging into `main` via `git merge --ff-only`.
- **Guardrails:**
  - Never force-push or rewrite history on `main`.
  - Never run `supabase db push` to remote staging during M4 (remains Milestone 5 per project rules).
  - Run a full **READ-ONLY audit + isolated M3→M4 upgrade verification** before merging `feature/m4-optional-modules` into `main`.

---

## 7. Database Migration Strategy

1. **Strict Forward-Only Rule:** Existing M1–M3 migrations (`20261213000100` through `20261213001100`) remain **100% untouched**.
2. **Planned New Forward-Only Migrations:**
   - `20261214000080_product_barcodes_symbology_identity.sql` — **Phase 3 (APPROVED scope deviation, implemented):** adds `symbology` + trigger-computed `canonical_key`, replaces `UNIQUE (barcode)` with `UNIQUE (canonical_key)`, preserves all legacy rows as `UNKNOWN`, and adds the legacy-alias guard and overlap diagnostics. Verified by pgTAP suite `12`, by `scripts/verify-barcode-identity-migration.mjs` against representative legacy data (including a planted collision), and by the DB-backed integration tests.
   - `20261214000100_import_export_rpcs.sql` — Import job lifecycle RPCs (`rpc_create_import_job` scoped to `'products'` & `'opening_stock'` for M4, `rpc_stage_import_rows`, `rpc_commit_import_chunk`, `rpc_get_import_job_errors`, `rpc_cancel_import_job`, `rpc_cleanup_expired_import_jobs`).
   - `20261214000200_maintenance_and_backup_rpcs.sql` — Maintenance lock & Owner recovery RPCs (`rpc_get_system_operation_status`, `rpc_acquire_maintenance_lock`, `rpc_heartbeat_maintenance_lock`, `rpc_release_maintenance_lock`, `rpc_mark_maintenance_recovery_required`, `rpc_recover_maintenance_lock`), backup history RPCs, and paginated export RPC across the 17 archived tables.
   - `20261214000300_atomic_restore_commit_rpc.sql` — Controlled transaction-local fencing helper `private.is_authorized_restore_commit()` (never bypassing `trg_audit_logs_append_only`), restore staging/validation/commit RPCs for the 16 restorable business tables, deterministic balance rebuild from `stock_movements`, sequence advance, reconciliation gate, append-only `application_restore_completed` provenance log, and Option B orphan media tracking + grace-period/DB-verified cleanup RPCs.
3. **Phase 4 / Phase 5 implications of the barcode identity model.**
   - **Import (Phase 4):** every barcode must carry an explicit symbology (a column in the CSV/XLSX template or a documented per-file default). Rows without one must be imported as `UNKNOWN` — never guessed from length or check digit. The accepted values are the seven stored symbologies including the family-level `EAN_UPC` (a 13-digit GTIN whose exact member is unknown), which an importer may assign only when the source data says exactly that. Staging validation must compute the identity with the same rules as `private.compute_barcode_canonical_key` (including 12/13-digit alias conflicts with `UNKNOWN` rows) and detect duplicates within the file and against existing `canonical_key` values; an existing barcode is rejected/skipped, never overwritten. Export must emit both `barcode` and `symbology` so an export → import round trip is lossless. Barcode cells remain text (leading-zero safe).
   - **Backup/Restore (Phase 5):** `product_barcodes` is one of the 16 restorable tables; archives must include `symbology` (all seven values, including `EAN_UPC`) (and may include `canonical_key`, which restore must treat as derived and recompute through the trigger). Restoring an archive from before this migration (no `symbology`) must load rows as `UNKNOWN`. Backup format versioning must record the schema version so an older archive is upgraded explicitly instead of failing or being silently re-typed.
4. **Security & Type Discipline:**
   - Every new RPC: `SECURITY DEFINER`, `SET search_path = ''`, `private.require_owner()`, explicit `REVOKE ALL FROM PUBLIC, anon, authenticated` + `GRANT EXECUTE TO authenticated, service_role`.
   - Regenerate `src/types/database.ts` via `npm run db:types` after every migration change, followed by `npm run build`.
5. **Dual Verification Gate (Learned from M3 Audit):**
   - **Fresh Install:** `npx supabase db reset --yes` + full `npx supabase test db` (`01`..`11`).
   - **Genuine Isolated M3→M4 Upgrade:** Disposable isolated Postgres database initialized with M1–M3 (`000100`..`001100`) + populated products, posted/cancelled stock opnames, and completed onboarding -> apply M4 migrations (`20261214000100`..`000300`) -> verify zero trigger conflicts, zero data mutation, and `rpc_reconcile_inventory_balance = true`.

---

## 8. Final Locked Product & Technical Decisions

All product and technical decisions below are **APPROVED & LOCKED** for Milestone 4:

|   #   | Area                                                 | Locked Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| :---: | :--------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1** | **Third-Party Libraries**                            | • **Barcode:** `@zxing/browser` + `@zxing/library` (lazy-loaded; **no** `html5-qrcode`); preserve keyboard-wedge HID fallback; pin verified versions, audit transitive deps, document maintenance-mode & browser/device compatibility risks.<br>• **CSV:** `papaparse` **v5.7.1 or newer verified safe release**.<br>• **XLSX:** `read-excel-file` (read) + `write-excel-file` (write) — **no** `exceljs` and **no** `xlsx` 0.18.x; verify versions, transitive deps, bundle size, and **Next.js 16.5.1** compatibility.<br>• **ZIP:** `fflate` **v0.8.4 or newer verified safe release** (zero known ZIP parsing CVEs) with explicit entry-count, compressed/decompressed size, compression-ratio, and anti-ZIP-bomb validation.<br>• **Mandatory Audit:** Run `npm audit` after installing dependencies. |
| **2** | **Categories Import**                                | **Deferred to V2.** M4 UI, templates, and Server Actions expose **Products** and **Opening Stock** only (do not expose Categories Import in M4 even though the DB schema allows it).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **3** | **Navigation & Server-Side Auth**                    | Feature-gated navigation approved:<br>• **Operations:** Expiry Alerts (`/expiry`, visible only when `expiry_tracking` is enabled) and Import/Export (`/import-export`, visible only when `import_export` is enabled).<br>• **Settings:** Feature Management and Backup & Restore tabs.<br>• **Mandatory Server-Side Enforcement:** Hiding navigation is never sufficient; every Page, Route Handler, Server Action, and RPC independently enforces Owner + feature-flag authorization server-side.                                                                                                                                                                                                                                                                                                         |
| **4** | **Orphan Media During Restore**                      | **Option B locked:** Never auto-delete old/orphaned media during restore; preserve existing `product-images` and `business-assets` objects; generate an **Orphan Media Report**; implement cleanup only as a separate, explicitly authorized Owner operation with a grace period and live DB reference verification immediately prior to deletion.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **5** | **`audit_logs` During Restore**                      | Preserve local `public.audit_logs` strictly as **append-only** (`trg_audit_logs_append_only` never bypassed or replaced by backup audit logs). Record a new `application_restore_completed` audit event with full restore provenance (backup identity, checksum/manifest reference, timestamp, Owner). Archived `data/audit_logs.jsonl` remains available only as historical backup content.                                                                                                                                                                                                                                                                                                                                                                                                               |
| **6** | **M3 Polish in Phase 0**                             | Scoped to **exactly 4 items**: (1) image replacement ordering (DB update before old media delete), (2) direct `/reports?report=expiry` server-side guard when disabled, (3) `expiry_tracking` error mapping fix, (4) standardize `(app)/*` pages on `requirePageAppContext(locale)`. Exclude unrelated M3 tech debt unless a new security blocker surfaces.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **7** | **Backup/Restore 7-Stage Hosting-Safe Architecture** | Explicitly separate all 7 stages (Upload & Staging, Archive Validation & Integrity, Chunked Data Staging & Validation, Safety Backup, Maintenance/Fencing Finalization [5A Atomic DB / 5B Media Sync & Orphan Report], Post-Restore Reconciliation & Verification, Recovery/Rollback). Document hosting limits, DB transaction limits, memory/storage requirements, configurable caps, retry/recovery matrix, and exact atomicity boundaries — and **prove feasibility on Vercel/Netlify & self-hosted limits before Phase 5 implementation**.                                                                                                                                                                                                                                                             |

---

## 9. Definition of Done (DoD) for Milestone 4

Milestone 4 is complete **only when ALL criteria below pass**:

- [ ] All 5 M4 modules (**Barcode Scanner**, **Expiry Alerts**, **CSV/XLSX Import & Export**, **PWA**, **Backup & Restore**) plus **Feature Management UI** and the **4 locked M3 Polish items** (Phase 0) are fully functional with zero placeholder screens.
- [ ] All 4 locked V1 feature flags toggle cleanly via `rpc_set_feature_enabled`, enforce disable dependencies and feature access **server-side** across every Page/Route/Action/RPC, and write `audit_logs`; Core Inventory & PWA remain always-on; V2+ modules remain Coming Soon only; Categories Import remains deferred to V2.
- [ ] Approved third-party dependencies (`@zxing/browser`, `@zxing/library`, `papaparse >= 5.7.1`, `read-excel-file`, `write-excel-file`, `fflate >= 0.8.4`) are version-locked, confirmed compatible with **Next.js 16.5.1**, lazy-loaded (not in initial bundles), and verified with `npm audit`.
- [ ] Zero direct writes to restricted inventory/ledger/feature/audit tables; zero `SUPABASE_SECRET_KEY` exposure; all new RPCs enforce `SECURITY DEFINER`, `SET search_path = ''`, Owner auth, and least-privilege grants; `trg_audit_logs_append_only` remains unconditionally enforced.
- [ ] PWA Service Worker caches static assets only — verified zero private business data, RSC payloads, API responses, signed URLs, or backup files in Cache Storage.
- [ ] Backup/Restore pre-implementation feasibility proof passes against Vercel/Netlify and self-hosted execution/payload/memory limits, AND full 7-stage round-trip passes with safety backup, atomic Stage 5A rollback on failure, Owner ID remapping, deterministic ledger balance rebuild, local `audit_logs` preservation + `application_restore_completed` provenance event, Option B media preservation + Orphan Media Report + grace-period/DB-verified cleanup, maintenance recovery, and `rpc_reconcile_inventory_balance() -> is_consistent = true`.
- [ ] All quality gates pass after final code & `db:types` generation:
  - `npm audit` reviewed & clean of actionable CVEs
  - `npx supabase db reset --yes` + `npx supabase test db` (all M1–M4 pgTAP suites, 100% pass)
  - Genuine isolated M3→M4 populated upgrade verification (100% pass)
  - `npm run check` (`format:check`, `lint` 0 errors/0 warnings, `tsc --noEmit`, `vitest run` 100% pass)
  - `npm run build` (0 errors, camera/spreadsheet/ZIP libraries confirmed lazy-loaded)
  - `npm run test:e2e` (desktop + `360px` mobile overflow checks across new M4 routes, 0 failures)
  - `git diff --check` clean; 0 M1–M3 migrations modified.
- [ ] Final READ-ONLY M4 audit completed and `docs/reports/M4-implementation-report.md` written before commit.

---

## 10. Module 3 (Import & Export) - Owner Decisions and Phase 4A Record

> Added at the Phase 4A checkpoint. Where this section differs from §3.3 / §7 (e.g. migration numbering, pgTAP file names), **this section and the repository's actual migration sequence win**. Next free migration after `20261214000090` is `20261214000100_...`; next free pgTAP suite number is `14`.

### 10.1 Approved decisions

1. **MIME policy.** `application/vnd.ms-excel` is added to the `stockwise-temp` allow-list (migration `20261214000090_stockwise_temp_csv_mime.sql`) because browsers label `.csv` that way. **MIME is not a security boundary.** The server independently validates extension (`.csv` / `.xlsx` only), actual content, strict UTF-8 for CSV, XLSX ZIP structure and required parts, macro / embedded-object / encrypted rejection, and size / entry / ratio limits. `.xls`, `.xlsm` and everything else stay rejected. `application/octet-stream` and macro-enabled workbook MIME types remain disallowed.
2. **`created_transaction_id`.** Add a nullable `created_transaction_id` to `private.import_job_rows`, a correctly typed FK to `public.inventory_transactions(id)`, **no cascading deletion**, correct across retries, and several batch rows may share one transaction. (4B)
3. **Opening Stock grouping.** Group rows by product; one inventory-engine transaction per product containing all of its batch allocations; one logical idempotency key per import job + product group; batch rows ordered stably **before** the payload hash; each product group is atomic and one group's failure never aborts the others; errors map back to original source rows; duplicate-opening-stock prevention and ledger invariants preserved. (4D)
4. **`barcode_symbology` column (Products).** Optional. Allowed: `EAN_13, EAN_8, UPC_A, UPC_E, EAN_UPC, CODE_128, UNKNOWN`; blank/missing -> `UNKNOWN`; **never inferred** from digit count or check digit; reuses the Phase 3 validation and the PostgreSQL trigger; leading zeros and exact case preserved. Secondary barcodes (extra `product_barcodes` rows) must **not** be silently dropped from exports, and a lossless round-trip must not be claimed if the format cannot preserve them. (4C/4E)
5. **Checkpoints.** 4A Foundation & gates -> 4B Database & import infrastructure -> 4C Products import -> 4D Opening Stock import -> 4E Export & final verification. Each ends with tests, a scoped review and a report; no automatic commits or pushes.

### 10.2 Phase 4A delivered

`/import-export` route (`APP_ROUTES.importExport`), nav entry gated by `import_export`, ID/EN localization, Owner-only page with a server-side feature gate, a dependency-free file validator (`src/lib/import-export/file-validation.ts`) shared by browser and server, a **non-authoritative** local pre-check UI, and the storage MIME migration. No RPCs, no import execution and no export yet.

### 10.3 Library gate results (pinned exactly)

| Package            | Version | Role                  |
| ------------------ | ------- | --------------------- |
| `papaparse`        | 5.7.1   | CSV parsing (browser) |
| `@types/papaparse` | 5.5.2   | types (dev)           |
| `read-excel-file`  | 9.3.20  | XLSX reading          |
| `write-excel-file` | 4.1.1   | XLSX writing          |

Selection rule: versions at least 14 days old (a same-day `papaparse` 5.7.2 and `write-excel-file` 4.1.14-4.1.16 were skipped). Transitives: `fflate 0.8.4`, `saxen 11.2.0`, `unzipper-esm 0.13.3`, `worker-f 0.1.26`, `node-int64 0.4.0`. No install scripts; `npm audit` and `--omit=dev` report 0 vulnerabilities. Next.js 16.5.1 builds each library into its own lazy client chunk, absent from the entry and other pages' manifests.

**Findings that bind later checkpoints**

- `read-excel-file` accepts an `.xlsx` containing `xl/vbaProject.bin`. **Libraries do not reject macros**, so the custom validator is mandatory and must run before any parse.
- `read-excel-file` **trims leading/trailing whitespace on read** even though the writer emits `xml:space="preserve"`. Do not claim XLSX preserves surrounding whitespace.
- `write-excel-file` requires an explicit `dateFormat` for `Date` cells (`{ dateFormat: 'yyyy-mm-dd' }`) - keep it; it prevents silent locale-dependent dates.
- `papaparse` needs `delimiter: ','` pinned (auto-detect reports `UndetectableDelimiter` on two-column input) and `skipEmptyLines: true` (a trailing newline yields a phantom empty row).
- XLSX validation reads ZIP headers only and never inflates. Declared sizes are bounded but are declarations; the 10,000-row cap and parser memory must still be enforced where the data is actually read. A 10k-row workbook measured ~442 KB, ~+21 MB heap, ~1.3 s round-trip.

### 10.4 Carry-forward for 4B+

`import_jobs` tables are not covered by the maintenance trigger, so each import RPC must call `private.assert_not_in_maintenance()` explicitly; import RPCs must call `private.require_owner()` and `private.is_feature_enabled('import_export')`; `authenticated` is SELECT-only on `import_jobs`; upload-url / validate-file route handlers depend on `import_jobs` (4B).

---

## 11. Module 3 (Import & Export) - Phase 4B Database & Import Infrastructure Record

> Added at the Phase 4B checkpoint. Next free migration after `20261214000100` is `20261214000110_...`; next free pgTAP suite number is `15`.

### 11.1 Binding Owner Decisions & Architecture Corrections Implemented

1. **Upload Architecture (Decision A.1):** Server-authorized standard authenticated upload (`<= 6 MB`, `upsert: false`) and authenticated TUS resumable upload (`> 6 MB` up to `10 MB`) with Owner JWT + narrowly scoped Storage RLS on `stockwise-temp`. **Zero signed upload URLs.**
2. **Structured Inventory Engine `DETAIL` (Decision A.2):** Forward-only replacement of `public.rpc_create_and_post_inventory_transaction` preserving exact signature, SQLSTATE, `MESSAGE`, `SECURITY DEFINER`, `search_path = ''`, grants (`authenticated` + `service_role`), and all M2/Phase 2 invariants, while adding machine-readable `DETAIL = 'stockwise_code=...'`.
3. **Scope Separation & Fail-Closed Dispatchers (Decision A.3):** `public.rpc_finalize_import_validation` and `public.rpc_commit_import_chunk` fail closed with SQLSTATE `0A000` (`DETAIL = 'stockwise_code=IMPORT_WORKER_NOT_READY'`) until wired by Phase 4C (Products) and Phase 4D (Opening Stock). Unvalidated rows are never marked validated.
4. **Read-Only Historical Access (Decision A.4):** When `import_export = false`, `/import-export` renders the read-only `ImportHistoryPanel` beneath the disabled-feature banner whenever historical jobs exist (zero upload/processing/retry/cancel controls). `rpc_get_import_job_errors` (`GET /api/imports/[jobId]/errors`) uses keyset pagination (`afterRowNumber`) and remains available to the Owner during maintenance and when `import_export` is disabled.
5. **Product Name Limit (Decision A.5):** `IMPORT_PRODUCT_NAME_MAX_LENGTH = 180` matching the existing product form validation (`src/lib/actions/master-data.ts`).
6. **RPC Privilege Hardening (Correction B.1):** All 12 new public import RPCs revoke `PUBLIC, anon, authenticated, service_role` and grant `EXECUTE` strictly to `authenticated` (zero `service_role` grants, zero `SUPABASE_SECRET_KEY` in app runtime).
7. **Global Lock Ordering (Correction B.2):** Every mutating import RPC follows one consistent order: `Maintenance Gate (Level 1) -> Feature Flag FOR SHARE (Level 2) -> Import Job FOR UPDATE / idem advisory lock (Level 3) -> Staging Rows (Level 4) -> Domain Locks (Level 5)`. Cleanup RPCs (`rpc_expire_stale_import_jobs`, `rpc_mark_import_storage_cleaned`) enforce Owner + Maintenance Gate while remaining operable when `import_export = false`.
8. **Storage RLS & Backup Compatibility (Correction B.3):** `private.can_write_import_storage(name)` authorizes `INSERT` and `UPDATE` (required by TUS POST/PATCH) on `imports/*` strictly when Owner + NOT maintenance + `import_export = true` + matching reserved `import_jobs` row in `status = 'uploaded'`, `source_verified_at IS NULL`, `expires_at > now()`. After `rpc_mark_import_source_verified` sets `source_verified_at`, overwrites (`upsert: true`, `.update()`, TUS `x-upsert`) are denied by RLS. Non-`imports/*` prefixes (`backups/*`, `restores/*`) keep Owner-only access including during active maintenance.
9. **Database Schema, Staging Limits & Immutability (Corrections B.4–B.5):**
   - `chk_import_jobs_m4_import_type`: `CHECK (import_type IN ('products', 'opening_stock'))` rejects `categories` at DB level.
   - `rpc_stage_import_rows`: enforces both `<= 500` rows per call AND `pg_catalog.octet_length(p_rows::text) <= 1048576` (1 MB serialized JSON per call) at the database level before inserting any rows, preserving atomic rejection on conflicting row hashes.
   - `private.import_job_rows`: preserves `created_product_id`, adds `group_key`, `target_product_id ON DELETE RESTRICT`, `created_transaction_id ON DELETE RESTRICT`, structured error JSONB array CHECK (`private.is_valid_import_error_array`), and post-validation payload immutability trigger (`trg_import_job_rows_protect_after_validation`).
   - `private.resolve_active_unit_strict`: resolves `lower(btrim(code))` and `lower(btrim(name))` independently and rejects conflicting matches with `AMBIGUOUS_UNIT_REFERENCE`.
   - Partial-completion preservation: expired `processing` jobs with `succeeded_rows > 0` transition to `completed_with_errors` (never destructively `expired`); cancellation preserves all committed product/transaction references.
10. **Deterministic RFC 4122 UUIDv5 Idempotency (Correction B.6):**
    - `private.uuid_v5(namespace, name)` in PostgreSQL and `computeUuidV5` in `src/lib/import-export/idempotency.ts` implement authentic RFC 4122 / RFC 9562 Version 5 (SHA-1 name-based, version nibble `5`, variant `10xx`). Both implementations are independently verified against official RFC 4122 standard DNS namespace (`6ba7b810-9dad-11d1-80b4-00c04fd430c8`) known vectors (`python.org` -> `886313e1-3b8a-5372-9b90-0c9aee199e5d`, `www.example.com` -> `2ed6657d-e927-568b-95e1-2665a8aea6a2`).
    - For StockWise Opening Stock product groups, `private.opening_stock_group_idempotency_key(import_job_id, product_id)` and `computeOpeningStockGroupIdempotencyKey` use a **custom application-specific StockWise namespace UUID** (`'9b7e2f40-6b8a-4d3e-9a1c-4f2d8e7c5a31'`, distinct from the RFC 4122 DNS namespace) with exact input `'opening_stock:' || lower(import_job_id) || ':' || lower(product_id)` (pinned cross-runtime test vector: `('10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001')` -> `'50203198-4a54-5233-a6ec-c46913a58fcf'`, proven identical across PostgreSQL and TypeScript).

### 11.2 Empirical Benchmarks & Provisional Hard Capacities

Measured on local **PostgreSQL 17.12** (`supabase_db_StockWise` Docker container on Windows host; verified `authenticated` `statement_timeout = 8s`, `anon = 3s`) with 1,000 products and 2,500 background `stock_movements` inside an isolated rolled-back transaction (`rpc_reconcile_inventory_balance() = true` post-benchmark):

| Opening Stock Group Size (batch rows/product) | Samples (`n`) |   Min (ms) | Median (ms) | Max Observed (ms) | Notes                            |
| --------------------------------------------: | ------------: | ---------: | ----------: | ----------------: | -------------------------------- |
|                                            25 |            10 |      46.47 |       58.81 |             93.14 | Linear baseline                  |
|                                            50 |            10 |      90.56 |      101.64 |            117.13 | Linear (~2.0 ms/row)             |
|                                       **100** |        **10** | **219.94** |  **243.68** |        **296.52** | **Provisional hard limit**       |
|                                           250 |            10 |     836.37 |      915.05 |          1,047.51 | Super-linear slope (~3.7 ms/row) |

- **Statistical caveat:** With only `n = 10` samples per group size (and `n = 5` samples below), interpolated percentiles are **not** a statistically reliable P99 estimate; only Min, Median, and Max observed timings from this local benchmark are treated as measured evidence.
- **Provisional Hard Limit:** **`100` batch rows per Opening Stock product group** (`IMPORT_OPENING_STOCK_MAX_BATCHES_PER_PRODUCT = 100`) is retained as the provisional hard maximum (max observed `296.52 ms` on local PostgreSQL 17.12 — well below the `1,500 ms` target and `8,000 ms` `authenticated` statement timeout; re-verify with larger sample sizes on target production hardware if deployment constraints tighten). A product group is never split across multiple inventory transactions.
- **Set-based Finalization (10,000 staged rows, `n = 5` samples, 9,980 valid / 20 invalid each):** Min `988.72 ms`, Median `1,102.15 ms`, Max observed `1,246.27 ms` (samples: `988.72`, `1,026.06`, `1,246.27`, `1,102.15`, `1,178.95` ms).

### 11.3 Phase 4B Delivered Artifacts

- Migration: `supabase/migrations/20261214000100_import_export_infrastructure.sql`
- pgTAP suite: `supabase/tests/14_import_export_infrastructure.test.sql` (70 assertions)
- App libraries: `src/lib/import-export/limits.ts`, `src/lib/import-export/errors.ts`, `src/lib/import-export/idempotency.ts`, `src/lib/import-export/cleanup.ts`, structured `DETAIL` error mapping in `src/lib/actions/result.ts` & `src/lib/actions/error-mapper.ts`
- Route Handlers (`Cache-Control: no-store`, user-scoped Owner client):
  - `POST /api/imports/jobs` (request uses `filename`; returns `uploadStrategy: 'standard' | 'tus'`, zero signed URLs)
  - `POST /api/imports/[jobId]/verify` (enforces maintenance gate + feature flag; on validation failure records `rpc_fail_import_source_verification` first, deletes Storage object only on RPC success, marks `rpc_mark_import_storage_cleaned` only on confirmed deletion; idempotent replay runs through authoritative `rpc_mark_import_source_verified`)
  - `POST /api/imports/cleanup` (Owner-only idempotent stale-job expiry & Storage-deletion retry endpoint backed by `runImportStorageCleanup`; enforces Maintenance Gate while remaining operable when `import_export = false`)
  - `GET /api/imports/[jobId]/errors` (keyset pagination on `row_number`, Owner-only, available during maintenance and when `import_export = false`)
- UI: `src/components/import-export/ImportHistoryPanel.tsx` + updated `src/app/[locale]/(app)/import-export/page.tsx` + ID/EN localization parity
- Tests: `tests/unit/m4-phase4b-import-infra.test.tsx`, `tests/integration/phase4b-storage-and-concurrency.test.ts`, `tests/e2e/m4-phase4b-import-infra.spec.ts`

### 11.4 Carry-forward for 4C / 4D

- **Phase 4C (Products Import):** Implemented below in §12 (`20261214000110_products_import_workers.sql`).
- **Phase 4D (Opening Stock Import):** Replace the fail-closed `opening_stock` branch inside `rpc_finalize_import_validation` and `rpc_commit_import_chunk`, grouping rows by `target_product_id` (max `100` batch rows/product), sorting deterministically, deriving keys via `private.opening_stock_group_idempotency_key`, invoking `public.rpc_create_and_post_inventory_transaction`, and linking `created_transaction_id` on all batch rows in the group.

---

## 12. Module 3 (Import & Export) - Phase 4C Products Import Record

> Added at the Phase 4C checkpoint. Next free migration after `20261214000110` is `20261214000120_...`; next free pgTAP suite number is `16`.

### 12.1 Delivered Capabilities & Invariants

1. **Forward-Only Migration (`supabase/migrations/20261214000110_products_import_workers.sql`):**
   - Wires `import_type = 'products'` inside `public.rpc_finalize_import_validation` and `public.rpc_commit_import_chunk` while keeping `import_type = 'opening_stock'` fail-closed (`0A000`, `stockwise_code=IMPORT_WORKER_NOT_READY`) until Phase 4D.
   - Preserves strict least-privilege grants (`authenticated` ONLY; zero `PUBLIC`, `anon`, `service_role`), `SECURITY DEFINER`, `SET search_path = ''`, and global lock ordering (`Maintenance Gate -> Feature Flag FOR SHARE -> Import Job FOR UPDATE -> Staging Rows FOR UPDATE -> Domain Locks`).
   - Enforces all product import rules server-side: `product_name` 1..180 chars (matching `productFormSchema`), trimmed case-insensitive unique `sku` (1..64 chars), active category & strict independent unit code/name resolution (never silently creates categories or units), authoritative PostgreSQL `NUMERIC(18,4)` parsing, strict boolean `tracks_expiry`, spreadsheet formula/error rejection, Phase 3 barcode canonical identity (`private.compute_barcode_canonical_key` + legacy untyped alias guard; blank symbology -> `'UNKNOWN'`, never inferred; primary + optional `;`-delimited `secondary_barcodes`), deterministic `row_number ASC` duplicate handling (`reject` vs `skip`, never overwriting existing products), atomic per-product savepoint commit with `created_product_id` provenance, and **zero stock movement or inventory balance mutations**.
2. **Parser, Authenticated Browser Upload & Route Handlers:**
   - `src/lib/import-export/products-parser.ts`: lazy-loaded isomorphic CSV (`papaparse`, `delimiter: ','`) and XLSX (`read-excel-file/universal`, `trim: false`, `parseNumber: (raw) => raw` — zero JS float coercion) parser + bounded chunk splitter (`<= 500` rows, `< 1 MB` JSON).
   - `src/lib/import-export/browser-upload.ts`: Owner JWT direct upload (`<= 6 MB` standard `upsert: false`, `> 6 MB..10 MB` authenticated TUS resumable POST/PATCH; zero signed URLs).
   - 5 new Owner-only `Cache-Control: no-store` Route Handlers: `POST /api/imports/[jobId]/stage`, `/validate`, `/start`, `/commit`, `/cancel`.
3. **UI & Bilingual Localization:**
   - `ImportExportWorkspace.tsx`: full end-to-end Products Import workflow (duplicate policy selector, upload & server verify progress, server-confirmed validation preview with valid/duplicate/error counts & filters, bounded commit with lease reuse on safe retry, cancel support, maintenance lock, and immediate `ImportHistoryPanel` refresh) with 100% ID/EN localization parity.
4. **Tests:**
   - pgTAP Suite 15 (`supabase/tests/15_products_import_workers.test.sql`, 52 assertions)
   - Unit tests (`tests/unit/m4-phase4c-products-import.test.tsx`)
   - Live local integration tests (`tests/integration/phase4c-products-import.test.ts`)
   - Desktop + 360px mobile E2E tests (`tests/e2e/m4-phase4c-products-import.spec.ts`)

---

## 13. Module 3 (Import & Export) - Phase 4D Opening Stock Import Record

> Added at the Phase 4D checkpoint (uncommitted on top of `75f8e57`). Next free migration after `20261214000120` is `20261214000130_...`; next free pgTAP suite number is `17`.

### 13.1 Delivered Capabilities & Invariants

1. **Forward-Only Migration (`supabase/migrations/20261214000120_opening_stock_import_workers.sql`):**
   - Wires `import_type = 'opening_stock'` into `public.rpc_finalize_import_validation` and `public.rpc_commit_import_chunk`. Products Import (4C) behavior is unchanged; both dispatchers keep their exact signatures, `SECURITY DEFINER`, `search_path = ''`, and `authenticated`-only grants.
   - Level-2 lock now takes `FOR SHARE` on both `expiry_tracking` and `import_export` flags in ascending key order (`private.assert_import_feature_flags_locked`). This is cycle-free against `rpc_set_feature_enabled`, which locks one flag `FOR UPDATE` and reads `import_jobs` without locking.
   - **Validation** (`private.validate_opening_stock_import_job`) resolves existing active products by trimmed case-insensitive SKU and never creates products. It checks strict unit code/name resolution and the product unit conversion, `allows_decimal`, quantity `> 0` (also after conversion), unit cost `>= 0` (`NUMERIC(18,4)`), and strict ISO dates. Expiry-tracked products require `batch_number` (max 100) and `expiry_date`, need `expiry_tracking` enabled, and must not conflict with an existing batch's expiry. Non-expiry products reject any batch/date metadata.
   - **Group rules:** max **100** rows per product group; duplicate `(product, batch_number)` or conflicting expiry within the file; a non-expiry SKU may appear only once. If any row of a product is invalid, **every** row of that product is invalid (`GROUP_HAS_INVALID_ROWS`). An existing active (non-reversed) opening stock is rejected, or skipped under `duplicate_policy = 'skip'`.
   - **Commit** (`private.commit_opening_stock_import_chunk`) selects whole product groups (never split, even when `p_max_rows` is smaller than a group). Each group goes through exactly one call to `public.rpc_create_and_post_inventory_transaction('opening_stock', …)` inside a per-group savepoint. The idempotency key is `private.opening_stock_group_idempotency_key(job, product)`, and items are ordered by `row_number` from immutable validated payloads. The same `created_transaction_id` is linked to every source row of the group. Engine failures map to structured errors via `stockwise_code` (never message parsing). `55P03`, `57014` and `40P01` re-raise so the Owner can retry. The worker never writes `inventory_balances`, `stock_movements`, or `stock_batches` directly.
   - `public.rpc_get_import_job_errors` additionally returns `target_product_sku`, `target_product_name`, and `created_transaction_number`, keeping its read-only maintenance/disabled-feature exception.
2. **App:** `src/lib/import-export/opening-stock-parser.ts` (CSV/XLSX, exact strings, Excel dates as UTC `YYYY-MM-DD`). `/validate` and `/commit` return group counters and per-group transactions. `ImportExportWorkspace.tsx` runs the full Opening Stock workflow: an atomic-group notice, opening-stock duplicate policy, a products-to-post metric, batch and transaction labels in the preview, and a summary listing the posted transaction numbers. 22 new localized row-error keys, with ID/EN parity.
3. **Tests (actual results at this checkpoint):**
   - pgTAP Suite 16 (`supabase/tests/16_opening_stock_import_workers.test.sql`, **105 assertions**). It includes a mid-group engine failure: batch 2 of 3 conflicts after validation. AFTER INSERT probe triggers prove that the group header, the batch-1 `stock_batches` row and the batch-1 movement were **actually written** inside the group transaction. Persisted-state queries then prove all of them rolled back, along with the balance.
   - Suites 14/15 and `tests/integration/phase4b-storage-and-concurrency.test.ts` were updated where they asserted the former fail-closed `0A000` behavior.
   - Unit tests: `tests/unit/m4-phase4d-opening-stock-import.test.tsx` (11 tests). Every message key emitted by migration `000120` and every `STOCKWISE_CODE_TO_MESSAGE_KEY` entry resolves in ID and EN.
   - Live integration: `tests/integration/phase4d-opening-stock-import.test.ts` (12 tests) with a real Owner session, PostgREST, Storage and the M2 engine. Ledger evidence is read through psql in the container named by `STOCKWISE_DB_CONTAINER`, guarded by an Owner-id identity check against the REST stack. It covers:
     - one transaction per product group, with a shared `created_transaction_id`
     - valuation equal to a twin posted directly through the engine
     - mid-group rollback with an independent group still succeeding
     - retry and replay without duplicates (including fault-injected lost row state)
     - concurrent commits; expiry, batch, quantity and cost rules
     - `expiry_tracking` disabled at validation and at commit time
     - duplicate opening stock (reject, skip, and a post-validation race); stale and superseded leases
     - maintenance and `import_export` gates; XLSX; reconciliation; Products Import regression
     - **measured** lock behavior against `rpc_set_feature_enabled`: both wait orders observed in `pg_stat_activity`, `lock_timeout` 55P03 with zero writes, and a 15-round stress with zero `40P01` and an unchanged `pg_stat_database.deadlocks`
   - `vitest.config.ts` now defines `unit` and `integration` projects. Integration files run with `fileParallelism: false` because they share global singletons (maintenance state, feature flags, and the "no active import job" precondition for disabling `import_export`). Running them in parallel produced cross-file interference.
   - Playwright: `tests/e2e/m4-phase4d-opening-stock-import.spec.ts` covers desktop and 360px mobile, with nothing mocked on the commit path. A lost-response retry lets the real first `/commit` chunk (25 groups) commit and replaces only its response with a 500. The Retry completes 26 groups with exactly 26 transactions. The spec also covers CSV, XLSX, multi-batch, multi-product, row errors, cancel, group isolation, `expiry_tracking` and `import_export` disabled, maintenance, and history transaction numbers. To disable `expiry_tracking`, the spec drains positive expiry-tracked batches left by earlier specs through the real engine (`stock_out`).
   - `ImportHistoryPanel.tsx`: for Opening Stock jobs it also loads `processed` rows and lists the posted transaction numbers (`importExport.history.postedTransactions`).
   - Verification ran on a **disposable** Supabase stack (separate `project_id` and ports), never on the developer's local database. A populated upgrade test 4A→4B→4C→4D showed fingerprints of 14 tables identical across each migration.
4. **Lost-response recovery (resolved before 4D approval):** New in this change: `GET /api/imports/[jobId]/status` is an Owner-only, **read-only** Route Handler. It reuses `rpc_get_import_job_errors` with the `processed` filter and keyset paging of at most 500 rows per page. It returns the authoritative job state, `terminal`, and every posted transaction, using the same `count(DISTINCT created_transaction_id)` rule as the worker. It takes no lease, changes no job state, and needs no migration.
   - `ImportExportWorkspace.tsx` consults it on any Retry after a `/commit` whose outcome is unknown, on `IMPORT_LEASE_INVALID`/`IMPORT_INVALID_STATE` from `/commit` or `/start`, and when an interrupted job finishes.
   - A terminal job renders its real summary and posted transaction numbers and is never committed again. A non-terminal job resumes with the same lease.
   - Covered for Opening Stock and Products by the unit tests (`tests/unit/m4-phase4d-lost-response-recovery.test.tsx`, 11 tests), the live route test in the 4D integration suite, and E2E (final-chunk and non-final-chunk lost responses on desktop and 360px mobile, with no extra `/commit` and an unchanged ledger).

## 14. Module 3 (Import & Export) - Phase 4E Data Export Record

> Added at the Phase 4E checkpoint (uncommitted on top of `08024ca`). The approved extension in 14.5 adds migration `20261214000140` and pgTAP suite 18. Next free migration is `20261214000150_...`; next free pgTAP suite number is `19`.

### 14.1 Owner decisions (binding for 4E)

1. **Scope: 8 datasets.** Products, Current Stock, Stock Movements, Stock In, Stock Out, Expiry (only when `expiry_tracking` is enabled), Stock Opname, and Import Errors (per job).
   - The first seven are chosen in the Import/Export workspace with dataset, format, a business-date range (ledger and opname), and "include archived" (products, current stock, expiry).
   - Import Errors are downloaded per job from Import History.
   - M3 pages (Reports etc.) are unchanged.
2. **CSV formula protection: prefix all risky text.**
   - Every untrusted CSV text cell, including SKU and barcodes, that starts with `= + - @`, TAB, CR, LF, full-width `＝ ＋ － ＠`, or leading spaces before any of these is prefixed with `'`.
   - Strictly validated numeric and date cells emitted by the database (e.g. `-0.5000`, `2027-01-31`) are not text and stay verbatim.
   - The apostrophe is a mitigation that is **not** reliable in every spreadsheet application. A CSV therefore cannot round-trip formula-like identifiers: the UI warns about this and recommends XLSX, which is the default.
   - The complete warning (every protected prefix, including full-width forms, TAB, CR/LF and leading spaces; that the apostrophe is not universally reliable; that XLSX is recommended for exact round-trips) is shown on **every** CSV path: the export panel and each Import Errors download in Import History.
   - Products Import and Opening Stock Import contracts are unchanged.
3. **Maintenance: exports stay available while a backup or maintenance window is active**, with a localized notice.
   - Exports fail closed with a localized error when the status is `recovery_required`, cannot be verified, or a **restore** is running (its data could be partially restored).
   - Owner authentication and the `import_export` flag are always enforced.

### 14.2 Delivered capabilities & invariants

1. **Forward-only migration `20261214000130_data_export_read_functions.sql`:**
   - `public.rpc_export_dataset(dataset, location, include_archived, from, to, limit)` is `SECURITY INVOKER` and `STABLE`, with `search_path = ''` and `EXECUTE` for `authenticated` only (no PUBLIC or anon).
   - All reads go through the existing Owner-only RLS policies. There is no new `SECURITY DEFINER` and no service role.
   - Because the function is `STABLE` and is reached by one RPC call, every related record is read from **one statement snapshot**: products with barcodes, categories, units, balances, batches, ledger rows and counts. This needs no long-running transaction.
   - In-snapshot gates: an explicit Owner check (`42501`, so a non-Owner never receives an empty file), the `import_export` flag (`23514`), `expiry_tracking` for `expiry`, request validation (`22023`), and the system-operation status via the existing `rpc_get_system_operation_status` (`55P03` `EXPORT_SYSTEM_UNAVAILABLE`).
   - Bounded to 1..10,000 rows with a `limit + 1` probe for exact `truncated`. Every dataset has a deterministic `ORDER BY` with unique tie-breakers:
     - products: `lower(sku), sku, id`
     - ledger: `created_at DESC, id DESC`
     - expiry: FEFO
     - opname: count, then product and batch
   - Values are exact text:
     - `NUMERIC::text` keeps the stored scale and is never a float.
     - Dates are `YYYY-MM-DD`.
     - Timestamps are ISO-8601 in the business timezone with an explicit offset (`private.export_format_timestamptz`).
   - Business logic mirrors the app: stock status (`0` = out, `<= minimum` = low), expiry buckets relative to the business date, and the Reports "archived with stock" rule.
   - Products use the Products Import columns plus `status` and `secondary_barcodes_json` (14.5).
     - `barcode` and `barcode_symbology` hold the primary barcode.
     - `secondary_barcodes_json` holds **every** non-primary barcode, lossless: `[{"symbology":"CODE_128","barcode":"AB;12"},…]`.
     - `secondary_barcodes` is its legacy projection `SYMBOLOGY:barcode;…` (explicit symbology, never inferred) of the entries without `;`. The count of `;` entries is returned as `json_only_secondary_barcodes`, and the UI explains (as information, not a warning) that they are kept in the JSON column and restored by Products Import.
2. **Server:** `GET /api/exports/[dataset]?format=csv|xlsx[&from&to&includeArchived&jobId&locale]` (Node runtime).
   - Owner session client only. It returns structured `{ ok:false, code, messageKey }` JSON with no SQL text, and a route-level gate mirrors the database gates.
   - Response headers: `Content-Type`, an RFC 6266/5987 `Content-Disposition: attachment` with a sanitized `[A-Za-z0-9._-]` filename, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, and `X-Export-Row-Count`/`Truncated`/`Limit`/`Byte-Length`/`Json-Only-Barcodes`.
   - Filenames: `stockwise_<dataset>[_<job8>][_<from>_to_<to>]_<YYYYMMDD_HHMMSS business-local>.<ext>`.
   - Import Errors reuse the existing `rpc_get_import_job_errors` keyset read (500 rows per page, at most 21 pages, `limit + 1`). Messages are localized ID/EN with `next-intl`'s `createTranslator`, and raw values are kept as exact JSON.
   - The route verifies the database column contract and that every cell is text or `null`. It refuses to serialize on any drift.
   - `src/lib/import-export/export-format.ts`: the CSV writer (UTF-8 BOM, RFC 4180 quoting of delimiter, quote, CR/LF and edge spaces, CRLF line endings), the formula neutralizer, and filename and header helpers.
   - `src/lib/import-export/export-xlsx.ts`, built on `write-excel-file`:
     - Every text column (SKU, barcodes, names, raw values) is an explicit shared-string cell. Formulas are never written.
     - Decimals become numeric cells only when exactly representable (15 or fewer significant digits, `toFixed(scale)` identical), formatted with the DB scale. Otherwise they are written as exact text.
     - Dates are real date cells at UTC midnight, so the day cannot shift.
3. **UI:**
   - `DataExportPanel` in the Import/Export workspace offers dataset and format selection, XLSX recommended by default.
   - It shows a CSV warning, date-range and archived filters, the 10,000-row note, a maintenance notice, and a fail-closed state.
   - It reports success **only after the full body has arrived as a Blob** and matches `X-Export-Byte-Length`. Success shows the dataset, format, row count and filename, plus a visible truncation warning when applicable.
   - `ImportErrorsExportButtons` adds CSV/XLSX download per job in `ImportHistoryPanel`. It appears only when `import_export` is enabled and the job has invalid, failed or skipped rows.
   - ID/EN keys are in `importExport.export.*`, with parity.
4. **Read-only:** exports write nothing. Before/after fingerprints in pgTAP, integration, the populated upgrade test and E2E prove these are unchanged:
   - products, barcodes, categories, transactions, items, movements, balances, batch balances, batches, counts
   - import jobs and rows, and system operations

### 14.3 Tests

- pgTAP Suite 17 (`supabase/tests/17_data_export.test.sql`, **63 assertions**) covers:
  - security shape; Owner, flag and expiry gates; validation
  - maintenance active (allowed) vs restore and `recovery_required` (blocked)
  - exact product row: formula-like name raw in data, leading-zero EAN, Code 128 case, secondary list, `99999999999999.9999`
  - the `;` barcode flag; truncation at `limit == available` vs `limit < available`
  - engine-posted ledger datasets, FEFO expiry buckets, the timestamp helper (offsets, DST, day rollover)
  - a read-only fingerprint
- Unit tests:
  - `tests/unit/m4-phase4e-export-serializers.test.ts` (53 tests): formula vectors (ASCII, full-width, TAB/CR/LF, spaced), delimiter, quote and newline breakout, Unicode, leading zeros, decimals, dates, XLSX XML (`t="s"`, no `<f>`), and an exact XLSX round-trip through the real Products Import parser. It also covers the CSV apostrophe limitation, filename and header injection, empty files, exactly 10,000 rows, and 10,000 vs 10,001 truncation for both loaders.
  - `tests/unit/m4-phase4e-export-ui.test.tsx` (20 tests): success only after the Blob arrives, a broken stream or short body leading to failure, truncation and maintenance states, and history buttons.
- Live integration `tests/integration/phase4e-data-export.test.ts` (16 tests, real route and real DB) covers:
  - unauthenticated, anon and non-Owner access; feature and maintenance gates; invalid requests
  - CSV and XLSX contents and headers; deterministic, byte-identical repeated exports
  - ledger reconciliation using exact decimals; expiry date cells
  - constant database calls (5) at 10 rows and at 10,000 rows (no N+1); exactly 10,000 vs 10,001 rows
  - Import Errors (localized, job unchanged); read-only fingerprints for all datasets and formats
  - **snapshot consistency under 150 concurrent atomic writes**, where product and category are never torn
- E2E `tests/e2e/m4-phase4e-data-export.spec.ts` runs 15 scenarios on desktop and 360px mobile. Nothing on the export path is mocked; files are downloaded by the browser and parsed from disk.
- The populated upgrade test 4A→4B→4C→4D→4E shows identical fingerprints for 14 tables across `000130`. Exporting every dataset on the populated database changes no fingerprint.

### 14.4 Known limitations

- Exports are capped at **10,000 rows** per request. Larger data sets are truncated, with a visible warning; narrow the date range or filters to export the rest. There is no background or streaming export for larger volumes.
- The snapshot guarantee covers one export request. Two separate downloads are two snapshots.
- Import Errors pages through the existing keyset read. Validated and processed job rows are immutable, so this is consistent for a finished job, but it is not a single statement snapshot.
- In XLSX, exactly representable decimals are numeric cells. A re-import reads `2.5` rather than `2.5000`, which is the same value. Values that are not representable (more than 15 significant digits) are exact text.
- CSV cannot round-trip formula-like identifiers, because the protective apostrophe becomes part of the value. Use XLSX. (Secondary barcodes are not affected: the `secondary_barcodes` and `secondary_barcodes_json` cells always start with a letter or `[`.)
- An XLSX cell holds at most 32,767 characters. A product would need several hundred secondary barcodes to reach that in `secondary_barcodes_json`.
- Exports run at the default location, the same as the rest of V1.
- The route checks the status, then the database re-checks it inside the export snapshot. A restore that starts after that snapshot was taken does not affect the export, because the export reads committed data from before the restore.

### 14.5 Approved extension: lossless secondary barcodes (`secondary_barcodes_json`)

**Finding.** A stored barcode may legitimately contain `;`: Phase 3 `CODE_128` accepts any printable ASCII, `UNKNOWN` accepts any trimmed text (1..128 characters), and the Products Import primary `barcode` column already accepts such values. The legacy `secondary_barcodes` list is `;`-delimited, so writing such a barcode there would silently split it into different identities on re-import. The Owner approved a lossless representation plus backward-compatible import support.

1. **Export** (`20261214000130`, still part of uncommitted 4E): a new last products column, `secondary_barcodes_json`, holds the complete ordered list as compact JSON with a fixed key order, built with `to_json` (which escapes quotes, backslashes and control characters). Products with no secondary barcodes get `[]`. `secondary_barcodes` keeps its position and contains the ordered subset of entries without `;`. Nothing is omitted.
2. **Import** (forward-only `20261214000140_products_import_secondary_barcodes_json.sql`): re-declares only `private.validate_products_import_job`. It is identical to Phase 4C except for step 11; the 4C migration is untouched.
   - Column absent or blank: the exact Phase 4C legacy parsing.
   - Non-blank: the JSON is authoritative. It must be an array of objects with exactly the string keys `symbology` (an existing symbology, exact case) and `barcode` (non-empty, taken exactly: never trimmed or case-changed). It is parsed as `json`, so duplicate keys are detected. A malformed cell gives `INVALID_SECONDARY_BARCODES_JSON` and **never** falls back to legacy parsing.
   - `secondary_barcodes` must equal the recomputed projection exactly, in order; otherwise `SECONDARY_BARCODES_PROJECTION_MISMATCH`, with the expected value in the error.
   - Every entry goes through the same Phase 3 checks as before: `private.compute_barcode_canonical_key`, legacy alias guard, and in-row (including the primary), existing and in-file duplicates. No new normalization exists. Primary barcode handling and the commit worker are unchanged.
   - The browser parser adds `secondary_barcodes_json` to the known optional columns; old files produce no such key.
3. **Tests:**
   - pgTAP suite 18 (42 assertions): 25 staged rows covering every rule above, the persisted identities, and a database-level export→import round trip with identical identities.
   - Suite 17 now has 65 assertions.
   - Integration: real export → **unchanged file** → real parser, staging, validation and commit (`skip` policy, exactly one creatable row) → identical `(symbology, barcode, canonical_key, is_primary)` sets for CSV and XLSX, plus old-file compatibility and structured errors.
   - E2E: the same round trip through the browser UI (desktop XLSX, mobile CSV), plus the JSON column and the informational notice.
   - The populated upgrade test applies `000140` with identical fingerprints and checks that every stored secondary barcode is exported (none missing, none extra, projection exact).
