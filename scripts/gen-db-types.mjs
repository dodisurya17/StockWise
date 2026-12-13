#!/usr/bin/env node
/**
 * Generate TypeScript database types from the local Supabase `public` schema
 * and write clean UTF-8 (no BOM, LF line endings) on all platforms including
 * Windows PowerShell.
 *
 * Supabase CLI v3 targets the local database by default when `--remote` is omitted.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const projectRoot = process.cwd();
const outputPath = path.resolve(projectRoot, 'src/types/database.ts');
const supabaseBin = path.resolve(
  path.dirname(require.resolve('supabase/package.json')),
  'dist/supabase.js',
);
const prettierBin = path.resolve(
  path.dirname(require.resolve('prettier/package.json')),
  'bin/prettier.cjs',
);

const genResult = spawnSync(
  process.execPath,
  [supabaseBin, 'gen', 'types', 'typescript', '--schema', 'public'],
  {
    cwd: projectRoot,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  },
);

if (genResult.error) {
  console.error(`Failed to execute Supabase CLI: ${genResult.error.message}`);
  process.exit(1);
}

if (genResult.status !== 0) {
  if (genResult.stderr) {
    process.stderr.write(genResult.stderr);
  }
  if (genResult.stdout) {
    process.stderr.write(genResult.stdout);
  }
  process.exit(genResult.status ?? 1);
}

const normalizedTypes = genResult.stdout.replace(/\r\n/g, '\n');

if (!normalizedTypes.includes('export type Database =')) {
  console.error('Supabase CLI did not return valid TypeScript Database definitions.');
  if (genResult.stderr) {
    process.stderr.write(genResult.stderr);
  }
  process.exit(1);
}

// Write UTF-8 without BOM and LF line endings (avoids PowerShell `>` UTF-16LE output).
fs.writeFileSync(outputPath, normalizedTypes, { encoding: 'utf8' });

const formatResult = spawnSync(
  process.execPath,
  [prettierBin, '--write', 'src/types/database.ts'],
  {
    cwd: projectRoot,
    stdio: 'inherit',
  },
);

if (formatResult.error) {
  console.error(`Failed to run Prettier: ${formatResult.error.message}`);
  process.exit(1);
}

if (formatResult.status !== 0) {
  process.exit(formatResult.status ?? 1);
}
