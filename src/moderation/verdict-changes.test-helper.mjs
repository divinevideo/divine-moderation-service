// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Test-only helpers for the verdict change log: a fresh moderation_results
// ABOUTME: table and migrations/015-verdict-changes.sql applied to a D1 database.

import migrationSql from '../../migrations/015-verdict-changes.sql?raw';

// Splits SQL the way wrangler does for `d1 execute --file`. A `;` ends a
// statement, except inside CREATE TRIGGER, whose body holds `;` and only ends
// at `END;`. A plain split(';') cuts the trigger bodies in half.
//
// Deliberately minimal: it understands `--` line comments and single-quoted
// strings, which is all migrations/015-verdict-changes.sql uses.
// `readD1Migrations` from @cloudflare/vitest-plugin does the same split, but it
// runs in Node and cannot be reached from inside the Workers test runtime
// without changing vitest.config.mjs for every test file.
function splitSqlStatements(sql) {
  const statements = [];
  let current = '';
  let inString = false;

  for (let i = 0; i < sql.length; i += 1) {
    const char = sql[i];

    if (inString) {
      current += char;
      if (char === "'") inString = false;
      continue;
    }

    if (char === "'") {
      inString = true;
      current += char;
      continue;
    }

    if (char === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      current += '\n';
      continue;
    }

    if (char === ';') {
      const isTrigger = /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(current);
      if (isTrigger && !/\bEND\s*$/i.test(current)) {
        current += char;
        continue;
      }
      if (current.trim() !== '') statements.push(current.trim());
      current = '';
      continue;
    }

    current += char;
  }

  if (current.trim() !== '') statements.push(current.trim());
  return statements;
}

// Dropping moderation_results also drops its triggers, so every call starts
// from a table with no triggers and an empty change log.
export async function createModerationResultsTable(db) {
  await db.prepare('DROP TABLE IF EXISTS moderation_verdict_changes').run();
  await db.prepare('DROP TABLE IF EXISTS moderation_results').run();
  await db.prepare(`CREATE TABLE moderation_results (
    sha256 TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    provider TEXT,
    scores TEXT,
    categories TEXT,
    raw_response TEXT,
    moderated_at TEXT,
    reviewed_by TEXT,
    reviewed_at TEXT,
    review_notes TEXT,
    transcript_pending INTEGER DEFAULT 0,
    relay_published_action TEXT,
    relay_published_at TEXT
  )`).run();
}

export async function applyVerdictChangesMigration(db) {
  const statements = splitSqlStatements(migrationSql);
  await db.batch(statements.map((statement) => db.prepare(statement)));
}
