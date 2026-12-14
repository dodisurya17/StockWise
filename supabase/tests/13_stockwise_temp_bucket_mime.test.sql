-- =============================================================================
-- pgTAP Suite 13: stockwise-temp bucket MIME policy (M4 Phase 4A)
-- =============================================================================
-- Configuration assertions only. MIME type is NOT the security boundary for imports (the
-- application validates extension, content, UTF-8, ZIP structure and macros independently), and
-- Supabase Storage enforces the MIME list in its API layer, which is exercised separately by
-- tests/integration/stockwise-temp-storage.test.ts against the live Storage service.
-- =============================================================================

BEGIN;

SELECT plan(10);

SELECT is(
  (SELECT count(*)::INTEGER FROM storage.buckets
    WHERE id = 'stockwise-temp' AND public = false AND file_size_limit = 26214400),
  1,
  'stockwise-temp is private and keeps its 25 MB cap'
);

SELECT is(
  (SELECT allowed_mime_types FROM storage.buckets WHERE id = 'stockwise-temp'),
  ARRAY[
    'text/csv',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/zip',
    'application/x-zip-compressed'
  ]::text[],
  'stockwise-temp allows exactly: CSV, the MIME type browsers assign to .csv, official XLSX, and ZIP'
);

SELECT ok(
  (SELECT 'application/vnd.ms-excel' = ANY (allowed_mime_types) FROM storage.buckets WHERE id = 'stockwise-temp'),
  'stockwise-temp accepts application/vnd.ms-excel so legitimate .csv uploads are not refused'
);

SELECT ok(
  NOT (
    (SELECT allowed_mime_types FROM storage.buckets WHERE id = 'stockwise-temp')
    && ARRAY[
      'application/octet-stream',
      'application/vnd.ms-excel.sheet.macroEnabled.12',
      'application/vnd.ms-excel.sheet.binary.macroEnabled.12',
      'application/vnd.ms-excel.template.macroEnabled.12',
      'application/vnd.ms-excel.addin.macroEnabled.12',
      'application/x-msexcel',
      'application/xml',
      'text/xml',
      'text/html',
      'image/svg+xml',
      'application/x-sh',
      'application/javascript'
    ]::text[]
  ),
  'stockwise-temp still rejects octet-stream, macro-enabled workbook types, HTML/SVG/XML and scripts'
);

SELECT is(
  (SELECT allowed_mime_types FROM storage.buckets WHERE id = 'product-images'),
  ARRAY['image/jpeg', 'image/png', 'image/webp']::text[],
  'product-images MIME policy is unchanged'
);

SELECT is(
  (SELECT allowed_mime_types FROM storage.buckets WHERE id = 'business-assets'),
  ARRAY['image/jpeg', 'image/png', 'image/webp']::text[],
  'business-assets MIME policy is unchanged'
);

SELECT is(
  (SELECT count(*)::INTEGER FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND policyname IN ('stockwise_temp_owner_insert', 'stockwise_temp_owner_update', 'stockwise_temp_owner_delete')
      AND roles = ARRAY['authenticated']::name[]),
  3,
  'Owner-only INSERT/UPDATE/DELETE policies for stockwise-temp still target authenticated only'
);

SELECT is(
  (SELECT count(*)::INTEGER FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND (coalesce(qual, '') ILIKE '%stockwise-temp%' OR coalesce(with_check, '') ILIKE '%stockwise-temp%')
      AND (roles && ARRAY['anon', 'public']::name[])),
  0,
  'no policy exposes stockwise-temp objects to anon or PUBLIC'
);

SELECT lives_ok(
  $$UPDATE storage.buckets
    SET allowed_mime_types = ARRAY[
      'text/csv',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/zip',
      'application/x-zip-compressed'
    ]::text[]
    WHERE id = 'stockwise-temp'$$,
  'applying the migration statement again is harmless (idempotent)'
);

SELECT is(
  (SELECT count(*)::INTEGER FROM storage.buckets WHERE 'application/vnd.ms-excel' = ANY (allowed_mime_types)),
  1,
  'application/vnd.ms-excel is allowed in exactly one bucket (stockwise-temp)'
);

SELECT * FROM finish();
ROLLBACK;
