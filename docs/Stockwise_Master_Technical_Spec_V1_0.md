# STOCKWISE — Master Technical Specification & AI Agent Handoff

**Dokumen:** Product Requirements, Technical Architecture, dan Implementation Prompt  
**Versi:** 1.0.0 (rancangan)  
**Tanggal:** 13 Desember 2026  
**Status:** Spesifikasi untuk implementasi bertahap; belum merupakan source code atau hasil pengujian.

---

# BAGIAN A — INSTRUKSI UNTUK AI CODING AGENT

## A1. Peran dan tujuan

Bertindak sebagai Senior Software Architect, Senior Full-Stack Engineer, Database Engineer, UI/UX Engineer, dan Application Security Engineer.

Bangun **Stockwise**, aplikasi inventory management self-hosted untuk UMKM Indonesia. Produk akan dijual sebagai digital product berupa source code, dokumentasi, dan tutorial instalasi. Setiap pembeli menjalankan instalasi dan database miliknya sendiri.

Prioritas tertinggi:
1. Akurasi stok dan integritas transaksi.
2. Keamanan database dan autentikasi.
3. Kemudahan penggunaan pemilik UMKM.
4. Kemudahan deployment mandiri.
5. Maintainability, performa, dan dokumentasi.

Jangan membuat ERP atau POS lengkap. Jangan mengarang fitur yang belum diimplementasikan. Jangan menandai pekerjaan selesai hanya karena halaman UI sudah dibuat.

## A2. Cara kerja agent — wajib

Sebelum mengubah repository:
1. Periksa struktur proyek dan semua file yang sudah ada.
2. Periksa versi runtime, framework, dependency, dan konfigurasi.
3. Buat implementation plan berdasarkan milestone dokumen ini.
4. Identifikasi dependency atau konflik teknis sebelum menulis kode.
5. Jangan menghapus atau mengganti file pengguna tanpa alasan yang jelas.

Selama pengembangan:
- Kerjakan satu milestone pada satu waktu.
- Buat perubahan kecil, terukur, dan dapat diuji.
- Setelah setiap milestone, jalankan formatter, lint, typecheck, unit/integration tests terkait, dan build bila relevan.
- Perbaiki error sebelum melanjutkan.
- Laporkan file yang dibuat/diubah, keputusan teknis, perintah yang dijalankan, hasil test, dan pekerjaan tersisa.
- Jangan mengklaim test berhasil jika belum benar-benar dijalankan.
- Jangan meninggalkan placeholder, tombol palsu, mock data di production, atau halaman yang berpura-pura berfungsi.
- Jangan menulis seluruh aplikasi sebagai satu code dump.

Jika requirement bertentangan, prioritaskan urutan berikut: data integrity → security → functional correctness → usability → visual polish. Catat konflik dan usulkan perubahan yang paling aman; jangan diam-diam menebak.

## A3. Keputusan produk yang sudah dikunci

| Area | Keputusan |
|---|---|
| Nama kerja | Stockwise |
| Bentuk produk | Digital product berupa self-hosted source-code template |
| Deployment | Satu usaha per satu instalasi/customer |
| Database | Satu Supabase project milik setiap pembeli |
| Hosting utama | Vercel |
| Hosting alternatif | Netlify |
| Framework | Next.js App Router + TypeScript strict |
| UI | Tailwind CSS + shadcn/ui + Lucide React |
| Database/Auth/Storage | Supabase PostgreSQL, Supabase Auth, Supabase Storage |
| Validation | Zod |
| Forms | React Hook Form |
| Internationalization | next-intl atau pendekatan setara yang kompatibel dengan versi Next.js terpilih |
| Testing | Vitest, Playwright, pgTAP/Supabase database tests |
| User V1 | Satu Owner/Admin; tidak ada Staff/Manager/Viewer |
| Language | Indonesia dan English; default Indonesia |
| Timezone default | Asia/Jakarta |
| Design | Professional minimalis, light mode sebagai default |
| Platform | Responsive web + installable PWA |
| Offline | Halaman offline dan cache aset statis; tidak ada mutasi stok offline |

**Tidak ada centralized SaaS, shared tenant database, atau biaya hosting yang ditanggung pembuat template.** Setiap pembeli bertanggung jawab atas akun dan biaya layanan hosting/database miliknya.

## A4. Target bisnis

- Warung sembako.
- Minimarket.
- Retail store.
- Toko umum.
- Restoran/café kecil yang mengelola bahan sebagai item inventory biasa.

Preset bisnis hanya mengubah konfigurasi awal. Semuanya menggunakan inventory engine yang sama.

---

# BAGIAN B — RUANG LINGKUP PRODUK

## B1. Fitur inti V1

1. Dashboard.
2. Product management.
3. Category management.
4. Units dan product-specific unit conversion.
5. Supplier management.
6. Stock In.
7. Stock Out.
8. Stock Adjustment.
9. Stock Opname.
10. Stock Movement History.
11. Current Stock, Low Stock, Out of Stock, Expiry, dan Inventory Valuation reports.
12. Admin authentication.
13. Business settings.
14. Feature Management.

## B2. Modul pilihan yang wajib tersedia pada V1

- Barcode Scanner: dukung scanner USB/Bluetooth yang bertindak sebagai keyboard dan camera scanning jika browser/perangkat mendukung.
- Expiry Tracking: batch-level expiry, peringatan, dan FEFO.
- Import/Export: CSV dan XLSX.
- Backup/Restore: application data backup dan restore terkontrol.
- PWA: installable app, manifest, service worker, offline fallback.

### Barcode
Minimal dukung barcode retail yang lazim: EAN-13, EAN-8, UPC-A, UPC-E, dan Code 128. Simpan barcode sebagai TEXT agar leading zero tidak hilang. Camera scanning hanya berjalan pada secure context/HTTPS dan setelah izin kamera diberikan. Selalu sediakan input manual dan keyboard-wedge fallback.

### Expiry
- Expiry disimpan per batch, bukan hanya di produk.
- Produk yang `tracks_expiry = true` wajib memasukkan batch dan expiry date ketika menerima stok.
- Stock Out untuk barang expiry memakai FEFO.
- Batch kedaluwarsa tidak boleh keluar melalui jalur penjualan/pengeluaran normal.
- Pengeluaran untuk barang expired harus memakai reason khusus `expired` dan tetap dicatat di ledger.
- Stok expired tidak otomatis dihapus.
- Nonaktifkan fitur expiry hanya jika tidak ada stok positif yang masih membutuhkan pelacakan batch.

