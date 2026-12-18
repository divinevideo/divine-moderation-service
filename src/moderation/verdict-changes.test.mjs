// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Tests for GET /api/v1/verdict-changes: auth, paging, parameter validation,
// ABOUTME: and that each verdict matches what /check-result says for the same row.

import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import worker from '../index.mjs';
import { MODERATION_ACTIONS } from './actions.mjs';
import { verdictFromAction, handleVerdictChanges } from './verdict-changes.mjs';
import {
  createModerationResultsTable,
  applyVerdictChangesMigration,
} from './verdict-changes.test-helper.mjs';

const TOKEN = 'verdict-changes-test-token';
const API_BASE = 'https://moderation-api.divine.video';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);

function workerEnv(overrides = {}) {
  return { ...env, SERVICE_API_TOKEN: TOKEN, REPORT_POLLING_ENABLED: 'false', ...overrides };
}

async function getChanges(query = '', { token = TOKEN, db } = {}) {
  const headers = token === null ? {} : { Authorization: `Bearer ${token}` };
  return worker.fetch(
    new Request(`${API_BASE}/api/v1/verdict-changes${query}`, { headers }),
    workerEnv(db ? { BLOSSOM_DB: db } : {}),
  );
}

// The rollback the migration's header describes: both triggers, then the table.
async function rollBackChangeLog() {
  for (const statement of [
    'DROP TRIGGER moderation_verdict_changes_insert',
    'DROP TRIGGER moderation_verdict_changes_update',
    'DROP TABLE moderation_verdict_changes',
  ]) {
    await env.BLOSSOM_DB.prepare(statement).run();
  }
}

