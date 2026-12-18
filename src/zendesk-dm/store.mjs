// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: D1 storage for the Zendesk DM alerts: outbox, conversation-to-ticket map and module state
// ABOUTME: Created in code as well as in migrations/015-zendesk-dm.sql, because CI deploys without running migrations

export const MAX_ATTEMPTS = 10;
// How long a claimed row is held back from other runs. Above the cron interval
// (5 minutes) and any one delivery, so an overlapping run never takes a row
// that a live run is still working on, yet a run that died mid-row is retried
// by the next one after this.
export const LEASE_MS = 5 * 60 * 1000;

const RETRY_DELAYS_MS = [1, 5, 15, 60].map((minutes) => minutes * 60 * 1000);
const ENQUEUE_CHUNK = 50;
// Done outbox rows are kept this long.
const DONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// Same DDL as migrations/015-zendesk-dm.sql. Keep the two in step.
const DDL = [
  `CREATE TABLE IF NOT EXISTS zendesk_dm_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dm_log_id INTEGER NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    last_error TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    done_at TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS idx_zendesk_dm_outbox_pending ON zendesk_dm_outbox(status, next_attempt_at)',
  `CREATE TABLE IF NOT EXISTS zendesk_dm_tickets (
    conversation_id TEXT PRIMARY KEY,
    ticket_id INTEGER NOT NULL,
    requester_id INTEGER NOT NULL,
    last_dm_log_id INTEGER NOT NULL,
    state TEXT NOT NULL,
    opened_at TEXT,
    solved_at TEXT,
    updated_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS zendesk_dm_state (
    key TEXT PRIMARY KEY,
    value TEXT
  )`,
];

/**
 * Create the Zendesk DM tables if they don't exist.
 *
 * zendesk_dm_outbox is one row per dm_log row to deliver, the ledger and the
 * queue in one. zendesk_dm_tickets maps a conversation to its Zendesk ticket.
 * zendesk_dm_state holds the sync cursor and the kill switches, so all of the
 * module's state sits in its own tables.
 *
 * @param {D1Database} db
 */
export async function initZendeskDmTables(db) {
  await db.batch(DDL.map((sql) => db.prepare(sql)));
}

/**
 * @param {D1Database} db
 * @param {string} key
 * @returns {Promise<string|null>}
 */
export async function getState(db, key) {
  const row = await db.prepare('SELECT value FROM zendesk_dm_state WHERE key = ?').bind(key).first();
  return row?.value ?? null;
}

/**
 * @param {D1Database} db
 * @param {string} key
 * @param {string} value
 */
export async function setState(db, key, value) {
  await stateStatement(db, key, value).run();
}

/**
 * Write several state keys in one batch, so they land together or not at all.
 *
 * @param {D1Database} db
 * @param {Record<string, string>} values
 */
export async function setStates(db, values) {
  await db.batch(Object.entries(values).map(([key, value]) => stateStatement(db, key, value)));
}

// How long a sync run holds the single-run lock. Under the 5-minute cron, so a
// run that died holds it for at most one tick, and under LEASE_MS, so a run
// that outlives its lock still finds the rows it claimed leased.
export const SYNC_LOCK_MS = 4 * 60 * 1000;
const SYNC_LOCK_KEY = 'sync_lock';

/**
 * Take the single-run lock, a zendesk_dm_state row, in one statement: insert
 * it when absent, or take it over when it has expired. A value that is not the
 * lock's JSON counts as expired, so a bad row can't hold the lock for good.
 *
 * @param {D1Database} db
 * @param {number} nowMs
 * @returns {Promise<string|null>} the lock as held (pass it to releaseSyncLock),
 *   or null while another run holds it
 */
export async function acquireSyncLock(db, nowMs) {
  const held = JSON.stringify({ token: crypto.randomUUID(), until: nowMs + SYNC_LOCK_MS });
  const result = await db.prepare(`
    INSERT INTO zendesk_dm_state (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
    WHERE CAST(COALESCE(
      CASE WHEN json_valid(zendesk_dm_state.value) THEN json_extract(zendesk_dm_state.value, '$.until') END,
      0
    ) AS INTEGER) <= ?
  `).bind(SYNC_LOCK_KEY, held, nowMs).run();
  return (result?.meta?.changes ?? 0) > 0 ? held : null;
}

/**
 * Release the lock, but only if it is still the one this run took: once it
 * has expired another run may hold it, and that run's lock must stay.
 *
 * @param {D1Database} db
 * @param {string} held what acquireSyncLock returned
 */
export async function releaseSyncLock(db, held) {
  await db.prepare('DELETE FROM zendesk_dm_state WHERE key = ? AND value = ?')
    .bind(SYNC_LOCK_KEY, held).run();
}

function stateStatement(db, key, value) {
  return db.prepare(`
    INSERT INTO zendesk_dm_state (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).bind(key, value);
}

/**
 * Queue dm_log rows for delivery. A row already queued is left alone, so the
 * sync can re-scan a range safely.
 *
 * @param {D1Database} db
 * @param {Array<{id: number, conversation_id: string}>} rows
 * @returns {Promise<number>} rows newly inserted
 */
export async function enqueueRows(db, rows) {
  let inserted = 0;
  for (let i = 0; i < rows.length; i += ENQUEUE_CHUNK) {
    const chunk = rows.slice(i, i + ENQUEUE_CHUNK);
    const results = await db.batch(chunk.map((row) => db.prepare(
      'INSERT OR IGNORE INTO zendesk_dm_outbox (dm_log_id, conversation_id) VALUES (?, ?)'
    ).bind(row.id, row.conversation_id)));
    for (const result of results) inserted += result?.meta?.changes ?? 0;
  }
  return inserted;
}

/**
 * Take the rows to deliver now, and lease them.
 *
 * Candidates are pending rows whose backoff has passed, oldest first, minus any
 * row with an earlier pending row in its conversation: a conversation's
 * messages go out in order, so a row waiting on a retry (or leased by a live
 * run) holds the later ones back. A failed row no longer holds anything back.
 *
 * Each candidate is then leased with a conditional UPDATE that pushes its
 * next_attempt_at out by LEASE_MS, and only the rows that UPDATE changed are
 * returned. Two overlapping runs therefore never get the same row. The lease is
 * replaced by markRetry and cleared by markDone and markFailed.
 *
 * @param {D1Database} db
 * @param {string} nowIso
 * @param {number} limit
 * @returns {Promise<Array<Object>>} outbox rows, oldest first
 */
export async function claimDeliverable(db, nowIso, limit) {
  const { results } = await db.prepare(`
    SELECT o.* FROM zendesk_dm_outbox o
    WHERE o.status = 'pending'
      AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= ?)
      AND NOT EXISTS (
        SELECT 1 FROM zendesk_dm_outbox earlier
        WHERE earlier.conversation_id = o.conversation_id
          AND earlier.status = 'pending'
          AND earlier.id < o.id
      )
    ORDER BY o.id ASC
    LIMIT ?
  `).bind(nowIso, limit).all();

  const leaseUntil = new Date(Date.parse(nowIso) + LEASE_MS).toISOString();
  const claimed = [];
  for (const row of results ?? []) {
    const leased = await db.prepare(`
      UPDATE zendesk_dm_outbox SET next_attempt_at = ?
      WHERE id = ? AND status = 'pending'
        AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
    `).bind(leaseUntil, row.id, nowIso).run();
    if ((leased?.meta?.changes ?? 0) > 0) claimed.push({ ...row, next_attempt_at: leaseUntil });
  }
  return claimed;
}

async function settlePending(db, assignments, values, id) {
  const result = await db.prepare(`
    UPDATE zendesk_dm_outbox
    SET ${assignments}
    WHERE id = ? AND status = 'pending'
  `).bind(...values, id).run();
  return (result?.meta?.changes ?? 0) > 0;
}

/**
 * Mark a row delivered. Every settle is guarded on status = 'pending', so a
 * result that arrives after another run settled the row is dropped, and
 * attempts counts up in SQL for the same reason.
 *
 * @returns {Promise<boolean>} whether the row changed
 */
export function markDone(db, id, nowIso) {
  return settlePending(db, `
    status = 'done', attempts = attempts + 1, done_at = ?,
    last_error = NULL, next_attempt_at = NULL
  `, [nowIso], id);
}

/**
 * Keep a row pending with its error and its next try.
 *
 * @returns {Promise<boolean>} whether the row changed
 */
export function markRetry(db, id, { error, nextAttemptAt }) {
  return settlePending(db, `
    attempts = attempts + 1, last_error = ?, next_attempt_at = ?
  `, [error, nextAttemptAt], id);
}

/**
 * Give up on a row. It stays for an operator to look at.
 *
 * @returns {Promise<boolean>} whether the row changed
 */
export function markFailed(db, id, error) {
  return settlePending(db, `
    status = 'failed', attempts = attempts + 1, last_error = ?, next_attempt_at = NULL
  `, [error], id);
}

/**
 * Delay before retrying a row: 1, 5, 15, 60 minutes, then hourly.
 *
 * @param {number} attempts - attempts made so far, including the failed one
 * @returns {number} milliseconds
 */
export function retryDelayMs(attempts) {
  const index = Math.max(0, attempts - 1);
  return RETRY_DELAYS_MS[Math.min(index, RETRY_DELAYS_MS.length - 1)];
}

/**
 * @param {D1Database} db
 * @param {string} conversationId
 * @returns {Promise<Object|null>}
 */
export async function getTicketRow(db, conversationId) {
  return (await db.prepare('SELECT * FROM zendesk_dm_tickets WHERE conversation_id = ?')
    .bind(conversationId).first()) ?? null;
}

/**
 * Insert or replace a conversation's ticket row.
 *
 * @param {D1Database} db
 * @param {{conversation_id: string, ticket_id: number, requester_id: number,
 *   last_dm_log_id: number, state: string, opened_at?: string|null,
 *   solved_at?: string|null}} row
 */
export async function upsertTicketRow(db, row) {
  await db.prepare(`
    INSERT INTO zendesk_dm_tickets (
      conversation_id, ticket_id, requester_id, last_dm_log_id, state,
      opened_at, solved_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(conversation_id) DO UPDATE SET
      ticket_id = excluded.ticket_id,
      requester_id = excluded.requester_id,
      last_dm_log_id = excluded.last_dm_log_id,
      state = excluded.state,
      opened_at = excluded.opened_at,
      solved_at = excluded.solved_at,
      updated_at = CURRENT_TIMESTAMP
  `).bind(
    row.conversation_id,
    row.ticket_id,
    row.requester_id,
    row.last_dm_log_id,
    row.state,
    row.opened_at ?? null,
    row.solved_at ?? null,
  ).run();
}

/**
 * @param {D1Database} db
 * @returns {Promise<Array<Object>>} ticket rows not yet solved
 */
export async function listOpenTicketRows(db) {
  const { results } = await db.prepare(
    "SELECT * FROM zendesk_dm_tickets WHERE state != 'solved' ORDER BY conversation_id"
  ).all();
  return results ?? [];
}

/**
 * Move a conversation's row between 'open' and 'reopen', but only while it is
 * still in `from` at the last delivery the caller read, so a delivery that
 * landed since (which writes 'open' and a newer id) is never overwritten.
 *
 * @param {D1Database} db
 * @param {string} conversationId
 * @param {'open'|'reopen'} from
 * @param {'open'|'reopen'} to
 * @param {number} expectedLastDmLogId
 * @returns {Promise<boolean>} whether the row changed
 */
export async function moveTicketState(db, conversationId, from, to, expectedLastDmLogId) {
  const result = await db.prepare(`
    UPDATE zendesk_dm_tickets
    SET state = ?, updated_at = CURRENT_TIMESTAMP
    WHERE conversation_id = ? AND state = ? AND last_dm_log_id = ?
  `).bind(to, conversationId, from, expectedLastDmLogId).run();
  return (result?.meta?.changes ?? 0) > 0;
}

/**
 * Mark a conversation's ticket solved, but only if it is still open (or waiting
 * on its corrective reopen, state 'reopen') and still
 * at the last delivery the caller saw. Two cron runs can overlap, so a delivery
 * that landed after the caller looked must not be solved over.
 *
 * @param {D1Database} db
 * @param {string} conversationId
 * @param {string} nowIso
 * @param {number} expectedLastDmLogId the row's last_dm_log_id when the caller read it
 * @returns {Promise<boolean>} whether the row changed
 */
export async function markTicketSolved(db, conversationId, nowIso, expectedLastDmLogId) {
  const result = await db.prepare(`
    UPDATE zendesk_dm_tickets
    SET state = 'solved', solved_at = ?, updated_at = CURRENT_TIMESTAMP
    WHERE conversation_id = ? AND state IN ('open', 'reopen') AND last_dm_log_id = ?
  `).bind(nowIso, conversationId, expectedLastDmLogId).run();
  return (result?.meta?.changes ?? 0) > 0;
}

/**
 * @param {D1Database} db
 * @returns {Promise<number>} ticket rows still open, including those in state
 *   'reopen' (the ticket was solved in Zendesk and still has to be reopened)
 */
export async function countOpenTickets(db) {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM zendesk_dm_tickets WHERE state IN ('open', 'reopen')").first();
  return row?.n ?? 0;
}

/**
 * Retention. Done outbox rows go after 30 days. Ticket rows go once their
 * conversation has no dm_log row left, so this follows dm_log's own retention
 * and never keeps a pubkey pairing the DM log has dropped. Pending and failed
 * outbox rows are kept: they are work or evidence an operator still needs.
 *
 * The ticket delete reads dm_log, so the caller makes sure it exists: the sync
 * creates it once per tick before any step runs.
 *
 * @param {D1Database} db
 * @param {number} nowMs
 * @returns {Promise<{outbox: number, tickets: number}>}
 */
export async function pruneZendeskDm(db, nowMs) {
  // done_at is the ISO string markDone wrote, so the cutoff is ISO too: text
  // comparison against SQLite's datetime() format would be off by the 'T'.
  const cutoff = new Date(nowMs - DONE_RETENTION_MS).toISOString();
  const outbox = await db.prepare(`
    DELETE FROM zendesk_dm_outbox
    WHERE status = 'done' AND done_at < ?
  `).bind(cutoff).run();
  const tickets = await db.prepare(`
    DELETE FROM zendesk_dm_tickets
    WHERE conversation_id NOT IN (SELECT conversation_id FROM dm_log)
  `).run();
  return { outbox: outbox.meta.changes, tickets: tickets.meta.changes };
}

/**
 * @param {D1Database} db
 * @returns {Promise<{pending: number, failed: number, oldestPendingAt: string|null}>}
 */
export async function getOutboxCounts(db) {
  const row = await db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
      COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
      MIN(CASE WHEN status = 'pending' THEN created_at END) AS oldest_pending_at
    FROM zendesk_dm_outbox
  `).first();
  return {
    pending: row?.pending ?? 0,
    failed: row?.failed ?? 0,
    oldestPendingAt: row?.oldest_pending_at ?? null,
  };
}