### PWA
- Installable manifest, icon 192/512, standalone display, service worker, offline fallback.
- Hanya cache static assets yang aman.
- Jangan cache saldo stok, data transaksi, session, file backup, atau halaman bisnis privat.
- Tidak ada transaksi stok offline/sinkronisasi otomatis pada V1.

## B3. Future modules — jangan implementasikan pada V1

- Purchase Order / Purchase Management lengkap.
- Sales Management dan POS.
- Customer Management.
- Multi-user / staff roles.
- Multi-warehouse transfers.
- Product variants lanjutan.
- Recipe/ingredient deduction otomatis.
- Accounting dan laporan laba rugi.
- Offline transaction sync.
- Advanced analytics/prediction.

Fitur future boleh ditampilkan sebagai Coming Soon, tetapi tidak boleh diaktifkan atau dipresentasikan seolah sudah berfungsi.

---

# BAGIAN C — TEKNOLOGI DAN ARSITEKTUR APLIKASI

## C1. Stack

Gunakan versi stable yang kompatibel dan pin versi dependency melalui lockfile. Jangan mengejar versi terbaru tanpa memeriksa kompatibilitas deployment.

- Next.js App Router (versi stable yang didukung Vercel dan Netlify saat implementasi).
- TypeScript strict mode.
- React.
- Tailwind CSS.
- shadcn/ui.
- Lucide React.
- Supabase JS dan `@supabase/ssr`.
- PostgreSQL.
- Zod.
- React Hook Form.
- next-intl.
- Recharts untuk chart bila dibutuhkan.
- TanStack Table hanya jika benar-benar diperlukan.
- Vitest, Playwright, pgTAP/Supabase CLI database tests.

Hindari dependency berlebihan. Pilih library spreadsheet dan ZIP setelah melakukan prototipe kecil untuk memastikan keamanan, streaming/chunk support, bundle size, dan kompatibilitas browser.

## C2. Architecture layers

Gunakan feature-based modular architecture dengan pemisahan:
1. Presentation: pages, layout, components, forms, tables.
2. Application: server actions, use cases, authorization, request validation.
3. Domain/business logic: inventory rules, FEFO, average cost, unit conversion, feature dependencies.
4. Data access: Supabase queries, repositories, RPC clients.
5. Database: PostgreSQL tables, RLS, constraints, triggers, functions.

Server Components menjadi default. Gunakan Client Components hanya untuk interaksi yang membutuhkan browser state.

Jangan menghitung atau mengubah saldo stok dari UI. UI mengirim command yang divalidasi; database transaction engine menjadi otoritas mutasi stok.

## C3. Routing

Gunakan locale route:
- `/id/login`, `/en/login`
- `/id/dashboard`, `/en/dashboard`
- `/id/products`, `/en/products`
- `/id/categories`, `/en/categories`
- `/id/stock-in`, `/en/stock-in`
- `/id/stock-out`, `/en/stock-out`
- `/id/adjustments`, `/en/adjustments`
- `/id/stock-opname`, `/en/stock-opname`
- `/id/stock-history`, `/en/stock-history`
- `/id/suppliers`, `/en/suppliers`
- `/id/reports`, `/en/reports`
- `/id/settings`, `/en/settings`

Gunakan file `proxy.ts` jika versi Next.js yang dikunci mengadopsi Proxy convention; jika versi yang digunakan masih memakai convention middleware, ikuti dokumentasi versi tersebut. Jangan membuat keduanya tanpa kebutuhan.

## C4. Supabase clients

Pisahkan:
- Browser client untuk interaksi browser yang aman.
- Server client yang meneruskan session user dan menjalankan query/RPC atas identitas admin.
- Admin/secret client hanya untuk script bootstrap lokal atau operasi administrasi khusus yang benar-benar memerlukannya.

Jangan gunakan secret/service key pada request aplikasi normal. Jangan pernah mengekspos secret key dalam `NEXT_PUBLIC_*` atau browser bundle.

Environment variables utama:
```env
NEXT_PUBLIC_SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=
```
Bootstrap lokal saja:
```env
SUPABASE_SECRET_KEY=
```
Sediakan `.env.example` tanpa credential nyata. Masukkan `.env.local` dan file credential sementara ke `.gitignore`.

## C5. Folder structure

Gunakan struktur yang jelas, dapat berkembang, dan tidak berlebihan:
```text
src/
  app/
    [locale]/
      (auth)/
      (setup)/
      (app)/
        dashboard/
        products/
        categories/
        stock-in/
        stock-out/
        adjustments/
        stock-opname/
        stock-history/
        suppliers/
        reports/
        settings/
    api/
      imports/
      exports/
      backups/
  components/
    ui/
    layout/
    navigation/
    shared/
  features/
    auth/ dashboard/ products/ categories/ inventory/
    stock-opname/ suppliers/ barcode/ expiry/ reports/
    imports/ exports/ backups/ feature-management/ settings/
  lib/
    supabase/ security/ validations/ i18n/ utils/ constants/
  config/
  types/
messages/
  id.json
  en.json
supabase/
  migrations/
  tests/
  seed.sql
tests/
  unit/
  integration/
  e2e/
docs/
```

Setiap feature memisahkan komponen, schema validation, service/use cases, types, dan data access jika kompleksitasnya memerlukan. Hindari file raksasa dan duplikasi business logic.

---

# BAGIAN D — DATABASE FINAL

## D1. Prinsip data

- Satu instalasi = satu bisnis dan satu Owner/Admin.
- Tidak perlu `tenant_id` untuk multi-tenancy pada V1.
- UUID primary keys.
- `timestamptz` untuk timestamps.
- `date` untuk tanggal bisnis seperti expiry.
- `numeric`, bukan float, untuk quantity dan monetary values.
- Semua stok memakai satuan dasar produk.
- Immutable stock movement ledger adalah sumber kebenaran mutasi.
- `inventory_balances` dan `batch_inventory_balances` merupakan materialized/current balance records yang wajib dapat direkonsiliasi terhadap ledger.
- Produk ber-expiry mempunyai saldo per batch.

## D2. Final 26 tables

**Identity & configuration (3)**
1. `profiles`
2. `business_settings`
3. `feature_flags`

**Product management (6)**
4. `categories`
5. `units`
6. `products`
7. `product_barcodes`
8. `product_unit_conversions`
9. `suppliers`

**Inventory engine (8)**
10. `locations`
11. `stock_batches`
12. `inventory_transactions`
13. `inventory_transaction_items`
14. `inventory_transaction_item_allocations`
15. `stock_movements`
16. `inventory_balances`
17. `batch_inventory_balances`

**Stock opname (2)**
18. `stock_counts`
19. `stock_count_items`

**Import, backup, audit (4)**
20. `import_jobs`
21. `import_job_rows`
22. `backup_history`
23. `audit_logs`

