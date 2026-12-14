# StockWise — Development Runtime Requirements

## Node.js 24 (required)

StockWise requires **Node.js 24 (LTS)** and **npm 11 or newer**.

| Where                      | Setting                                                   |
| :------------------------- | :-------------------------------------------------------- |
| `.nvmrc`                   | `24` (single source of truth for local use and CI)        |
| `package.json` → `engines` | `node >=24.0.0`, `npm >=11.0.0`                           |
| `.npmrc`                   | `engine-strict=true` — an unsupported Node fails installs |
| `.github/workflows/ci.yml` | `actions/setup-node` with `node-version-file: .nvmrc`     |

**Why Node 24:** `@zxing/library@0.23.0` (the camera barcode decoder) declares `engines.node >= 24.0.0`.
Node 22 is **not** a supported runtime for this dependency set, and the project does not claim it is.

Nothing in this repository installs or replaces Node for you. Switch versions yourself, for example:

```bash
nvm use        # reads .nvmrc (nvm-windows: nvm install 24 && nvm use 24)
node -v        # v24.x
npm ci
```

### Hosting targets

Neither platform is configured from this repository (no `vercel.json` / `netlify.toml`), so set the runtime in the platform:

- **Vercel:** Project Settings → Build and Deployment → Node.js Version → **24.x**.
- **Netlify:** new sites default to Node 24; **existing sites must be switched manually** (set `NODE_VERSION=24`, or rely on `.nvmrc`).
- **Self-hosted:** run the build and the server on Node 24.

Deployment on these platforms has not been exercised from this repository.

## Barcode scanner dependencies

- `@zxing/browser` is pinned to exactly `0.2.1` and `@zxing/library` to exactly `0.23.0` (no `^` / `~`). Upgrade them deliberately and re-run the gates below.
- Both are upstream low-activity/maintenance-mode projects. Every ZXing import is confined to `src/components/barcode/CameraBarcodeReader.tsx` and loaded only through `next/dynamic(..., { ssr: false })`, so the engine can be replaced without touching workflows.
- **Barcode lookup is server-side and exact.** Each scan is resolved in PostgreSQL by `lookupBarcodeAction` → `public.rpc_find_product_barcodes` (unique `canonical_key` index and the raw-payload index). The barcode catalog is never sent to the browser, so lookups are independent of PostgREST's `max_rows`; do not raise `max_rows` to work around lookup problems. Matching is case-sensitive (Code 128 `StockWise01` ≠ `stockwise01`) and there is no case-folding retry. For a uniquely resolved product the action then loads the minimum workflow detail by its id, so the scanned product never has to be among the first 1,000 rows a page loaded. `tests/integration/barcode-lookup-scale.test.ts` seeds more than 1,000 barcodes, products and stock-count rows and proves matches beyond those caps are found. The general catalog pages (Products list and text search, transaction product pickers, the Stock Opname item list) still load at most 1,000 rows; that limit is separate from scanning.
- **`]E0` (AIM) scans are stored at family level** (`symbology = 'EAN_UPC'`, full 13-digit payload) because the identifier cannot say whether the symbol was EAN-13, UPC-A or UPC-E. Add-on identifiers (`]E1`–`]E3`) and `]C1`, `]C2`, `]C4` are rejected, never stripped. See the M4 plan, section 3.1.3.
- **Physical scanner compatibility is NOT VERIFIED.** HID behavior is covered by software keyboard-event simulation and camera behavior by a mocked reader only. Validate on real hardware before relying on it in production.

## Verification gates

```bash
npm run check                         # format, lint, typecheck, unit + integration tests
npm run build
npm audit && npm audit --omit=dev

npm run db:start                      # local Supabase (Docker)
npm run db:reset                      # LOCAL database only — confirm `supabase status` shows no linked project
npm run db:test                       # all pgTAP suites, including 12_barcode_symbology_identity
node scripts/verify-barcode-identity-migration.mjs   # legacy-data + collision migration test (always rolled back)
npm run db:types                      # regenerate src/types/database.ts and review the diff

# NOTE: run the pgTAP suites on a freshly reset database. The integration and E2E tests create the
# single Owner profile, which the pgTAP suites (that create their own owner) assume is absent.
#
# Database-backed integration tests and E2E need local credentials in the environment
# (NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, SUPABASE_SECRET_KEY);
# without them they skip rather than fail. NEXT_PUBLIC_* values are inlined at build time, so
# rebuild with them set before running Playwright.
npx playwright test --workers=1
```

Never run `db:reset` or any migration command against a linked remote or production database.