// BLOSSOM_DB, except that the handler's highest-seq read (the only SQL with
// MAX(seq)) runs `first(sql)` instead. Every other statement goes to D1.
function dbWithHighestSeqRead(first) {
  return new Proxy(env.BLOSSOM_DB, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql) => (sql.includes('MAX(seq)') ? { first: () => first(sql) } : target.prepare(sql));
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function insertResult(sha256, action, scores = null) {
  await env.BLOSSOM_DB.prepare(
    'INSERT INTO moderation_results (sha256, action, scores) VALUES (?, ?, ?)',
  ).bind(sha256, action, scores).run();
}

describe('verdictFromAction', () => {
  it('gives no_row for a missing action', () => {
    expect(verdictFromAction(null)).toEqual({ verdict: null, error: 'no_row' });
    expect(verdictFromAction(undefined)).toEqual({ verdict: null, error: 'no_row' });
  });

  it('gives unrecognized_action for anything outside the known actions, compared exactly', () => {
    for (const action of ['WEIRD', 'quarantine', 'Safe', '', ' SAFE']) {
      expect(verdictFromAction(action)).toEqual({ verdict: null, error: 'unrecognized_action' });
    }
  });

  it('maps each known action to the same flags /check-result reports', () => {
    expect(verdictFromAction('PERMANENT_BAN').verdict).toEqual({
      status: 'permanent_ban',
      moderated: true,
      blocked: true,
      quarantined: false,
      age_restricted: false,
    });
    expect(verdictFromAction('QUARANTINE').verdict).toMatchObject({
      status: 'quarantine', blocked: false, quarantined: true, age_restricted: false,
    });
    expect(verdictFromAction('AGE_RESTRICTED').verdict).toMatchObject({
      status: 'age_restricted', blocked: false, quarantined: false, age_restricted: true,
    });
    expect(verdictFromAction('DELETE').verdict).toMatchObject({
      status: 'delete', blocked: false, quarantined: false, age_restricted: false,
    });
    expect(verdictFromAction('SAFE').verdict).toMatchObject({
      status: 'safe', blocked: false, quarantined: false, age_restricted: false,
    });
  });
});

describe('GET /api/v1/verdict-changes', () => {
  beforeEach(async () => {
    await createModerationResultsTable(env.BLOSSOM_DB);
    // /check-result selects videoseal, which the helper's table omits.
    await env.BLOSSOM_DB.prepare('ALTER TABLE moderation_results ADD COLUMN videoseal TEXT').run();
    await applyVerdictChangesMigration(env.BLOSSOM_DB);
  });

  describe('auth', () => {
    it('rejects a request with no Authorization header like /api/v1/status does', async () => {
      const statusResponse = await worker.fetch(
        new Request(`${API_BASE}/api/v1/status/${SHA_A}`),
        workerEnv(),
      );
      const response = await getChanges('', { token: null });

      expect(response.status).toBe(statusResponse.status);
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({ error: 'Missing Authorization: Bearer <token>' });
    });

    it('rejects a wrong token', async () => {
      const response = await getChanges('', { token: 'wrong-token' });

      expect(response.status).toBe(403);
    });

    it('accepts the configured token', async () => {
      const response = await getChanges();

      expect(response.status).toBe(200);
    });

    it('is not served on the admin host', async () => {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/api/v1/verdict-changes', {
          headers: { Authorization: `Bearer ${TOKEN}` },
        }),
        workerEnv(),
      );

      expect(response.status).toBe(404);
    });
  });

  describe('parameters', () => {
    it.each([
      ['after=-1'],
      ['after=abc'],
      ['after='],
      ['after=1.5'],
      ['after=1e3'],
      ['after=99999999999999999999'],
      ['limit=0'],
      ['limit=1001'],
      ['limit=abc'],
      ['limit='],
      ['limit=-5'],
    ])('answers 400 for %s', async (query) => {
      const response = await getChanges(`?${query}`);

      expect(response.status).toBe(400);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    });

    it('accepts the limit bounds 1 and 1000', async () => {
      expect((await getChanges('?limit=1')).status).toBe(200);
      expect((await getChanges('?limit=1000')).status).toBe(200);
    });

    it('defaults to after=0 and limit=500', async () => {
      const insert = env.BLOSSOM_DB.prepare('INSERT INTO moderation_results (sha256, action) VALUES (?, ?)');
      await env.BLOSSOM_DB.batch(
        Array.from({ length: 501 }, (_, i) => insert.bind(i.toString(16).padStart(64, '0'), 'SAFE')),
      );

      const body = await (await getChanges()).json();

      expect(body.changes).toHaveLength(500);
      expect(body.changes[0].seq).toBe(1);
      expect(body.next_after).toBe(500);
      expect(body.has_more).toBe(true);
    });
  });

  describe('missing table', () => {
    it('missing table answers 503', async () => {
      await env.BLOSSOM_DB.prepare('DROP TABLE moderation_verdict_changes').run();

      const response = await getChanges();

      expect(response.status).toBe(503);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      await expect(response.json()).resolves.toEqual({ error: 'verdict_changes_unavailable' });
    });

    it('answers 503 when the log disappears between the page and its highest seq', async () => {
      let rolledBack = false;
      // The page query has already come back empty. Roll the log back before
      // the second read runs, as an operator rollback could.
      const db = dbWithHighestSeqRead(async (sql) => {
        await rollBackChangeLog();
        rolledBack = true;
        return env.BLOSSOM_DB.prepare(sql).first();
      });

      const response = await getChanges('?after=10', { db });

      expect(rolledBack).toBe(true);
      expect(response.status).toBe(503);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      await expect(response.json()).resolves.toEqual({ error: 'verdict_changes_unavailable' });
    });

    it('answers 500 when the highest-seq read fails for another reason', async () => {
      const db = dbWithHighestSeqRead(async () => {
        throw new Error('D1_ERROR: database is locked');
      });

      const response = await getChanges('?after=10', { db });

      expect(response.status).toBe(500);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    });

    it('lets any other D1 error through to the 500 path', async () => {
      const failingDb = {
        prepare: () => {
          throw new Error('D1_ERROR: no such column: r.action');
        },
      };

      await expect(handleVerdictChanges(
        new URL(`${API_BASE}/api/v1/verdict-changes`),
        { BLOSSOM_DB: failingDb },
      )).rejects.toThrow('no such column');
    });

    it('answers 500 from the worker when D1 fails for another reason', async () => {
      const realDb = env.BLOSSOM_DB;
      const db = new Proxy(realDb, {
        get(target, prop) {
          if (prop === 'prepare') {
            return (sql) => {
              if (sql.includes('moderation_verdict_changes')) {
                throw new Error('D1_ERROR: database is locked');
              }
              return target.prepare(sql);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      const response = await getChanges('', { db });

      expect(response.status).toBe(500);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    });
  });

  describe('paging', () => {
    beforeEach(async () => {
      await insertResult(SHA_A, 'SAFE');
      await insertResult(SHA_B, 'QUARANTINE');
      await insertResult(SHA_C, 'PERMANENT_BAN');
    });

    it('returns a full page with next_after and has_more', async () => {
      const response = await getChanges('?limit=2');
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.changes.map((change) => change.seq)).toEqual([1, 2]);
      expect(body.changes.map((change) => change.sha256)).toEqual([SHA_A, SHA_B]);
      expect(body.next_after).toBe(2);
      expect(body.has_more).toBe(true);
    });

    it('continues after a seq', async () => {
      const body = await (await getChanges('?after=2&limit=2')).json();

      expect(body.changes.map((change) => change.seq)).toEqual([3]);
      expect(body.next_after).toBe(3);
      expect(body.has_more).toBe(false);
    });

    it('keeps after as next_after when the page is empty', async () => {
      const body = await (await getChanges('?after=3')).json();

      expect(body).toEqual({ changes: [], next_after: 3, has_more: false });
    });

    it('gives an empty log next_after 0', async () => {
      await env.BLOSSOM_DB.prepare('DELETE FROM moderation_verdict_changes').run();

      const body = await (await getChanges()).json();

      expect(body).toEqual({ changes: [], next_after: 0, has_more: false });
    });

    it('answers 409 when after is past the highest seq in the log', async () => {
      const response = await getChanges('?after=10');

      expect(response.status).toBe(409);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('Content-Type')).toContain('application/json');
      await expect(response.json()).resolves.toEqual({ error: 'cursor_ahead_of_log', max_seq: 3 });
    });

    it('answers 409 when after is past a re-created log with nothing to seed', async () => {
      await rollBackChangeLog();
      await env.BLOSSOM_DB.prepare('DELETE FROM moderation_results').run();
      await applyVerdictChangesMigration(env.BLOSSOM_DB);

      const response = await getChanges('?after=1');

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: 'cursor_ahead_of_log', max_seq: 0 });
    });

    it('answers 409 to a cursor saved before the log was rolled back and re-applied', async () => {
      await rollBackChangeLog();
      await applyVerdictChangesMigration(env.BLOSSOM_DB);

      // The re-seed restarts seq at 1 with the two blocking rows.
      const response = await getChanges('?after=3');

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: 'cursor_ahead_of_log', max_seq: 2 });
    });
  });

  describe('verdicts', () => {
    it('matches verdictFromAction and /check-result for every action', async () => {
      const hashes = new Map();
      for (const [index, action] of MODERATION_ACTIONS.entries()) {
        const sha256 = (index + 1).toString(16).padStart(64, '0');
        hashes.set(action, sha256);
        await insertResult(sha256, action, JSON.stringify({ nudity: 0.5 }));
      }

      const body = await (await getChanges()).json();

      expect(body.changes).toHaveLength(MODERATION_ACTIONS.length);
      for (const change of body.changes) {
        const action = [...hashes].find(([, sha256]) => sha256 === change.sha256)[0];
        expect(change.verdict).toEqual(verdictFromAction(action).verdict);
        expect(change.error).toBeUndefined();

        const checkResult = await (await worker.fetch(
          new Request(`${API_BASE}/check-result/${change.sha256}`),
          workerEnv(),
        )).json();
        for (const field of ['status', 'moderated', 'blocked', 'quarantined', 'age_restricted']) {
          expect(change.verdict[field], `${action} ${field}`).toBe(checkResult[field]);
        }
      }
    });

    it('answers no_row for a change whose moderation result was deleted', async () => {
      await insertResult(SHA_A, 'PERMANENT_BAN');
      await env.BLOSSOM_DB.prepare('DELETE FROM moderation_results WHERE sha256 = ?').bind(SHA_A).run();

      const body = await (await getChanges()).json();

      expect(body.changes).toEqual([{ seq: 1, sha256: SHA_A, verdict: null, error: 'no_row' }]);
    });

    it('answers unrecognized_action for an action it does not know', async () => {
      await insertResult(SHA_A, 'WEIRD');
      await insertResult(SHA_B, 'quarantine');

      const body = await (await getChanges()).json();

      expect(body.changes).toEqual([
        { seq: 1, sha256: SHA_A, verdict: null, error: 'unrecognized_action' },
        { seq: 2, sha256: SHA_B, verdict: null, error: 'unrecognized_action' },
      ]);
    });

    it('reports the current action when a hash changed more than once', async () => {
      await insertResult(SHA_A, 'QUARANTINE');
      await env.BLOSSOM_DB.prepare(
        'UPDATE moderation_results SET action = ? WHERE sha256 = ?',
      ).bind('SAFE', SHA_A).run();

      const body = await (await getChanges()).json();

      expect(body.changes.map((change) => change.seq)).toEqual([1, 2]);
      expect(body.changes.map((change) => change.verdict.status)).toEqual(['safe', 'safe']);
    });

    it('does not fail the page when a row has malformed scores', async () => {
      await insertResult(SHA_A, 'SAFE', '{not json');
      await insertResult(SHA_B, 'QUARANTINE', JSON.stringify({ nudity: 0.9 }));

      const response = await getChanges();
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.changes.map((change) => change.sha256)).toEqual([SHA_A, SHA_B]);
      expect(body.changes[0].verdict.status).toBe('safe');
      expect(body.changes[1].verdict.quarantined).toBe(true);
    });

    it('carries decision fields only', async () => {
      await insertResult(SHA_A, 'SAFE', JSON.stringify({ nudity: 0.1 }));

      const body = await (await getChanges()).json();

      expect(Object.keys(body.changes[0]).sort()).toEqual(['seq', 'sha256', 'verdict']);
      expect(Object.keys(body.changes[0].verdict).sort()).toEqual([
        'age_restricted', 'blocked', 'moderated', 'quarantined', 'status',
      ]);
    });
  });

  describe('headers', () => {
    it('sends Cache-Control: no-store on every 200', async () => {
      await insertResult(SHA_A, 'SAFE');

      for (const query of ['', '?after=1', '?limit=1']) {
        const response = await getChanges(query);

        expect(response.status).toBe(200);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(response.headers.get('Content-Type')).toContain('application/json');
      }
    });

    it('sends Cache-Control: no-store on every auth failure', async () => {
      const unconfigured = await worker.fetch(
        new Request(`${API_BASE}/api/v1/verdict-changes`, {
          headers: { Authorization: `Bearer ${TOKEN}` },
        }),
        workerEnv({ SERVICE_API_TOKEN: '', API_BEARER_TOKEN: '', MODERATION_API_KEY: '' }),
      );
      const cases = [
        [await getChanges('', { token: null }), 401],
        [await getChanges('', { token: 'wrong-token' }), 403],
        [unconfigured, 500],
      ];

      for (const [response, status] of cases) {
        expect(response.status).toBe(status);
        expect(response.headers.get('Cache-Control'), `the ${status} response`).toBe('no-store');
      }
    });
  });
});