**Restore management (2)**
24. `restore_sessions`
25. `restore_staging_records`

**System operations (1)**
26. `system_operations`

Internal staging/operation tables should live in a non-exposed schema where appropriate. Publicly exposed business tables must use RLS. `private` schema must not be exposed through PostgREST.

## D3. Table responsibilities and key fields

### `profiles`
- `user_id UUID PK FK auth.users(id)`
- `full_name TEXT NOT NULL`
- `role TEXT NOT NULL CHECK role = 'owner'`
- `preferred_language TEXT NOT NULL DEFAULT 'id' CHECK IN ('id','en')`
- created/updated timestamps
- Exactly one Owner profile per installation.

### `business_settings`
- Single-row key `id SMALLINT PRIMARY KEY CHECK (id = 1)`
- business_name, business_type, address, phone, email, logo_path
- `currency_code CHAR(3)` default IDR; validate supported ISO currency code
- timezone default `Asia/Jakarta`
- onboarding completion state/timestamp
- created/updated timestamps

### `feature_flags`
- `feature_key TEXT PK`
- `enabled BOOLEAN`
- `config JSONB`
- updated_at, updated_by
- Allowed V1 keys only: `barcode_scanner`, `expiry_tracking`, `import_export`, `backup_restore`.
- PWA and Core Inventory are always on and are not user-toggleable.

### `categories`
- id UUID PK, name, description, nullable parent_id, is_active, timestamps.
- Prevent self-parent and category cycles. Keep hierarchy simple in V1.

### `units`
- id UUID PK, name, unique code, symbol, `dimension` (count/mass/volume/length/area/other), allows_decimal, is_active, created_at.
- Seed sensible defaults: pcs, box, carton, kg, gram, liter, ml, pack.

### `products`
- id UUID PK, SKU (case-insensitive unique), name, description
- nullable category_id FK; required base_unit_id FK
- purchase_price and selling_price NUMERIC defaults 0; these are reference values only in V1, not the inventory valuation source
- min_stock_level NUMERIC(18,4) default 0
- tracks_expiry BOOLEAN default false
- image_path, is_active, archived_at, timestamps
- Do not physically delete products with history.

### `product_barcodes`
- id, product_id FK, barcode TEXT unique, is_primary, created_at
- Partial unique index: one primary barcode per product.
- Preserve leading zero; barcode is text.

### `product_unit_conversions`
- id, product_id, unit_id/from_unit_id, conversion_factor NUMERIC(18,6) > 0, created_at
- Factor expresses entered unit quantity to product base unit.
- Enforce compatible unit dimensions and unique product+alternate unit.
- Base unit conversion is implicit factor 1.
- Store conversion factor snapshot on every transaction item.

### `suppliers`
- id, name, contact_person, phone, email, address, notes, is_active, timestamps.
- Archive/deactivate rather than delete supplier with history.

### `locations`
- id, name, unique code, address, is_default, is_active, created_at.
- Seed exactly one default location `Gudang Utama`.
- Multi-warehouse UI and transfers are out of scope. Do not allow extra active location through normal V1 UI.

### `stock_batches`
- id, product_id FK, batch_number, manufactured_date nullable, expiry_date nullable, supplier_id nullable, received_at, created_at
- Unique `(product_id, batch_number)`.
- For products with `tracks_expiry=true`, expiry_date and batch number are mandatory on stock receipt. Enforce in the transaction function/trigger because this crosses tables.
- Batch belongs to a product, not to a storage location; quantity per location is tracked in batch balances.

### `inventory_transactions`
- id UUID PK, unique transaction_number
- transaction_type: `opening_stock`, `stock_in`, `stock_out`, `adjustment`, `stock_count_adjustment`, `reversal`
- supplier_id nullable, reference_number, reason_code, notes
- created_by, posted_by, posted_at
- `idempotency_key UUID UNIQUE`, `request_hash TEXT`
- `reversal_of_transaction_id UUID UNIQUE NULL` references original transaction
- Normal V1 stock transaction is created and posted atomically; do not implement a draft state for ordinary Stock In/Out/Adjustment.
- Posted transactions are immutable. Reversal creates a new opposite transaction.
- Do not allow user backdating in V1; use server posting timestamp and business timezone date for reports. This avoids mismatch between posting chronology and historical balances.

### `inventory_transaction_items`
- id, transaction_id, product_id, location_id
- entered_quantity NUMERIC(18,4) positive
- entered_unit_id, conversion_factor_snapshot NUMERIC(18,6) positive
- base_quantity NUMERIC(18,4) positive
- movement_direction SMALLINT in (-1,1)
- unit_cost NUMERIC(18,4) as appropriate
- notes, created_at
- Do not put a single `batch_id` here: one item may allocate across multiple batches.

### `inventory_transaction_item_allocations`
- id, transaction_item_id FK
- `batch_id` nullable FK; NULL only for non-expiry-tracked product allocation
- allocated_quantity NUMERIC(18,4) positive
- created_at
- Sum of allocations must equal the parent transaction item's base_quantity.
- For a tracked-expiry product, every allocation requires a batch.
- Use unique indexes for one allocation per `(transaction_item_id,batch_id)` and one null-batch allocation per item.

### `stock_movements`
- id, unique allocation_id FK to transaction item allocation
- product_id, location_id, batch_id nullable
- quantity_delta NUMERIC(18,4) not zero; signed value
- unit_cost_snapshot NUMERIC(18,4)
- value_delta NUMERIC(20,4), signed
- created_at
- One movement per allocation. Movement is append-only. No normal UPDATE/DELETE.

### `inventory_balances`
- composite PK `(product_id, location_id)`
- quantity_on_hand NUMERIC(18,4) >= 0
- average_unit_cost NUMERIC(18,4) >= 0
- total_value NUMERIC(20,4) >= 0
- version BIGINT default 0
- updated_at
- For non-expiry products, this is the primary balance record. For expiry products it must equal sum of batch balances.

### `batch_inventory_balances`
- composite PK `(product_id, location_id, batch_id)`
- quantity_on_hand NUMERIC(18,4) >= 0
- version BIGINT default 0, updated_at
- Used only for products with expiry tracking.

### `stock_counts`
- id, count_number unique, location_id, status (`draft`,`counting`,`posted`,`cancelled`), notes, started_at, completed_at, created_by, posted_by, posted_transaction_id, created_at.
- Stock count session captures system balance snapshot and version.

