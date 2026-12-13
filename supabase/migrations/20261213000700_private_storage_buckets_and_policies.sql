-- =============================================================================
-- Migration 000700: Private Storage Buckets & Owner-Only Storage Policies
-- Master Spec E3, E9 & H6:
-- - product-images  (private, 5 MB, image/jpeg, image/png, image/webp; SVG prohibited)
-- - business-assets (private, 5 MB, image/jpeg, image/png, image/webp; SVG prohibited)
-- - stockwise-temp  (private, 25 MB, text/csv, official XLSX MIME, ZIP; octet-stream prohibited)
-- - Zero anonymous access; short-lived signed URLs created server-side after
--   verifying Owner.
-- - Future upload handlers (M3/M4) MUST send explicit Content-Type headers and validate
--   file extension, official MIME type, and binary file signature (magic bytes) before
--   processing or staging any uploaded object (Master Spec E3, H2, H6).
-- =============================================================================

-- 1. Provision private buckets idempotently
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES
  (
    'product-images',
    'product-images',
    false,
    5242880, -- 5 MB (Master Spec H6)
    ARRAY['image/jpeg', 'image/png', 'image/webp']::text[]
  ),
  (
    'business-assets',
    'business-assets',
    false,
    5242880, -- 5 MB (Master Spec H6)
    ARRAY['image/jpeg', 'image/png', 'image/webp']::text[]
  ),
  (
    'stockwise-temp',
    'stockwise-temp',
    false,
    26214400, -- 25 MB compressed backup cap (Master Spec H6)
    ARRAY[
      'text/csv',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/zip',
      'application/x-zip-compressed'
    ]::text[]
  )
ON CONFLICT (id) DO UPDATE SET
  name               = EXCLUDED.name,
  public             = false,
  file_size_limit    = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- 2. Owner-only RLS policies on storage.objects (TO authenticated ONLY; zero anon access)

-- Read access for Owner across all 3 private buckets
CREATE POLICY stockwise_storage_owner_select
  ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id IN ('product-images', 'business-assets', 'stockwise-temp')
    AND private.is_owner()
  );

-- Persistent business media buckets: Owner only, blocked during maintenance (Master Spec E9)
CREATE POLICY stockwise_media_owner_insert
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id IN ('product-images', 'business-assets')
    AND private.is_owner()
    AND NOT private.is_maintenance_active()
  );

CREATE POLICY stockwise_media_owner_update
  ON storage.objects FOR UPDATE TO authenticated
  USING (
    bucket_id IN ('product-images', 'business-assets')
    AND private.is_owner()
    AND NOT private.is_maintenance_active()
  )
  WITH CHECK (
    bucket_id IN ('product-images', 'business-assets')
    AND private.is_owner()
    AND NOT private.is_maintenance_active()
  );

CREATE POLICY stockwise_media_owner_delete
  ON storage.objects FOR DELETE TO authenticated
  USING (
    bucket_id IN ('product-images', 'business-assets')
    AND private.is_owner()
    AND NOT private.is_maintenance_active()
  );

-- Temporary staging bucket: Owner only (remains writable during backup/restore staging)
CREATE POLICY stockwise_temp_owner_insert
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'stockwise-temp'
    AND private.is_owner()
  );

CREATE POLICY stockwise_temp_owner_update
  ON storage.objects FOR UPDATE TO authenticated
  USING (
    bucket_id = 'stockwise-temp'
    AND private.is_owner()
  )
  WITH CHECK (
    bucket_id = 'stockwise-temp'
    AND private.is_owner()
  );

CREATE POLICY stockwise_temp_owner_delete
  ON storage.objects FOR DELETE TO authenticated
  USING (
    bucket_id = 'stockwise-temp'
    AND private.is_owner()
  );
