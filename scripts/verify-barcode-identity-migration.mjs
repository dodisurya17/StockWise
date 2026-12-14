#!/usr/bin/env node
/**
 * Verifies migration 20261214000080_product_barcodes_symbology_identity.sql against
 * representative LEGACY data on the LOCAL Supabase database.
 *
 * Everything runs inside a single transaction that is ALWAYS rolled back, so the database is
 * left exactly as found. The script:
 *   1. rebuilds the pre-migration shape of public.product_barcodes (raw UNIQUE(barcode), no
 *      symbology / canonical_key),
 *   2. SCENARIO A  seeds legacy rows (leading zeros, a valid-checksum GTIN, a 12/13-digit alias
 *      pair across products, a label) and applies the real migration file, then asserts that every
 *      row survived byte-for-byte as UNKNOWN with no inference and that the overlap is reported,
 *   3. SCENARIO B  plants an identity collision and asserts that the migration aborts with the
 *      offending record ids and leaves NO partial change.
 *
 * Safety: refuses to run unless the target is the local `supabase_db_*` container.
 * Prerequisite: `npm run db:start` and a database already migrated (e.g. after `npm run db:reset`).
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const projectRoot = process.cwd();
const migrationPath = path.resolve(
  projectRoot,
  'supabase/migrations/20261214000080_product_barcodes_symbology_identity.sql',
);

function readProjectId() {
  const config = fs.readFileSync(path.resolve(projectRoot, 'supabase/config.jsonc'), 'utf8');
  const match = /"project_id"\s*:\s*"([^"]+)"/.exec(config);
  if (!match) {
    throw new Error('Could not read project_id from supabase/config.jsonc');
  }
  return match[1];
}

const container = `supabase_db_${readProjectId()}`;

function runPsql(sql) {
  return spawnSync(
    'docker',
    ['exec', '-i', container, 'psql', '-U', 'postgres', '-At', '-v', 'ON_ERROR_STOP=0'],
    { input: sql, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 },
  );
}

const probe = spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', container], {
  encoding: 'utf8',
});
if (probe.status !== 0 || probe.stdout.trim() !== 'true') {
  console.error(
    `Local database container "${container}" is not running. Start it with: npm run db:start`,
  );
  process.exit(2);
}

const precondition = runPsql(
  "SELECT 'PRE|' || count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='product_barcodes' AND column_name IN ('symbology','canonical_key');",
);
if (!/PRE\|2/.test(precondition.stdout)) {
  console.error('The database must already include the migration (run: npm run db:reset).');
  process.exit(2);
}

const migrationSql = fs.readFileSync(migrationPath, 'utf8');

const REVERT_TO_PRE_MIGRATION = `
DROP TRIGGER IF EXISTS trg_product_barcodes_canonical_identity ON public.product_barcodes;
ALTER TABLE public.product_barcodes DROP CONSTRAINT IF EXISTS uq_product_barcodes_canonical_key;
ALTER TABLE public.product_barcodes DROP CONSTRAINT IF EXISTS chk_product_barcodes_symbology;
ALTER TABLE public.product_barcodes DROP COLUMN IF EXISTS symbology, DROP COLUMN IF EXISTS canonical_key;
DELETE FROM public.product_barcodes;
`;

const LEGACY_FIXTURE = `
INSERT INTO public.products (id, sku, name, base_unit_id, purchase_price, selling_price) VALUES
  ('b9000000-0000-4000-8000-000000000001', 'MIG-P1', 'Legacy 1', '00000000-0000-4000-8000-000000000101', 1, 2),
  ('b9000000-0000-4000-8000-000000000002', 'MIG-P2', 'Legacy 2', '00000000-0000-4000-8000-000000000101', 1, 2),
  ('b9000000-0000-4000-8000-000000000003', 'MIG-P3', 'Legacy 3', '00000000-0000-4000-8000-000000000101', 1, 2);
`;

const LEGACY_BARCODES = [
  ['b9000000-0000-4000-8000-000000000001', '0899123456789', true],
  ['b9000000-0000-4000-8000-000000000001', '00899588853', false],
  ['b9000000-0000-4000-8000-000000000001', '4006381333931', false],
  ['b9000000-0000-4000-8000-000000000002', '012345000065', true],
  ['b9000000-0000-4000-8000-000000000002', '01234565', false],
  ['b9000000-0000-4000-8000-000000000003', '0012345000065', true],
  ['b9000000-0000-4000-8000-000000000003', '00077588853', false],
  ['b9000000-0000-4000-8000-000000000003', 'ABC-123', false],
];

const legacyInsert = `INSERT INTO public.product_barcodes (product_id, barcode, is_primary) VALUES
${LEGACY_BARCODES.map(([p, b, primary]) => `  ('${p}', '${b}', ${primary})`).join(',\n')};`;
const expectedBarcodes = LEGACY_BARCODES.map(([, b]) => b)
  .sort()
  .join(',');

const check = (name, condition) =>
  `SELECT 'CHECK|${name}|' || CASE WHEN (${condition}) THEN 'PASS' ELSE 'FAIL' END;`;

const sql = `
BEGIN;
SAVEPOINT migrated_state;

-- ===================== SCENARIO A: legacy data, successful migration =====================
${REVERT_TO_PRE_MIGRATION}
ALTER TABLE public.product_barcodes ADD CONSTRAINT product_barcodes_barcode_key UNIQUE (barcode);
${LEGACY_FIXTURE}
${legacyInsert}
${migrationSql}
${check('A row count preserved', `(SELECT count(*) FROM public.product_barcodes) = ${LEGACY_BARCODES.length}`)}
${check('A every row is UNKNOWN (no inference)', `(SELECT count(*) FROM public.product_barcodes WHERE symbology = 'UNKNOWN') = ${LEGACY_BARCODES.length}`)}
${check('A valid-checksum GTIN stays UNKNOWN', `(SELECT symbology FROM public.product_barcodes WHERE barcode = '4006381333931') = 'UNKNOWN'`)}
${check('A 8-digit value stays UNKNOWN', `(SELECT symbology FROM public.product_barcodes WHERE barcode = '01234565') = 'UNKNOWN'`)}
${check('A payloads preserved byte-for-byte incl. leading zeros', `(SELECT string_agg(barcode, ',' ORDER BY barcode) FROM public.product_barcodes) = '${expectedBarcodes}'`)}
${check('A canonical_key is UNKNOWN:payload for every row', `(SELECT count(*) FROM public.product_barcodes WHERE canonical_key = 'UNKNOWN:' || barcode) = ${LEGACY_BARCODES.length}`)}
${check('A product ownership unchanged', `(SELECT count(*) FROM public.product_barcodes WHERE barcode = '012345000065' AND product_id = 'b9000000-0000-4000-8000-000000000002') = 1 AND (SELECT count(*) FROM public.product_barcodes WHERE barcode = '0012345000065' AND product_id = 'b9000000-0000-4000-8000-000000000003') = 1`)}
${check('A primary flags unchanged', `(SELECT count(*) FROM public.product_barcodes WHERE is_primary) = 3`)}
${check('A alias overlap reported with both record ids', `(SELECT count(*) FROM private.legacy_barcode_identity_overlaps() o JOIN public.product_barcodes a ON a.id = o.barcode_id_a JOIN public.product_barcodes b ON b.id = o.barcode_id_b WHERE a.barcode IN ('012345000065','0012345000065') AND b.barcode IN ('012345000065','0012345000065')) = 1`)}
${check('A old raw unique replaced by identity unique', `NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'product_barcodes_barcode_key') AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_product_barcodes_canonical_key')`)}
${check('A canonical_key is NOT NULL', `(SELECT is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name='product_barcodes' AND column_name='canonical_key') = 'NO'`)}

ROLLBACK TO migrated_state;

-- ===================== SCENARIO B: identity collision aborts the migration ================
${REVERT_TO_PRE_MIGRATION}
-- Old raw UNIQUE(barcode) deliberately NOT recreated, so a duplicate raw payload can be planted
${LEGACY_FIXTURE}
INSERT INTO public.product_barcodes (product_id, barcode, is_primary) VALUES
  ('b9000000-0000-4000-8000-000000000001', 'DUP-0001', false),
  ('b9000000-0000-4000-8000-000000000002', 'DUP-0001', false);
SAVEPOINT before_failing_migration;
${migrationSql}
ROLLBACK TO before_failing_migration;
${check('B columns absent after aborted migration (no partial change)', `(SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='product_barcodes' AND column_name IN ('symbology','canonical_key')) = 0`)}
${check('B identity constraint absent after aborted migration', `NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_product_barcodes_canonical_key')`)}
${check('B colliding rows preserved (none deleted or merged)', `(SELECT count(*) FROM public.product_barcodes WHERE barcode = 'DUP-0001') = 2`)}

ROLLBACK;
`;

const result = runPsql(sql);
const out = `${result.stdout}\n${result.stderr}`;
const checks = [...out.matchAll(/^CHECK\|(.+)\|(PASS|FAIL)$/gm)].map((m) => ({
  name: m[1],
  ok: m[2] === 'PASS',
}));

const abortedWithIds =
  /identity migration aborted; no data was changed\. Resolve manually: key=UNKNOWN:DUP-0001 ids=\[[0-9a-f-]{36},[0-9a-f-]{36}\]/.test(
    out,
  );
checks.push({
  name: 'B migration aborted naming the exact colliding record ids',
  ok: abortedWithIds,
});
const warnedOverlap = /Legacy UNKNOWN barcodes with zero-padding alias overlap were PRESERVED/.test(
  out,
);
checks.push({ name: 'A migration raised the overlap WARNING with record ids', ok: warnedOverlap });

const expectedCheckCount = 11 + 3 + 2;
if (checks.length !== expectedCheckCount) {
  console.error(`Expected ${expectedCheckCount} checks but parsed ${checks.length}.\n${out}`);
  process.exit(1);
}

for (const c of checks) {
  console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}`);
}
const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} migration checks passed.`);

const stateAfter = runPsql(
  "SELECT 'STATE|' || (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='product_barcodes' AND column_name IN ('symbology','canonical_key'));",
);
if (!/STATE\|2/.test(stateAfter.stdout)) {
  console.error('Database state was not restored; investigate before continuing.');
  process.exit(1);
}
process.exit(failed.length === 0 ? 0 : 1);