### `stock_count_items`
- id, stock_count_id, product_id, nullable batch_id
- system_quantity_snapshot, counted_quantity, variance_quantity NUMERIC(18,4)
- `balance_version_snapshot BIGINT`
- notes, counted_at
- One row per product for non-batch product, and one row per product+batch for expiry-tracked product.
- If balance version changed after snapshot, affected item must be recounted before posting.

### `import_jobs`
- id, import_type (`products`,`opening_stock`,`categories` if supported), file_format, original_filename, private storage path, status, duplicate_policy, counts, error_summary JSONB, idempotency_key, created_by, timestamps, expires_at.

### `import_job_rows`
- id, import_job_id, row_number, raw_payload JSONB, normalized_payload JSONB, validation_status, error_messages JSONB, created_product_id nullable, processed_at, created_at.
- Internal/staging data; no direct client writes.

### `backup_history`
- id, action_type (`backup`,`restore`), filename, backup_version, schema_version, file_format, checksum_sha256, record_counts JSONB, file_size_bytes, storage_path, status, created_by, created_at, completed_at, expires_at, error_message.
- Metadata only; not the backup file itself.

### `audit_logs`
- id, actor_id FK profiles, action, entity_type, entity_id nullable, details JSONB, created_at.
- Append-only. Never record password, token, secret, or sensitive credential.

### `restore_sessions`
- id, source owner metadata, backup format/schema/app versions, status, validation summary, created_by, timestamps, expiry, operation token.

### `restore_staging_records`
- id, restore_session_id, source_table, source_record_key, payload JSONB, validation_status, error_messages, created_at.
- Internal staging only; chunk writes; not a business source of truth.

### `system_operations`
- Persistent singleton/guard state for backup/restore maintenance: operation_id, operation_type, state, owner_id, fencing_token, lease_expires_at, heartbeat_at, started_at, error/recovery metadata.
- Keep internal and inaccessible directly from browser.

## D4. Important indexes and constraints

- Case-insensitive unique SKU.
- Unique barcode.
- One primary barcode per product.
- Unique category/unit identifiers as needed.
- Unique product+batch number.
- Positive conversion factor.
- Positive transaction line quantities.
- Signed movement quantity cannot be zero.
- No negative balance.
- Unique transaction idempotency key.
- Unique reversal reference.
- Unique transaction number and count number.
- Index stock movements by `(product_id, created_at, id)` and `(location_id, created_at)`.
- Index batch expiry date and product.
- Index foreign keys used in lookup and joins.
- Category tree must not allow cycles.

## D5. Inventory invariants

For every product and location:
- `inventory_balances.quantity_on_hand = SUM(stock_movements.quantity_delta)`.
- For tracked-expiry products, aggregate balance equals sum of `batch_inventory_balances`.
- For each batch, batch balance equals sum of movements for that product/location/batch.
- For every transaction item, sum of allocation quantities equals base quantity.
- Every allocation has exactly one stock movement after posting.
- Every posted movement belongs to a posted transaction.
- Reconciliation must also check average cost and total value, not quantity alone.

## D6. Weighted average cost

Maintain moving weighted average cost per product/location.
- Incoming stock: `new_average = (old_qty * old_average + incoming_qty * incoming_unit_cost) / (old_qty + incoming_qty)`.
- Stock Out: cost at current average cost; average remains unchanged unless resulting quantity is zero.
- Positive adjustment without reliable source cost: use existing average cost; if there is no existing cost, require explicit cost input.
- Negative adjustment: use current average cost.
- Reversal: reverse using original transaction's cost snapshots and original batch allocations; reject if reversal would make stock negative.
- When quantity reaches zero, total value and average cost follow one documented deterministic zero-balance policy.
- Use `NUMERIC` and a documented rounding rule; never JavaScript floating-point arithmetic for authoritative monetary calculations.

## D7. Date policy

V1 transactions are posted in real time; no user-selectable historical backdating. Store `posted_at` as `timestamptz`; show/group dates in the business timezone. Expiry date is `DATE` and compared using the business-local date. This keeps movement ordering, current balances, and report periods consistent.

---

# BAGIAN E — SECURITY & TRANSACTION ENGINE

## E1. Authentication

- Supabase Auth email/password.
- Public signup disabled.
- One Owner profile only.
- Bootstrap script runs locally and creates first Auth user/profile through Supabase Admin API.
- Secret key is read from local environment only, never shipped to browser or deployed application environment.
- Password reset through Supabase email flow; production SMTP must be configured by customer.
- Every protected page, Server Action, Route Handler, and RPC validates authentication and Owner status.
- Proxy/middleware is not the only authorization layer.

## E2. RLS and grants

- Enable RLS on every exposed business table.
- No anonymous access to business records.
- `private.is_owner()` helper checks `auth.uid()` against `profiles`.
- Put internal helpers in non-exposed `private` schema.
- `search_path = ''` and fully qualify every relation in SECURITY DEFINER functions.
- Prefer SECURITY INVOKER. Use SECURITY DEFINER only for carefully reviewed operations that require privileged table mutation.
- Revoke EXECUTE from PUBLIC and anon; grant only to authenticated roles that need the RPC.
- Revoke direct mutation privileges on ledger and balance tables from authenticated users.
- Direct CRUD on master tables only where specifically allowed; sensitive edits go through Server Actions/approved RPCs.
- Use explicit grants in addition to RLS; RLS alone is not an authorization model.
- Do not expose `private` schema through PostgREST.

## E3. Storage security

Buckets:
- `product-images` — private.
- `business-assets` — private.
- `stockwise-temp` — private, short-lived temporary import/export/restore objects.

Use `storage.objects` RLS policies for Owner. Do not make business images/backups public. Create short-lived signed URLs after verifying Owner. Restrict content type and size. Clean temporary objects according to retention policy.

## E4. Database RPC contract

Business mutations are authorized database functions. At minimum:
- `rpc_create_and_post_inventory_transaction`
- `rpc_post_stock_count`
- `rpc_reverse_inventory_transaction`
- `rpc_set_feature_enabled`
- `rpc_reconcile_inventory_balance`
- Import staging/commit functions
- Restore session/staging/validation/commit functions
- Maintenance acquire/heartbeat/release/recovery functions

Every privileged RPC checks `auth.uid()` and Owner profile itself. Do not trust actor_id, role, feature state, or quantities sent by client without server-side/database validation. Function names and signatures are subject to migration design but must be documented and tested.

## E5. Atomicity and concurrency

- A complete stock mutation is one PostgreSQL transaction.
- Create missing balance rows safely before locking (`INSERT ... ON CONFLICT DO NOTHING` then `SELECT ... FOR UPDATE`).
- Lock all affected balance rows in deterministic order to reduce deadlocks.
- Re-read current quantities after lock; validate negative-stock rule.
- Insert transaction header/items/allocations/movements and update balances atomically.
- Roll back everything on any error.
- Use idempotency key + payload hash; retry with same key and same payload returns prior result; same key with different payload is rejected.
- Enforce feature flags within RPC, not only UI.
- Never permit direct client updates to balances or movements.

