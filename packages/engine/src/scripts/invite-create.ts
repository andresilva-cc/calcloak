/**
 * invite-create — generates and inserts a new invite code into the database.
 *
 * Usage:
 *   tsx packages/engine/src/scripts/invite-create.ts [--uses <N>] [--expires <ISO8601>]
 */
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { randomUUID } from 'node:crypto';

import { getDb } from '@calcloak/shared/db';
import { inviteCodes } from '@calcloak/shared/schema';

// Alphabet: A-Z excluding O and I, digits 2-9 (excludes 0 and 1) — avoids visual ambiguity
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateCode(): string {
  const segments: string[] = [];
  for (let s = 0; s < 4; s++) {
    let segment = '';
    for (let c = 0; c < 4; c++) {
      const byte = randomBytes(1)[0];
      if (byte === undefined) {
        throw new Error('Failed to generate random byte');
      }
      // Use rejection sampling to avoid modulo bias
      const maxAccepted = 256 - (256 % ALPHABET.length);
      let b = byte;
      // Re-sample until we get an unbiased byte
      // In practice almost never loops more than once (256/32 = 8, so only 0 bias)
      let attempts = 0;
      while (b >= maxAccepted) {
        if (attempts++ > 100) {
          throw new Error('Exceeded rejection sampling attempts');
        }
        const fresh = randomBytes(1)[0];
        if (fresh === undefined) {
          throw new Error('Failed to generate random byte');
        }
        b = fresh;
      }
      segment += ALPHABET[b % ALPHABET.length];
    }
    segments.push(segment);
  }
  return segments.join('-');
}

function parseArgs(argv: string[]): { uses: number; expires: string | null } {
  let uses = 1;
  let expires: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--uses') {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error('--uses requires a value');
      }
      const parsed = parseInt(next, 10);
      if (isNaN(parsed) || parsed < 1) {
        throw new Error('--uses must be a positive integer');
      }
      uses = parsed;
      i++;
    }
    else if (arg === '--expires') {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error('--expires requires a value');
      }
      const date = new Date(next);
      if (isNaN(date.getTime())) {
        throw new Error(`--expires value "${next}" is not a valid ISO 8601 date`);
      }
      if (date.getTime() < Date.now()) {
        console.warn(`Warning: --expires value "${next}" is in the past — this code will be immediately expired.`);
      }
      expires = date.toISOString();
      i++;
    }
  }

  return { uses, expires };
}

async function main(): Promise<void> {
  const databaseUrl = process.env['DATABASE_URL'];
  if (!databaseUrl) {
    console.error('Error: DATABASE_URL environment variable is not set.');
    process.exitCode = 1;
    return;
  }

  let uses: number;
  let expires: string | null;
  try {
    ({ uses, expires } = parseArgs(process.argv.slice(2)));
  }
  catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }

  const code = generateCode();
  const id = randomUUID();
  const now = new Date().toISOString();

  try {
    const db = getDb(databaseUrl);
    await db.insert(inviteCodes).values({
      id,
      code,
      maxUses: uses,
      currentUses: 0,
      createdAt: now,
      expiresAt: expires,
    });
  }
  catch (err) {
    console.error(`Error inserting invite code: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }

  console.log('Invite code created:\n');
  console.log(`  ${code}\n`);
  console.log(`Max uses: ${uses.toString()}`);
  console.log(`Expires:  ${expires ?? 'never'}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void main().then(() => {
    process.exit(process.exitCode ?? 0);
  });
}
