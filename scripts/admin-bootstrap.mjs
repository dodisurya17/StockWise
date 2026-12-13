#!/usr/bin/env node
/**
 * StockWise Local Admin Bootstrap CLI (`npm run admin:bootstrap`)
 *
 * SECURITY CONTRACT (Master Spec C4, E1, I3):
 * - Runs locally ONLY; reads SUPABASE_SECRET_KEY from local environment / .env.local.
 * - Never prints passwords, tokens, or SUPABASE_SECRET_KEY.
 * - Verifies no Owner or Auth user already exists before creation.
 * - Creates the single Supabase Auth user + `public.profiles` Owner record.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createClient } from '@supabase/supabase-js';
import {
  bootstrapEnvSchema,
  bootstrapOwnerAccount,
  parseEnvFileContent,
} from './lib/bootstrap-admin.mjs';

function loadLocalEnvIfPresent() {
  const envPath = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(envPath)) {
    return;
  }

  const content = fs.readFileSync(envPath, 'utf8');
  const parsed = parseEnvFileContent(content);

  for (const [key, value] of Object.entries(parsed)) {
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function askText(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

function askHiddenPassword(promptLabel) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;

    if (!stdin.isTTY) {
      reject(
        new Error(
          'Interactive TTY is required for secure password entry. Do not pass passwords via command arguments or shell history.',
        ),
      );
      return;
    }

    stdout.write(promptLabel);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let value = '';

    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
    };

    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          cleanup();
          stdout.write('\n');
          reject(new Error('Bootstrap cancelled by user.'));
          return;
        }

        if (ch === '\r' || ch === '\n') {
          cleanup();
          stdout.write('\n');
          resolve(value);
          return;
        }

        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
          }
          continue;
        }

        if (ch >= ' ') {
          value += ch;
        }
      }
    };

    stdin.on('data', onData);
  });
}

async function main() {
  loadLocalEnvIfPresent();

  const envParsed = bootstrapEnvSchema.safeParse({
    url: process.env.NEXT_PUBLIC_SUPABASE_URL,
    secretKey: process.env.SUPABASE_SECRET_KEY,
  });

  if (!envParsed.success) {
    console.error('Configuration error:');
    for (const issue of envParsed.error.issues) {
      console.error(`- ${issue.message}`);
    }
    console.error(
      '\nSet NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY in your local environment or .env.local (never in deployed hosting environments).',
    );
    process.exit(1);
  }

  console.log('=== StockWise Owner Bootstrap (Single-Owner V1) ===\n');

  const fullName = await askText('Owner full name: ');
  const email = await askText('Owner email: ');
  const languageInput =
    (await askText('Preferred language [id/en] (default: id): ')).trim() || 'id';
  const password = await askHiddenPassword('Owner password (min 8 chars, upper+lower+digit): ');
  const confirmPassword = await askHiddenPassword('Confirm Owner password: ');

  if (password !== confirmPassword) {
    console.error('\nError: Passwords do not match.');
    process.exit(1);
  }

  const adminClient = createClient(envParsed.data.url, envParsed.data.secretKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });

  const result = await bootstrapOwnerAccount(adminClient, {
    fullName,
    email,
    password,
    preferredLanguage: languageInput,
  });

  console.log('\nOwner bootstrap completed successfully.');
  console.log(`- User ID:            ${result.userId}`);
  console.log(`- Full Name:          ${result.fullName}`);
  console.log(`- Role:               owner`);
  console.log(`- Preferred Language: ${result.preferredLanguage}`);
  console.log(`- Audit Logged:       ${result.auditRecorded ? 'yes' : 'no'}`);
  console.log(
    '\nReminder: Remove SUPABASE_SECRET_KEY from any deployment platform. Only NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY belong in production hosting.',
  );
}

main().catch((error) => {
  console.error(`\nBootstrap failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