## E6. FEFO

- Select batches with positive balance and valid expiry.
- Sort earliest expiry first; deterministic tie-break by batch received time and batch ID.
- Lock batch balance rows before allocation.
- Exclude expired batches for normal sale/stock-out reasons.
- `expired` disposal reason may allocate expired batches.
- If eligible quantity is insufficient, reject entire transaction.

## E7. Stock opname concurrency

- Capture quantity and balance version at count start/snapshot.
- Count per batch for tracked-expiry products.
- At posting, lock relevant balances and compare version snapshots.
- If a relevant version changed, reject posting and ask admin to recount affected items.
- If versions match, calculate variance and create adjustment transaction/movements atomically.

## E8. Immutable history and reversal

- Posted transactions are immutable.
- Stock movements and audit logs are append-only through application permissions.
- Draft stock count can be edited; posted count cannot.
- Correct posted transaction using a new reversal transaction.
- V1 supports full reversal only.
- Reversal reuses original cost and batch allocations; reject if resulting balances would be negative.

## E9. Maintenance lock for backup/restore

Do not hold a transaction-level advisory lock across HTTP requests; it ends with its PostgreSQL transaction.

Use a persistent maintenance state plus transaction-scoped advisory locks:
1. Normal mutating RPCs acquire a shared transaction advisory lock and check that no active maintenance operation exists.
2. Backup/restore transition acquires an exclusive transaction advisory lock, waiting for in-flight mutators to finish.
3. It writes a persistent operation state with unique operation ID and fencing token.
4. After transition transaction commits, new mutators acquire the shared lock, see active maintenance, and reject.
5. Reads remain allowed.
6. Backup worker/browser orchestrator heartbeats the lease and verifies fencing token for every stage.
7. If lease expires or process fails, do not automatically allow writes without checking operation state. Enter recovery-required state and provide Owner-controlled recovery that invalidates the old fencing token.
8. Release maintenance only after archive/restore verification and completion.

All business mutations, master-data changes, import commits, feature changes, and storage writes that affect the backup snapshot must honor maintenance state. Define exactly which operations are blocked.

---

# BAGIAN F — BUSINESS WORKFLOWS

## F1. Onboarding

Five steps:
1. Business profile and business type.
2. Preferences: language, currency, timezone.
3. Inventory setup: default unit and one `Gudang Utama` location.
4. Business preset and optional feature toggles.
5. Review and complete.

Persist partial setup and allow resume. Do not create placeholder business name. Seed units, default location, and available feature flags. One admin profile is created by bootstrap.

Presets: grocery, minimarket, retail, restaurant/cafe, other. Presets only enable available V1 modules; they do not claim to implement POS, recipe, purchase orders, or multi-warehouse.

## F2. Product creation

Fields: name, unique SKU (generated if user asks), category, base unit, barcode(s), description, purchase reference price, selling reference price, minimum stock, image, tracks_expiry. New product always has zero stock. Price fields are informational in V1; actual Stock In unit cost is entered per transaction.

Do not let product editing overwrite quantity. Product archive retains history. Base unit cannot change after inventory history exists unless a dedicated, audited conversion migration is designed.

## F3. Opening stock

Initial stock is a separate `opening_stock` transaction. It is not a direct balance write. Prevent accidental duplicate opening stock for the same product/location. For expiry products, opening stock must be allocated by batch.

## F4. Stock In

- Select products, quantities, input units, unit cost per base unit or a clearly labelled entered-unit cost with correct conversion.
- Optional supplier/reference/notes.
- Batch and expiry required for tracked products.
- Preview base-unit conversion and total cost.
- Confirm once; create posted transaction atomically.

## F5. Stock Out

- Select products, quantities, units, reason, optional reference/notes.
- Validate available quantity.
- Apply FEFO where required.
- Show batch allocation preview.
- Reject negative stock and expired items in ordinary sale path.

Reason codes: `sale`, `internal_usage`, `damaged`, `expired`, `lost`, `other`. `sale` is a basic reason only; V1 does not provide POS, revenue accounting, or sales invoices.

## F6. Adjustment

- Positive/negative correction with mandatory reason and note.
- Show before/change/after.
- Route through transaction engine and ledger.
- Never directly edit balance.

## F7. Stock Opname

- Create count session for default location.
- Select products; capture balance and version snapshots.
- Record physical quantities; batch-level for expiry products.
- Show variances.
- Recheck changed snapshots.
- Post once, generating adjustment transaction and movement records.

## F8. Stock monitoring

Status rules:
- Out of Stock: quantity = 0.
- Low Stock: quantity > 0 and quantity <= minimum threshold.
- In Stock: quantity > minimum threshold.
- Archived products excluded from active-product counts but their balances/history remain visible in appropriate historical views.

Expiry warnings default: 30, 14, 7, and 1 day. In-app dashboard/list warnings only in V1; no email, WhatsApp, or push reminder system unless separately added.

## F9. Dashboard and reporting

Dashboard cards: active product count, total stock overview (do not sum heterogeneous units into a misleading number), low stock count, out-of-stock count, inventory value, expiry alerts, stock movement chart, recent transactions, top moving products.

Inventory valuation uses weighted average cost, not selling price. It is an inventory estimate, not profit/loss or a full accounting report.

Reports: Current Stock, Low Stock, Out of Stock, Stock Movement, Stock In, Stock Out, Inventory Valuation, Expiry, Stock Opname.

Use `posted_at` as chronological source and business timezone for display. Do not allow backdating in V1. Report calculations must use the same source/query rules as dashboard.

## F10. Product lifecycle

- Active product may be used in normal transactions.
- Archive hides it from new normal product selection; historical balances and transactions remain.
- If archived product has stock, it remains visible in stock reports and requires controlled disposal/adjustment.
- SKU is never recycled.
- Unarchive is allowed for Owner.

---

# BAGIAN G — UI/UX REQUIREMENTS

## G1. Design direction

Professional Minimalist: clean, calm, functional, accessible.

Palette:
- Navy `#0F172A`
- Primary blue `#2563EB`
- Background `#F8FAFC`
- Surface `#FFFFFF`
- Success `#16A34A`
- Warning `#D97706`
- Danger `#DC2626`
- Info `#2563EB`

Inter or modern system sans-serif. Light mode default. Avoid excessive gradients, glassmorphism, decoration, heavy shadow, and unnecessary animation.

## G2. Layout

