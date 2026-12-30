// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Tests for the Zendesk DM alert tables: outbox, ticket map and module state
// ABOUTME: Pins claim ordering, leasing, backoff, guarded settles and pruning

import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import {
  LEASE_MS,
  acquireSyncLock,
  claimDeliverable,
  enqueueRows,
  getOutboxCounts,
  getState,
  getTicketRow,
  initZendeskDmTables,
  listOpenTicketRows,
  markDone,
  markFailed,
  markRetry,
  markTicketSolved,
  pruneZendeskDm,
  releaseSyncLock,
  retryDelayMs,
  setState,
  upsertTicketRow,
} from './store.mjs';
import { initDmLogTable, logDm } from '../nostr/dm-store.mjs';

const NOW_MS = Date.parse('2026-11-30T12:00:00.000Z');
const NOW = new Date(NOW_MS).toISOString();
const DAY_MS = 24 * 60 * 60 * 1000;

async function outboxRow(id) {
  return env.BLOSSOM_DB.prepare('SELECT * FROM zendesk_dm_outbox WHERE dm_log_id = ?').bind(id).first();
}

// A db whose claim candidate SELECT, once it resolves, runs `hook` to
// completion before returning its rows: the competing write lands between the
// claim's SELECT and its lease UPDATE, deterministically.
function dbWithWriteAfterCandidateSelect(db, hook) {
  return new Proxy(db, {
    get(target, prop) {
      if (prop !== 'prepare') {
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return (sql) => {
        const statement = target.prepare(sql);
        if (!sql.includes('SELECT o.*')) return statement;
        return {
          bind: (...args) => {
            const bound = statement.bind(...args);
            return {
              all: async () => {
                const result = await bound.all();
                await hook();
                return result;
              },
            };
          },
        };
      };
    },
  });
}

function ticket(overrides = {}) {
  return {
    conversation_id: 'conv-a',
    ticket_id: 101,
    requester_id: 202,
    last_dm_log_id: 1,
    state: 'open',
    opened_at: NOW,
    ...overrides,
  };
}

describe('zendesk-dm store', () => {
  beforeEach(async () => {
    const db = env.BLOSSOM_DB;
    await db.prepare('DROP TABLE IF EXISTS zendesk_dm_outbox').run();
    await db.prepare('DROP TABLE IF EXISTS zendesk_dm_tickets').run();
    await db.prepare('DROP TABLE IF EXISTS zendesk_dm_state').run();
    await db.prepare('DROP TABLE IF EXISTS dm_log').run();
    await initZendeskDmTables(db);
  });

  it('enqueues a dm_log row once', async () => {
    const rows = [{ id: 1, conversation_id: 'conv-a' }];
    expect(await enqueueRows(env.BLOSSOM_DB, rows)).toBe(1);
    expect(await enqueueRows(env.BLOSSOM_DB, rows)).toBe(0);
  });

  it('claims oldest first and holds back a conversation behind its pending row', async () => {
    await enqueueRows(env.BLOSSOM_DB, [
      { id: 1, conversation_id: 'conv-a' },
      { id: 2, conversation_id: 'conv-b' },
      { id: 3, conversation_id: 'conv-a' },
    ]);
    const claimed = await claimDeliverable(env.BLOSSOM_DB, NOW, 25);
    expect(claimed.map((r) => r.dm_log_id)).toEqual([1, 2]);
  });

  it('skips rows whose backoff has not passed', async () => {
    await enqueueRows(env.BLOSSOM_DB, [
      { id: 1, conversation_id: 'conv-a' },
      { id: 2, conversation_id: 'conv-b' },
    ]);
    const first = await outboxRow(1);
    await markRetry(env.BLOSSOM_DB, first.id, {
      error: 'boom',
      nextAttemptAt: new Date(NOW_MS + 60_000).toISOString(),
    });
    const claimed = await claimDeliverable(env.BLOSSOM_DB, NOW, 25);
    expect(claimed.map((r) => r.dm_log_id)).toEqual([2]);
    const later = await claimDeliverable(env.BLOSSOM_DB, new Date(NOW_MS + 61_000).toISOString(), 25);
    expect(later.map((r) => r.dm_log_id)).toEqual([1]);
  });

  it('honours the limit', async () => {
    await enqueueRows(env.BLOSSOM_DB, [
      { id: 1, conversation_id: 'conv-a' },
      { id: 2, conversation_id: 'conv-b' },
      { id: 3, conversation_id: 'conv-c' },
    ]);
    const claimed = await claimDeliverable(env.BLOSSOM_DB, NOW, 2);
    expect(claimed.map((r) => r.dm_log_id)).toEqual([1, 2]);
  });

  it('two claims at the same moment get disjoint rows', async () => {
    await enqueueRows(env.BLOSSOM_DB, [
      { id: 1, conversation_id: 'conv-a' },
      { id: 2, conversation_id: 'conv-b' },
    ]);
    const first = await claimDeliverable(env.BLOSSOM_DB, NOW, 25);
    const second = await claimDeliverable(env.BLOSSOM_DB, NOW, 25);
    expect(first.map((r) => r.dm_log_id)).toEqual([1, 2]);
    expect(second).toEqual([]);
  });

  it('a claim loses a row that a competing claim leased after its SELECT', async () => {
    await enqueueRows(env.BLOSSOM_DB, [{ id: 1, conversation_id: 'conv-a' }]);
    let competing;
    const racing = dbWithWriteAfterCandidateSelect(env.BLOSSOM_DB, async () => {
      competing = await claimDeliverable(env.BLOSSOM_DB, NOW, 25);
    });
    const first = await claimDeliverable(racing, NOW, 25);
    expect(competing.map((r) => r.dm_log_id)).toEqual([1]);
    expect(first).toEqual([]);
  });

  it('a claim does not lease a row that was settled after its SELECT', async () => {
    await enqueueRows(env.BLOSSOM_DB, [{ id: 1, conversation_id: 'conv-a' }]);
    const { id } = await outboxRow(1);
    const racing = dbWithWriteAfterCandidateSelect(env.BLOSSOM_DB, async () => {
      await markDone(env.BLOSSOM_DB, id, NOW);
    });
    const claimed = await claimDeliverable(racing, NOW, 25);
    expect(claimed).toEqual([]);
    const row = await outboxRow(1);
    expect(row).toMatchObject({ status: 'done', next_attempt_at: null });
  });

  it('leases a claimed row until LEASE_MS passes, then lets it be claimed again', async () => {
    await enqueueRows(env.BLOSSOM_DB, [{ id: 1, conversation_id: 'conv-a' }]);
    await claimDeliverable(env.BLOSSOM_DB, NOW, 25);
    const row = await outboxRow(1);
    expect(row.next_attempt_at).toBe(new Date(NOW_MS + LEASE_MS).toISOString());
    expect(row.status).toBe('pending');
    const early = await claimDeliverable(env.BLOSSOM_DB, new Date(NOW_MS + LEASE_MS - 1).toISOString(), 25);
    expect(early).toEqual([]);
    const after = await claimDeliverable(env.BLOSSOM_DB, new Date(NOW_MS + LEASE_MS).toISOString(), 25);
    expect(after.map((r) => r.dm_log_id)).toEqual([1]);
  });

  it('a leased row still holds back later rows in its conversation', async () => {
    await enqueueRows(env.BLOSSOM_DB, [
      { id: 1, conversation_id: 'conv-a' },
      { id: 2, conversation_id: 'conv-a' },
    ]);
    await claimDeliverable(env.BLOSSOM_DB, NOW, 25);
    const again = await claimDeliverable(env.BLOSSOM_DB, new Date(NOW_MS + 1000).toISOString(), 25);
    expect(again).toEqual([]);
  });

  it('retryDelayMs follows 1, 5, 15, 60 minutes then hourly', () => {
    expect([1, 2, 3, 4, 5, 6].map(retryDelayMs)).toEqual([60e3, 300e3, 900e3, 3600e3, 3600e3, 3600e3]);
  });

  it('settles only a pending row', async () => {
    await enqueueRows(env.BLOSSOM_DB, [{ id: 1, conversation_id: 'conv-a' }]);
    const { id } = await outboxRow(1);
    expect(await markDone(env.BLOSSOM_DB, id, NOW)).toBe(true);
    expect(await markRetry(env.BLOSSOM_DB, id, { error: 'late', nextAttemptAt: NOW })).toBe(false);
    expect(await markFailed(env.BLOSSOM_DB, id, 'late')).toBe(false);
    expect(await markDone(env.BLOSSOM_DB, id, NOW)).toBe(false);
    const row = await outboxRow(1);
    expect(row.status).toBe('done');
    expect(row.attempts).toBe(1);
    expect(row.done_at).toBe(NOW);
    expect(row.next_attempt_at).toBeNull();
  });

  it('markRetry counts the attempt, records the error and replaces the lease', async () => {
    await enqueueRows(env.BLOSSOM_DB, [{ id: 1, conversation_id: 'conv-a' }]);
    await claimDeliverable(env.BLOSSOM_DB, NOW, 25);
    const { id } = await outboxRow(1);
    const next = new Date(NOW_MS + 60_000).toISOString();
    expect(await markRetry(env.BLOSSOM_DB, id, { error: 'HTTP 500', nextAttemptAt: next })).toBe(true);
    const row = await outboxRow(1);
    expect(row).toMatchObject({ status: 'pending', attempts: 1, last_error: 'HTTP 500', next_attempt_at: next });
  });

  it('a failed row no longer holds back its conversation', async () => {
    await enqueueRows(env.BLOSSOM_DB, [
      { id: 1, conversation_id: 'conv-a' },
      { id: 2, conversation_id: 'conv-a' },
    ]);
    const { id } = await outboxRow(1);
    expect(await markFailed(env.BLOSSOM_DB, id, 'gave up')).toBe(true);
    const row = await outboxRow(1);
    expect(row).toMatchObject({ status: 'failed', attempts: 1, last_error: 'gave up', next_attempt_at: null });
    const claimed = await claimDeliverable(env.BLOSSOM_DB, NOW, 25);
    expect(claimed.map((r) => r.dm_log_id)).toEqual([2]);
  });

  it('reports outbox counts', async () => {
    expect(await getOutboxCounts(env.BLOSSOM_DB)).toEqual({ pending: 0, failed: 0, oldestPendingAt: null });
    await enqueueRows(env.BLOSSOM_DB, [
      { id: 1, conversation_id: 'conv-a' },
      { id: 2, conversation_id: 'conv-b' },
      { id: 3, conversation_id: 'conv-c' },
    ]);
    await markFailed(env.BLOSSOM_DB, (await outboxRow(3)).id, 'x');
    const counts = await getOutboxCounts(env.BLOSSOM_DB);
    expect(counts.pending).toBe(2);
    expect(counts.failed).toBe(1);
    expect(counts.oldestPendingAt).toBe((await outboxRow(1)).created_at);
  });

  it('prunes old done rows and ticket rows with no dm_log', async () => {
    const db = env.BLOSSOM_DB;
    await initDmLogTable(db);
    const kept = await logDm(db, {
      conversationId: 'conv-kept',
      sha256: null,
      direction: 'incoming',
      senderPubkey: 'a'.repeat(64),
      recipientPubkey: 'b'.repeat(64),
      messageType: 'creator_reply',
      content: 'x',
      nostrEventId: null,
    });
    await enqueueRows(db, [
      { id: 1, conversation_id: 'conv-old' },
      { id: 2, conversation_id: 'conv-new' },
      { id: 3, conversation_id: 'conv-pending' },
    ]);
    // done_at as markDone writes it (ISO), so the cutoff is compared in the same format.
    await markDone(db, (await outboxRow(1)).id, new Date(NOW_MS - 31 * DAY_MS).toISOString());
    await markDone(db, (await outboxRow(2)).id, new Date(NOW_MS - 1 * DAY_MS).toISOString());
    await db.prepare("UPDATE zendesk_dm_outbox SET created_at = datetime('now', '-90 days') WHERE dm_log_id = 3").run();
    await upsertTicketRow(db, ticket({ conversation_id: 'conv-kept', last_dm_log_id: kept.id }));
    await upsertTicketRow(db, ticket({ conversation_id: 'conv-gone', ticket_id: 102 }));

    expect(await pruneZendeskDm(db, NOW_MS)).toEqual({ outbox: 1, tickets: 1 });
    expect(await outboxRow(1)).toBeNull();
    expect(await outboxRow(2)).not.toBeNull();
    expect(await outboxRow(3)).not.toBeNull();
    expect(await getTicketRow(db, 'conv-kept')).not.toBeNull();
    expect(await getTicketRow(db, 'conv-gone')).toBeNull();
  });

  it('prunes a done row by its ISO done_at at the 30 day line, down to the hour', async () => {
    const db = env.BLOSSOM_DB;
    await initDmLogTable(db);
    await enqueueRows(db, [
      { id: 11, conversation_id: 'conv-a' },
      { id: 12, conversation_id: 'conv-b' },
    ]);
    await markDone(db, (await outboxRow(11)).id, new Date(NOW_MS - (30 * 24 + 1) * 3600 * 1000).toISOString());
    await markDone(db, (await outboxRow(12)).id, new Date(NOW_MS - (29 * 24 + 23) * 3600 * 1000).toISOString());

    await pruneZendeskDm(db, NOW_MS);

    expect(await outboxRow(11)).toBeNull();
    expect(await outboxRow(12)).not.toBeNull();
  });

  it('state round-trips and upserts', async () => {
    expect(await getState(env.BLOSSOM_DB, 'cursor')).toBeNull();
    await setState(env.BLOSSOM_DB, 'cursor', '5');
    expect(await getState(env.BLOSSOM_DB, 'cursor')).toBe('5');
    await setState(env.BLOSSOM_DB, 'cursor', '9');
    expect(await getState(env.BLOSSOM_DB, 'cursor')).toBe('9');
  });

  it('ticket rows upsert, list while open and mark solved', async () => {
    const db = env.BLOSSOM_DB;
    await upsertTicketRow(db, ticket());
    await upsertTicketRow(db, ticket({ conversation_id: 'conv-b', ticket_id: 103 }));
    await upsertTicketRow(db, ticket({ last_dm_log_id: 7 }));
    expect((await getTicketRow(db, 'conv-a')).last_dm_log_id).toBe(7);
    expect((await listOpenTicketRows(db)).map((r) => r.conversation_id).sort()).toEqual(['conv-a', 'conv-b']);
    expect(await markTicketSolved(db, 'conv-a', NOW, 7)).toBe(true);
    const solved = await getTicketRow(db, 'conv-a');
    expect(solved).toMatchObject({ state: 'solved', solved_at: NOW });
    expect((await listOpenTicketRows(db)).map((r) => r.conversation_id)).toEqual(['conv-b']);
  });

  it('markTicketSolved changes nothing when a delivery moved last_dm_log_id on', async () => {
    const db = env.BLOSSOM_DB;
    await upsertTicketRow(db, ticket({ last_dm_log_id: 5 }));
    await upsertTicketRow(db, ticket({ last_dm_log_id: 9 }));
    expect(await markTicketSolved(db, 'conv-a', NOW, 5)).toBe(false);
    expect(await getTicketRow(db, 'conv-a')).toMatchObject({ state: 'open', solved_at: null });
    expect(await markTicketSolved(db, 'conv-a', NOW, 9)).toBe(true);
    // Already solved: a second call has nothing to change.
    expect(await markTicketSolved(db, 'conv-a', NOW, 9)).toBe(false);
  });

  describe('sync lock', () => {
    const LOCK_MS = 4 * 60 * 1000;

    it('is taken when absent, and refused while another run holds it', async () => {
      const db = env.BLOSSOM_DB;
      const held = await acquireSyncLock(db, NOW_MS);
      expect(held).toBeTruthy();
      expect(await acquireSyncLock(db, NOW_MS)).toBeNull();
      expect(await acquireSyncLock(db, NOW_MS + LOCK_MS - 1)).toBeNull();
      // The refused tries left the holder's lock as it was.
      await releaseSyncLock(db, held);
      expect(await acquireSyncLock(db, NOW_MS)).toBeTruthy();
    });

    it('is taken over once it has expired, four minutes after it was taken', async () => {
      const db = env.BLOSSOM_DB;
      const first = await acquireSyncLock(db, NOW_MS);
      const second = await acquireSyncLock(db, NOW_MS + LOCK_MS);
      expect(second).toBeTruthy();
      expect(second).not.toBe(first);
      // The new holder's lock runs four minutes from its own start.
      expect(await acquireSyncLock(db, NOW_MS + 2 * LOCK_MS - 1)).toBeNull();
    });

    it('carries a token per run, so two runs taking it at the same time get different locks', async () => {
      const db = env.BLOSSOM_DB;
      const first = await acquireSyncLock(db, NOW_MS);
      await releaseSyncLock(db, first);
      const second = await acquireSyncLock(db, NOW_MS);
      expect(second).toBeTruthy();
      expect(second).not.toBe(first);
    });

    it('a release by a run whose lock was taken over leaves the new holder alone', async () => {
      const db = env.BLOSSOM_DB;
      const stale = await acquireSyncLock(db, NOW_MS);
      const current = await acquireSyncLock(db, NOW_MS + LOCK_MS);

      await releaseSyncLock(db, stale);

      expect(await acquireSyncLock(db, NOW_MS + LOCK_MS + 1)).toBeNull();
      await releaseSyncLock(db, current);
      expect(await acquireSyncLock(db, NOW_MS + LOCK_MS + 1)).toBeTruthy();
    });

    it('a malformed lock value is treated as expired rather than held for good', async () => {
      const db = env.BLOSSOM_DB;
      await setState(db, 'sync_lock', 'not json');
      expect(await acquireSyncLock(db, NOW_MS)).toBeTruthy();
    });
  });

  it('is idempotent to initialise twice', async () => {
    await initZendeskDmTables(env.BLOSSOM_DB);
    await initZendeskDmTables(env.BLOSSOM_DB);
  });
});
