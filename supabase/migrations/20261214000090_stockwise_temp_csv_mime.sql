-- =============================================================================
-- StockWise M4 Phase 4A — stockwise-temp: accept the MIME type browsers assign to .csv
-- =============================================================================
-- Forward-only. Touches ONLY the `stockwise-temp` bucket's allowed MIME list. No table, function,
-- RLS policy, grant or other bucket is changed, and no historical migration is modified.
--
-- Why: several Windows browsers/OS configurations label a plain `.csv` file as
-- `application/vnd.ms-excel`. The bucket only allowed `text/csv`, so a legitimate CSV upload could
-- be refused by Supabase Storage before the application ever saw it.
--
-- SECURITY NOTE — MIME TYPE IS NOT A SECURITY BOUNDARY.
--   `application/vnd.ms-excel` is also the MIME type of legacy binary `.xls` workbooks, and a client
--   can declare any Content-Type it likes. Allowing it here therefore only stops a legitimate CSV
--   from being turned away; it does NOT make the content trustworthy. Every import file is
--   validated independently of its declared MIME type (extension allow-list `.csv` / `.xlsx`,
--   actual content, strict UTF-8 for CSV, ZIP structure and required parts for XLSX, rejection of
--   OLE2 containers (legacy `.xls` / encrypted workbooks), macro and embedded-object parts, and size
--   / entry / compression-ratio limits). `.xls`, `.xlsm` and other formats stay unsupported.
--
-- Still NOT allowed in this bucket: application/octet-stream, macro-enabled workbook MIME types,
-- text/html, image/svg+xml and any other type not listed below. The 25 MB bucket cap is unchanged
-- (it is shared with application backups; the 10 MB import cap is enforced by the application).
-- =============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'stockwise-temp') THEN
    RAISE EXCEPTION
      USING
        ERRCODE = '23503',
        MESSAGE = 'Storage bucket stockwise-temp does not exist; apply migration 20261213000700 first.';
  END IF;
END;
$$;

UPDATE storage.buckets
SET allowed_mime_types = ARRAY[
  'text/csv',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/zip',
  'application/x-zip-compressed'
]::text[]
WHERE id = 'stockwise-temp';