Desktop:
- Collapsible sidebar about 248px.
- Header about 64px.
- Main content fluid, sensible max width.
- Full data tables and contextual actions.

Mobile:
- Responsive drawer/compact navigation.
- Primary navigation: Dashboard, Products, Transactions, More.
- Touch-friendly actions.
- Responsive table cards or horizontal table only when appropriate.
- Stock In/Out easy to reach with one hand.

Target screens: mobile 360px+, tablet, desktop 1024px+. No horizontal overflow on normal pages.

## G3. Pages

- Login and forgot password.
- First-time setup wizard.
- Dashboard.
- Products list/detail/create/edit/archive.
- Categories.
- Stock In.
- Stock Out.
- Adjustments.
- Stock Opname list/detail/counting/review.
- Stock History.
- Suppliers list/detail.
- Reports.
- Settings: Business Profile, Preferences, Feature Management, Inventory Settings, Account, Backup & Restore.

## G4. Reusable components

AppSidebar, AppHeader, MobileNavigation, PageHeader, StatCard, DataTable, SearchInput, FilterPopover, StatusBadge, ConfirmDialog, FormField, EmptyState, LoadingState, ErrorState, Toast, DateRangePicker, BarcodeScannerDialog, FileUpload, LanguageSwitcher.

Every interactive control must perform its advertised action.

## G5. UI states

Every major page must implement loading, empty, error, success, and disabled states. Error messages must be useful and must not expose SQL, stack traces, credentials, or server secrets.

## G6. Accessibility

- Semantic HTML.
- Labels on every input.
- Keyboard-operable dialogs and controls.
- Visible focus state.
- WCAG AA contrast target.
- Do not use color as the only status cue.
- Respect reduced-motion preference.

## G7. Internationalization

- `messages/id.json` and `messages/en.json`.
- Every visible label, validation error, notification, empty/error message uses translation keys.
- No hardcoded mixed-language UI.
- Use `Intl.NumberFormat` and `Intl.DateTimeFormat`.
- Persist user language preference.

---

# BAGIAN H — IMPORT, EXPORT, BACKUP, RESTORE

## H1. Import formats and templates

Support `.csv` and `.xlsx` only. Reject `.xls`, `.xlsm`, macro-enabled, malformed, and unsupported files.

Product template columns:
- `product_name` required
- `sku` required
- `barcode` optional
- `category` optional but must map to existing category in V1
- `description` optional
- `base_unit` required
- `purchase_price` optional/default 0
- `selling_price` optional/default 0
- `minimum_stock` required/default 0
- `tracks_expiry` required boolean

Opening stock template:
- `sku` required
- `quantity` positive
- `unit` required
- `unit_cost` required for opening stock
- `batch_number` and `expiry_date` required for expiry-tracked products
- manufactured date optional

Product import does not automatically update existing products. Duplicate SKU/barcode rows are rejected. No silent overwrite. Category must match an existing category in V1 unless a separate explicit category creation workflow is implemented.

## H2. Import processing

- Validate extension, MIME/signature, size, row count, headers, cell types, formulas, and values.
- Parse/preview before confirmation.
- Persist per-row staging and errors.
- Server/database revalidates all fields; client preview is not trusted.
- Process in bounded chunks with idempotent row/job tracking.
- Retries must not duplicate products or opening stock.
- Valid rows may proceed while invalid rows are reported, but the UI must clearly state partial success.
- Opening stock import must create opening stock transactions/allocations/movements, never write balances directly.
- Download error report.

## H3. Export

Support CSV and XLSX for products, current stock, movements, Stock In, Stock Out, expiry, stock opname, and import errors.

- Respect page filters and authenticated Owner.
- Limit normal export volume; provisional 10,000 rows per export job.
- CSV formula injection mitigation for untrusted text beginning with formula-trigger characters.
- XLSX strings must be written as strings, not formulas; validated numeric/date cells retain correct data types.
- Large exports use paged queries and bounded generation; do not load unlimited rows into memory.

## H4. Application backup format

Application backup is not a full Supabase/platform backup.

Format: ZIP with `manifest.json`, JSONL data files, and required image assets.

Include:
- business settings
- feature flags
- categories
- units
- products
- barcodes
- unit conversions
- suppliers
- locations
- stock batches
- inventory transactions/items/allocations
- stock movements
- stock counts/items
- audit logs
- relevant completed import history if required
- product/business assets

Exclude:
- Auth passwords/credentials
- session tokens
- Supabase keys/secrets
- restore staging
- import staging
- system operation state
- derived inventory balances (rebuild from ledger)
- backup history (retain locally, do not import old backup history)

Manifest includes format version, app version, schema version, timestamp, source Owner metadata, per-file record counts, sizes, and SHA-256 checksums. Checksum detects corruption/tampering relative to manifest; it is not a digital signature proving origin.

## H5. Restore

- Full Application Restore only in V1; no ambiguous merge.
- Validate archive, manifest, checksums, schema/app versions, sizes, paths, record types, and foreign keys before touching live records.
- Map source Owner UUID references to the currently authenticated Owner; preserve current Auth account and credentials.
- Stage data in chunks.
- Acquire maintenance state before final replacement.
- Create a safety backup of current state while mutations are blocked.
- Replace business records in foreign-key-safe order in an atomic database commit.
- Rebuild balances from stock movements and verify aggregate/batch quantities and average costs.
- Record restore audit event and history.
- On any failure, roll back all replacement changes and leave current data intact.
- Incompatible/newer backup version must be rejected before live data is altered.

## H6. Storage and bounded limits

Use private Supabase Storage buckets:
- `product-images`
- `business-assets`
- `stockwise-temp`

Use RLS on `storage.objects`, signed URLs with short expiry, and TUS resumable upload for files above the standard-upload recommendation threshold. Never expose secret key to browser.

Provisional V1 caps to validate in real Vercel and Netlify tests:
- Import file: 10 MB, up to 10,000 rows.
- Normal export: 10,000 rows.
- Application backup: 25 MB compressed, 100 MB expanded.
- Individual product/business image: 5 MB.

These are product-defined caps, not platform guarantees. Direct Storage upload should bypass serverless function request-body limits. For data beyond supported application-backup caps, document full database backup/recovery through Supabase tooling and an explicit tested procedure.

## H7. Full database backup

Document Supabase CLI/database-level backup separately. Clearly explain database backups do not necessarily include Storage binary objects or every managed-platform configuration. Customers must also protect Storage assets and project configuration. Plan-specific platform backup availability can change; verify the current Supabase plan documentation at time of sale.

## H8. Hosting-safe file processing orchestration

