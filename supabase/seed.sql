-- =============================================================================
-- StockWise Production-Safe Baseline Seed Data
-- =============================================================================
-- Rules (Master Spec A2, D3, F1, I4, J3):
-- - Idempotent: safe to re-run without duplicating rows.
-- - No placeholder business name, no demo products, no mock transactions,
--   and no hardcoded user accounts or passwords.
-- - Owner/Admin account is created exclusively via `npm run admin:bootstrap`.
-- =============================================================================

-- 1. Ensure system_operations singleton guard exists in idle state
INSERT INTO private.system_operations (id, state, fencing_token)
VALUES (1, 'idle', 0)
ON CONFLICT (id) DO NOTHING;

-- 2. Singleton business_settings row (empty business_name until onboarding)
INSERT INTO public.business_settings (
  id,
  business_name,
  business_type,
  currency_code,
  timezone,
  expiry_warning_days,
  onboarding_step,
  onboarding_completed,
  onboarding_completed_at
)
VALUES (
  1,
  '',
  NULL,
  'IDR',
  'Asia/Jakarta',
  ARRAY[30, 14, 7, 1]::SMALLINT[],
  1,
  false,
  NULL
)
ON CONFLICT (id) DO NOTHING;

-- 3. Locked V1 optional feature flags (all disabled until Owner enables them)
INSERT INTO public.feature_flags (feature_key, enabled, config)
VALUES
  (
    'barcode_scanner',
    false,
    '{"keyboard_wedge": true, "camera_scan": true}'::jsonb
  ),
  (
    'expiry_tracking',
    false,
    '{"warning_days": [30, 14, 7, 1], "enforce_fefo": true}'::jsonb
  ),
  (
    'import_export',
    false,
    '{"max_import_rows": 10000, "max_export_rows": 10000}'::jsonb
  ),
  (
    'backup_restore',
    false,
    '{"max_compressed_mb": 25, "max_expanded_mb": 100}'::jsonb
  )
ON CONFLICT (feature_key) DO NOTHING;

-- 4. Sensible default measurement units (Master Spec D3)
INSERT INTO public.units (id, name, code, symbol, dimension, allows_decimal, is_active)
VALUES
  ('00000000-0000-4000-8000-000000000101', 'Piece',    'pcs',    'pcs', 'count',  false, true),
  ('00000000-0000-4000-8000-000000000102', 'Box',      'box',    'box', 'count',  false, true),
  ('00000000-0000-4000-8000-000000000103', 'Carton',   'carton', 'ctn', 'count',  false, true),
  ('00000000-0000-4000-8000-000000000104', 'Kilogram', 'kg',     'kg',  'mass',   true,  true),
  ('00000000-0000-4000-8000-000000000105', 'Gram',     'gram',   'g',   'mass',   true,  true),
  ('00000000-0000-4000-8000-000000000106', 'Liter',    'liter',  'L',   'volume', true,  true),
  ('00000000-0000-4000-8000-000000000107', 'Milliliter','ml',    'mL',  'volume', true,  true),
  ('00000000-0000-4000-8000-000000000108', 'Pack',     'pack',   'pck', 'count',  false, true)
ON CONFLICT DO NOTHING;

-- 5. Single default active location for V1 (Master Spec D3 & F1)
INSERT INTO public.locations (id, name, code, address, is_default, is_active)
VALUES (
  '00000000-0000-4000-8000-000000000201',
  'Gudang Utama',
  'MAIN',
  NULL,
  true,
  true
)
ON CONFLICT DO NOTHING;
