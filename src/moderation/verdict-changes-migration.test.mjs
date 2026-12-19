// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Tests for migrations/015-verdict-changes.sql: the triggers that log a
// ABOUTME: change per moderation verdict write, and the seed of blocking rows.

import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import {
  createModerationResultsTable,
  applyVerdictChangesMigration,
} from './verdict-changes.test-helper.mjs';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);
const SHA_D = 'd'.repeat(64);
const SHA_E = 'e'.repeat(64);
const SHA_F = 'f'.repeat(64);

async function insertResult(sha256, action) {
  await env.BLOSSOM_DB.prepare(
    'INSERT INTO moderation_results (sha256, action) VALUES (?, ?)',
  ).bind(sha256, action).run();
}

async function countChanges(sha256) {
  const row = await env.BLOSSOM_DB.prepare(
    'SELECT COUNT(*) AS n FROM moderation_verdict_changes WHERE sha256 = ?',
  ).bind(sha256).first();
  return row.n;
}

describe('015-verdict-changes migration', () => {
  beforeEach(async () => {
    await createModerationResultsTable(env.BLOSSOM_DB);
    await applyVerdictChangesMigration(env.BLOSSOM_DB);
  });

  it('insert adds one change row', async () => {
    await insertResult(SHA_A, 'SAFE');

    expect(await countChanges(SHA_A)).toBe(1);
  });

  it('upsert that changes action adds one change row', async () => {
    await insertResult(SHA_A, 'SAFE');

    await env.BLOSSOM_DB.prepare(
      `INSERT INTO moderation_results (sha256, action) VALUES (?, 'QUARANTINE')
       ON CONFLICT(sha256) DO UPDATE SET action = excluded.action`,
    ).bind(SHA_A).run();

    expect(await countChanges(SHA_A)).toBe(2);
  });

  it('upsert that keeps action adds none', async () => {
    await insertResult(SHA_A, 'SAFE');

    await env.BLOSSOM_DB.prepare(
      `INSERT INTO moderation_results (sha256, action) VALUES (?, 'SAFE')
       ON CONFLICT(sha256) DO UPDATE SET action = excluded.action`,
    ).bind(SHA_A).run();

    expect(await countChanges(SHA_A)).toBe(1);
  });

  it('insert or replace adds a change row', async () => {
    await insertResult(SHA_A, 'SAFE');

    await env.BLOSSOM_DB.prepare(
      `INSERT OR REPLACE INTO moderation_results (sha256, action) VALUES (?, 'SAFE')`,
    ).bind(SHA_A).run();

    expect(await countChanges(SHA_A)).toBeGreaterThanOrEqual(2);
  });

  it('update of action adds one, other updates add none', async () => {
    await insertResult(SHA_A, 'SAFE');
    expect(await countChanges(SHA_A)).toBe(1);

    await env.BLOSSOM_DB.prepare(
      `UPDATE moderation_results SET action = 'PERMANENT_BAN' WHERE sha256 = ?`,
    ).bind(SHA_A).run();
    expect(await countChanges(SHA_A)).toBe(2);

    await env.BLOSSOM_DB.prepare(
      `UPDATE moderation_results SET relay_published_action = 'x' WHERE sha256 = ?`,
    ).bind(SHA_A).run();
    expect(await countChanges(SHA_A)).toBe(2);

    await env.BLOSSOM_DB.prepare(
      'UPDATE moderation_results SET transcript_pending = 0 WHERE sha256 = ?',
    ).bind(SHA_A).run();
    expect(await countChanges(SHA_A)).toBe(2);
  });

  it('delete adds none', async () => {
    await insertResult(SHA_A, 'SAFE');
    const before = await countChanges(SHA_A);

    await env.BLOSSOM_DB.prepare(
      'DELETE FROM moderation_results WHERE sha256 = ?',
    ).bind(SHA_A).run();

    expect(await countChanges(SHA_A)).toBe(before);
  });

  it('seed copies only potentially blocking rows', async () => {
    // Rebuild without the triggers so these rows reach the table before the
    // migration runs, as the production backlog does. The hashes are in
    // reverse insertion order so only an ORDER BY sha256 yields A, B, C, D.
    await createModerationResultsTable(env.BLOSSOM_DB);
    await insertResult(SHA_F, 'SAFE');
    await insertResult(SHA_E, 'REVIEW');
    await insertResult(SHA_D, 'QUARANTINE');
    await insertResult(SHA_C, 'AGE_RESTRICTED');
    await insertResult(SHA_B, 'PERMANENT_BAN');
    await insertResult(SHA_A, 'DELETE');

    await applyVerdictChangesMigration(env.BLOSSOM_DB);

    const { results } = await env.BLOSSOM_DB.prepare(
      'SELECT seq, sha256 FROM moderation_verdict_changes ORDER BY seq',
    ).all();
    expect(results.map((row) => row.sha256)).toEqual([SHA_A, SHA_B, SHA_C, SHA_D]);
    expect(results[0].seq).toBeLessThan(results[1].seq);
    expect(results[1].seq).toBeLessThan(results[2].seq);
    expect(results[2].seq).toBeLessThan(results[3].seq);
  });
});