Do not send large CSV/XLSX/ZIP files as request bodies through Vercel or Netlify functions. Use this V1 orchestration:

**Import**
1. Server verifies Owner and creates a short-lived signed upload URL for a random path in `stockwise-temp`.
2. Browser uploads the source file directly to Supabase Storage. Use resumable/TUS upload when appropriate.
3. Browser parses and previews the supported CSV/XLSX file with a bounded parser.
4. Normalized rows are sent to a staging RPC in small chunks (target below 1 MB payload per call).
5. Database validates each row again; client validation is never trusted.
6. User confirms; server processes bounded idempotent chunks and records per-row status.
7. Temporary source file and staging rows are cleaned up according to retention policy.

**Application backup**
1. Owner requests backup and acquires persistent maintenance state.
2. While business writes are blocked, browser reads approved tables through authenticated paginated queries/RPCs in a deterministic order.
3. Product/business assets are downloaded through private Storage authorization.
4. Browser creates a bounded ZIP using a streaming-capable implementation selected and tested during development.
5. Archive is uploaded to private temporary Storage using resumable upload if necessary, checksums and record counts are verified, then a short-lived signed download is provided.
6. Release maintenance state only after the archive is verified.
7. If browser/process fails, leave a recovery-required operation rather than silently permitting writes against an unknown snapshot.

**Restore**
1. Upload archive directly to private Storage using a signed/resumable upload path.
2. Validate archive and stage records in small authenticated chunks. Staging must not alter live business records.
3. Before commit, acquire persistent maintenance state and verify the fencing token.
4. Create and verify a safety backup of current data while mutation is blocked.
5. Run one bounded database commit transaction to replace business records, remap Owner references, rebuild balances, and verify invariants.
6. If the final transaction fails, PostgreSQL rollback leaves live business records unchanged.
7. Release maintenance state after successful verification.

Use private buckets and RLS policies for every temporary object. A signed URL is time-limited access, not a public bucket. Remove expired temporary files. Do not rely on serverless function memory for a complete archive.

---

# BAGIAN I — DEPLOYMENT & DIGITAL PRODUCT PACKAGING

## I1. Customer accounts

Customer needs their own:
- GitHub account.
- Supabase project.
- Vercel OR Netlify account.
- Optional custom domain.
- Production SMTP provider for password recovery emails.

The product must not depend on creator-owned hosting, database, API credentials, or secrets.

## I2. Distribution

Primary: ZIP product package delivered after purchase. Optional private GitHub template repository for customers with repository access. Do not use a public source repository as the default commercial distribution mechanism.

Package:
```text
Stockwise-UMKM-Inventory-v1.0.0/
  source-code/
  documentation/
  templates/
  videos/VIDEO-INDEX.md
  LICENSE.txt
  CHANGELOG.md
  VERSION.txt
```

Do not include real `.env`, secret keys, live customer data, or developer credentials.

## I3. Bootstrap

Provide documented local command such as `npm run admin:bootstrap`.
- Prompt for admin email/password securely; never print password.
- Use secret key only locally.
- Verify there is no existing Owner before creation.
- Create Supabase Auth user and single Owner profile.
- Do not expose public signup endpoint.
- Explain recovery if Owner account is lost.

## I4. Supabase setup

- Create project in appropriate region.
- Obtain Project URL and publishable key.
- Configure local CLI and link customer project.
- Apply committed migrations to remote project.
- Apply seed data only as designed.
- Create/verify private Storage buckets and RLS policies via migration/setup script.
- Configure Auth email/password, redirect URLs, Site URL, production SMTP.
- Bootstrap Owner.
- Complete onboarding.

Never instruct customers to edit production schema manually in Dashboard after migrations are established. All schema changes must be committed migrations. Test fresh database reset and remote migration flow.

## I5. Hosting

### Vercel primary
- Import customer GitHub repository.
- Verify Next.js framework detection/build configuration.
- Add only public Supabase URL and publishable key.
- Deploy.
- Configure Supabase Site URL and allowed redirect URLs.
- Add custom domain/DNS if required.
- Run production smoke tests.

### Netlify alternative
- Import same repository.
- Verify supported Next.js/OpenNext adapter and build setup.
- Add environment variables.
- Deploy and test all dynamic/server features separately.
- Configure Supabase redirect URLs and custom domain.

Do not use Next.js static export: app needs server-side authentication, Server Actions/Route Handlers, and database operations. Check current official deployment docs for chosen framework version.

## I6. Environments

- Local development uses local Supabase or dedicated development project.
- Staging uses separate Supabase project.
- Production uses buyer's production project.
- Preview deployment must not use production write credentials/database by default.
- Never log secrets.

## I7. Updates

Use semantic versioning. Each release includes app version, schema version, backup format compatibility, changelog, migrations, and update guide.

- Patch: compatible bug fixes.
- Minor: additive compatible features.
- Major: potentially breaking changes.
- Never modify an already released migration; add a new migration.
- Test fresh install and upgrade from previous supported release.
- Require backup before risky migrations.
- Provide manual update packages for V1.
- Explain that customer source-code customizations may need manual merge and are outside automatic update guarantees.

## I8. Documentation deliverables

Installation docs:
- README-ID.md / README-EN.md
- REQUIREMENTS-ID.md
- INSTALLATION-ID.md
- SUPABASE-GUIDE-ID.md
- VERCEL-GUIDE-ID.md
- NETLIFY-GUIDE-ID.md
- DOMAIN-GUIDE-ID.md
- ADMIN-SETUP-ID.md
- UPDATE-GUIDE-ID.md
- BACKUP-RECOVERY-ID.md
- TROUBLESHOOTING-ID.md

User docs:
- USER-GUIDE-ID.md
- DASHBOARD-GUIDE-ID.md
- PRODUCT-GUIDE-ID.md
- STOCK-IN-GUIDE-ID.md
- STOCK-OUT-GUIDE-ID.md
- STOCK-COUNT-GUIDE-ID.md
- REPORT-GUIDE-ID.md
- FEATURE-GUIDE-ID.md
- IMPORT-EXPORT-GUIDE-ID.md
- BACKUP-GUIDE-ID.md

Video plan:
1. Getting Started and source package.
2. Supabase setup.
3. Vercel deploy.
4. Netlify deploy.
5. Custom domain and PWA install.
6. Daily Stockwise use.
7. Backup, restore, and updates.

Documentation must explain service costs/limits are controlled by each provider and may change. Do not promise free hosting or free automated database backups.

## I9. Licensing direction

Use a commercial, non-exclusive license for one business/one production installation, with a local development and staging environment allowed. Prohibit resale/redistribution of source code unless a separate license grants it. Include third-party dependency notices. Have final legal wording reviewed before sale; do not claim this draft is legal advice.

## I10. Shared responsibility

Creator: source code, documented features, install guide, fixes/updates according to license.  
Buyer: provider accounts, hosting/database cost, account security, production credentials, SMTP, regular backups, and applying updates.

---

# BAGIAN J — TESTING, QUALITY GATES, DAN IMPLEMENTATION ROADMAP

## J1. Automated tests

### Unit tests
- Unit conversion.
- Weighted average cost.
- FEFO allocation.
- Low-stock state.
- Expiry thresholds.
- Product validation.
- Import normalizer.
- Export sanitization.
- Backup manifest/checksum validation.

### Database tests (pgTAP/Supabase)
- Schema and constraints.
- RLS for anon/authenticated/Owner.
- Direct write denied for ledger/balances.
- RPC authorization.
- Atomic rollback.
- Stock In/Out/Adjustment correctness.
- Concurrent stock-out and lock behavior.
- Idempotency and payload hash.
- Allocation-to-movement invariant.
- FEFO and expired batch policy.
- Average cost and reversal.
- Stock count version mismatch.
- Feature disable dependency.
- Restore rollback and integrity.
- Maintenance lease recovery.

### Integration tests
- Supabase SSR auth/session refresh.
- Product CRUD.
- Transaction RPC calls.
- Import staging and chunk retry.
- Export filters.
- Storage private access/signed URL.
- Backup and restore round-trip.

### E2E (Playwright)
- First admin login.
- Onboarding.
- Add product.
- Opening stock.
- Stock In.
- Stock Out.
- Adjustment.
- Stock count.
- Barcode keyboard input and camera path where available.
- Expiry warnings.
- Language switch.
- Feature toggle.
- Import/export.
- Backup/restore.
- Mobile responsive behavior.

## J2. Performance and quality

- Server-side pagination for large lists.
- Indexed search/filter fields.
- Avoid overfetching and N+1 queries.
- Avoid stale cache for inventory balances.
- Optimize images.
- Lazy-load heavy charts/scanner/spreadsheet tooling.
- Strict TypeScript.
- ESLint and formatter clean.
- No critical security advisor findings unaddressed.
- Test low/mid-range devices and ordinary mobile connections.
- Test Vercel and Netlify separately.

## J3. Implementation milestones

**Milestone 0 — Repository & Foundation**
- Inspect/create app.
- Pin stack versions.
- Design tokens and layout shell.
- Supabase SSR clients.
- i18n routing.
- `.env.example`.
- CI/typecheck/lint/test scaffolding.

**Milestone 1 — Database & Security**
- Complete 26-table schema.
- Migrations and seed data.
- RLS/storage policies.
- Admin bootstrap.
- pgTAP tests.
- Fresh reset and remote migration verification.

**Milestone 2 — Inventory Transaction Engine**
- Unit conversions.
- Inventory balances.
- Item allocations.
- Stock movement ledger.
- Stock In/Out/Adjustment RPCs.
- Idempotency, locking, average cost, FEFO, reversal.
- Concurrency and rollback tests.

**Milestone 3 — Core UI & Business Workflows**
- Auth, onboarding, dashboard.
- Products/categories/units/suppliers.
- Stock In/Out/Adjustment.
- Stock history.
- Stock opname.
- Reports.

**Milestone 4 — Selected Modules**
- Barcode scanner.
- Expiry tracking and alerts.
- Import/export.
- Feature Management.
- PWA.
- Backup/restore.

**Milestone 5 — QA & Hardening**
- RLS/security audit.
- Data integrity and reconciliation.
- Performance.
- Accessibility.
- Mobile testing.
- Vercel and Netlify test deployment.
- Restore disaster test.

**Milestone 6 — Digital Product Packaging**
- ZIP product package.
- License.
- README and guides.
- Import templates.
- Demo data separated from production seed.
- Video tutorial scripts.
- Changelog and release package.

## J4. Definition of Done

A milestone is complete only when:
- Feature is actually implemented.
- Server-side/database authorization exists.
- Validation and error handling exist.
- Loading/empty/success/error UI states exist where relevant.
- Tests cover success and failure paths.
- Typecheck, lint, tests, and build pass as applicable.
- Docs are updated.
- No known critical data-loss or security defect remains.

Final commercial release requires successful fresh install, admin bootstrap, Vercel deploy, Netlify deploy, Stock In/Out correctness, FEFO, stock opname, import/export, PWA install, backup/restore round-trip, and security tests.

---

# BAGIAN K — NON-NEGOTIABLE RULES

1. Never write stock balance directly from frontend.
2. Never allow negative stock by default.
3. Never mutate or delete posted ledger records.
4. Never trust client-supplied role, actor ID, feature state, or calculated balance.
5. Never expose Supabase secret/service key.
6. Never disable RLS on business tables as a workaround.
7. Never cache sensitive inventory data in the PWA service worker.
8. Never claim backup is a full Supabase/platform backup.
9. Never automatically overwrite customer data during import.
10. Never enable a Coming Soon feature.
11. Never mark an untested operation as complete.
12. Prefer simple, explainable implementation over premature enterprise complexity.

---

# BAGIAN L — OFFICIAL DOCUMENTATION TO VERIFY DURING IMPLEMENTATION

The agent must re-check the current versioned provider documentation before implementation and before producing customer tutorials. These references can change:

- Next.js deployment guide: https://nextjs.org/docs/app/guides/deploying-to-platforms
- Next.js PWA guide: https://nextjs.org/docs/app/guides/progressive-web-apps
- Supabase Next.js/SSR integration: https://supabase.com/docs/guides/auth/server-side/nextjs
- Supabase database functions/security: https://supabase.com/docs/guides/database/functions
- Supabase migrations: https://supabase.com/docs/guides/local-development/database-migrations
- Supabase migration deployment: https://supabase.com/docs/guides/deployment/database-migrations
- Supabase Storage uploads: https://supabase.com/docs/guides/storage/uploads/standard-uploads
- Supabase resumable uploads: https://supabase.com/docs/guides/storage/uploads/resumable-uploads
- Supabase Storage access control: https://supabase.com/docs/guides/storage/security/access-control
- Supabase database backups: https://supabase.com/docs/guides/platform/backups
- Vercel Functions limits: https://vercel.com/docs/functions/limitations
- Netlify Next.js: https://docs.netlify.com/build/frameworks/framework-setup-guides/nextjs/overview/
- Netlify Functions configuration: https://docs.netlify.com/build/functions/configuration/
- GitHub template repositories: https://docs.github.com/en/repositories/creating-and-managing-repositories/creating-a-repository-from-a-template

**End of implementation specification.**
