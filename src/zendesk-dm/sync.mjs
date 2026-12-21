// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Zendesk DM alert sync entry point: reads the off/test/on switch, keeps a forward-only cursor over dm_log
// ABOUTME: and queues new creator replies for delivery; never throws, failures are logged and summarized

import { initDmLogTable, TYPED_MESSAGE_CUTOFF } from '../nostr/dm-store.mjs';
import { resolveSecret } from '../relay-admin-transport.mjs';
import { createZendeskClient, isFinished, isZendeskSubdomain, safeUpdate, stopsTick, ZendeskError } from './client.mjs';
import { readZendeskDmConfig } from './config.mjs';
import { loadAccountStatus } from './account-status.mjs';
import { deliver } from './deliver.mjs';
import {
  acquireSyncLock,
  countOpenTickets,
  enqueueRows,
  getOutboxCounts,
  getState,
  getTicketRow,
  initZendeskDmTables,
  listOpenTicketRows,
  markTicketSolved,
  moveTicketState,
  pruneZendeskDm,
  releaseSyncLock,
  setState,
  setStates,
} from './store.mjs';
import { solveNote } from './format.mjs';

// Rows read from dm_log per tick. A bigger backlog is worked off over the
// following ticks, continuing from the cursor.
const SCAN_LIMIT = 500;

const SECRET_NAMES = ['ZENDESK_DM_SUBDOMAIN', 'ZENDESK_DM_EMAIL', 'ZENDESK_DM_API_TOKEN'];

// Retention works in days, so pruning every 5-minute tick buys nothing.
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function parseMode(value) {
  const mode = String(value ?? '').trim().toLowerCase();
  return mode === 'test' || mode === 'on' ? mode : 'off';
}

export function parseAllowlist(value) {
  const set = new Set();
  for (const entry of String(value ?? '').split(',')) {
    const hex = entry.trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(hex)) set.add(hex);
  }
  return set;
}

function emptySummary(mode) {
  return {
    mode,
    enqueued: 0,
    delivered: 0,
    retrying: 0,
    failed: 0,
    solved: 0,
    reset: false,
    skipped: 0,
    stoppedEarly: false,
    // Another run held the single-run lock, so this one did nothing.
    locked: false,
    // Names of the config bindings that are missing or malformed; set only
    // when that stopped the run.
    configProblems: undefined,
  };
}

function isTyped(row) {
  return row.direction === 'incoming'
    && row.message_type === 'creator_reply'
    && row.created_at >= TYPED_MESSAGE_CUTOFF;
}

// Forward-only: a first enabled run, or the first run after the switch was off,
// jumps the cursor to the end of dm_log so messages from the gap never page
// anyone. Rows already in the outbox are kept and still delivered.
//
// MAX(id) is read first and the count is bounded by it, so a row logged while
// this runs lands above the new cursor and is enqueued by the next scan rather
// than lost. The four keys are written in one batch, so a failure part way
// can't leave the cursor moved with the module still marked disabled.
async function resetCursor(db, nowMs) {
  const stored = await getState(db, 'cursor');
  const max = Number((await db.prepare('SELECT MAX(id) AS m FROM dm_log').first())?.m ?? 0);
  let skipped = 0;
  if (stored !== null) {
    const row = await db.prepare(`
      SELECT COUNT(*) AS n FROM dm_log
      WHERE id > ? AND id <= ? AND direction = 'incoming' AND message_type = 'creator_reply' AND created_at >= ?
    `).bind(Number(stored), max, TYPED_MESSAGE_CUTOFF).first();
    skipped = row?.n ?? 0;
  }
  await setStates(db, {
    cursor: String(max),
    disabled: '0',
    last_reset_at: new Date(nowMs).toISOString(),
    last_reset_skipped: String(skipped),
  });
  console.log(`[ZENDESK-DM] cursor reset, skipped ${skipped} typed message(s) from while alerts were off`);
  return skipped;
}

async function enqueueNew(env, db, mode) {
  const cursor = Number(await getState(db, 'cursor') ?? 0);
  const { results } = await db.prepare(`
    SELECT id, conversation_id, direction, message_type, sender_pubkey, created_at
    FROM dm_log WHERE id > ? ORDER BY id LIMIT ?
  `).bind(cursor, SCAN_LIMIT).all();
  if (!results.length) return 0;

  const allowlist = mode === 'test' ? parseAllowlist(env.ZENDESK_DM_TEST_PUBKEYS) : null;
  const wanted = results.filter((row) => isTyped(row)
    && (!allowlist || allowlist.has(String(row.sender_pubkey).toLowerCase())));
  const enqueued = await enqueueRows(db, wanted.map((row) => ({ id: row.id, conversation_id: row.conversation_id })));

  // Advance over everything scanned, typed or not, so it is never re-read.
  await setState(db, 'cursor', String(results[results.length - 1].id));
  return enqueued;
}

/**
 * Whether Messages has answered a conversation. Timestamps are dm_log's
 * CURRENT_TIMESTAMP text, so they compare as text. There is no age window: a
 * ticket stays open until someone answers, however old the message is.
 *
 * @param {{lastTypedAt: string|null, lastReplyAt: string|null, noReplyNeededAt: string|null}} input
 * @returns {false|'reply'|'no_reply_needed'}
 */
export function isAnswered({ lastTypedAt, lastReplyAt, noReplyNeededAt }) {
  if (!lastTypedAt) return false;
  if (lastReplyAt && lastTypedAt <= lastReplyAt) return 'reply';
  if (noReplyNeededAt && lastTypedAt <= noReplyNeededAt) return 'no_reply_needed';
  return false;
}

async function conversationAnswerState(db, conversationId) {
  const row = await db.prepare(`
    SELECT
      MAX(CASE WHEN direction = 'incoming' AND message_type = 'creator_reply' AND created_at >= ? THEN created_at END) AS last_typed_at,
      MAX(CASE WHEN message_type = 'moderator_reply' THEN created_at END) AS last_reply_at,
      (SELECT no_reply_needed_at FROM dm_conversation_reply_state WHERE conversation_id = ?) AS no_reply_needed_at
    FROM dm_log WHERE conversation_id = ?
  `).bind(TYPED_MESSAGE_CUTOFF, conversationId, conversationId).first();
  return {
    lastTypedAt: row?.last_typed_at ?? null,
    lastReplyAt: row?.last_reply_at ?? null,
    noReplyNeededAt: row?.no_reply_needed_at ?? null,
  };
}

// The option values the solve sets on the Category and Issue drop-downs.
const CATEGORY_VALUE = 'trust___safety';
const ISSUE_VALUE = 'moderation_dm';

// The solve, built from a read of the ticket. `tags` replaces the whole tag
// list, so it is the live list less dm_reply_not_sent (the conversation is
// answered), plus the option tags of the two drop-downs set here, so the list
// never contradicts the fields.
function solveUpdate(live, config, reason) {
  return {
    status: 'solved',
    custom_fields: [
      { id: config.categoryField, value: CATEGORY_VALUE },
      { id: config.issueField, value: ISSUE_VALUE },
    ],
    tags: [...new Set([...live.tags.filter((tag) => tag !== 'dm_reply_not_sent'), CATEGORY_VALUE, ISSUE_VALUE])],
    comment: { body: solveNote(reason), public: false },
  };
}

async function hasPendingDelivery(db, conversationId) {
  const row = await db.prepare(
    "SELECT 1 AS found FROM zendesk_dm_outbox WHERE conversation_id = ? AND status = 'pending' LIMIT 1"
  ).bind(conversationId).first();
  return Boolean(row);
}

// The retry of a corrective reopen that failed (a row in state 'reopen' whose
// conversation is not answered). A ticket Zendesk no longer takes updates for
// (gone or closed) has nothing to reopen: the row goes back to 'open', and the
// next message opens a follow-up. Otherwise the ticket is reopened and the row
// goes back to 'open'. Any failure throws, with the row still 'reopen'.
async function retryReopen({ db, client, row }) {
  const { conversation_id: conversationId, ticket_id: ticketId, last_dm_log_id: seenDmLogId } = row;
  const live = await client.getTicket(ticketId);
  if (!isFinished(live)) {
    await client.updateTicket(ticketId, { status: 'open' });
    console.log(`[ZENDESK-DM] reopened ticket ${ticketId} after an earlier failed reopen (conversation ${conversationId})`);
  }
  await moveTicketState(db, conversationId, 'reopen', 'open', seenDmLogId);
}

// Solve the tickets whose conversation Messages has answered. Level-triggered:
// a failure leaves the row open and the next tick tries again. It never solves
// past a delivery it did not see: a conversation with an undelivered message is
// skipped, the row is only marked solved if its last_dm_log_id is still the one
// read before the Zendesk call, and if a delivery landed in between, the ticket
// is reopened straight away. Zendesk trouble (429, timeout, 5xx, 401, 403) ends the step
// for this tick rather than spending every remaining row on it.
async function reconcile({ config, db, client, nowMs, budgetMs, clock, tickStart, summary }) {
  const result = { solved: 0 };
  const nowIso = new Date(nowMs).toISOString();
  for (const row of await listOpenTicketRows(db)) {
    if (clock() - tickStart >= budgetMs) {
      summary.stoppedEarly = true;
      break;
    }
    const { conversation_id: conversationId, ticket_id: ticketId, last_dm_log_id: seenDmLogId } = row;
    let stop = false;
    try {
      if (await hasPendingDelivery(db, conversationId)) continue;
      const reason = isAnswered(await conversationAnswerState(db, conversationId));
      if (!reason) {
        // A 'reopen' row is a ticket a delivery landed on while it was being
        // solved, and the corrective reopen failed. Nothing else retries it.
        if (row.state === 'reopen') {
          try {
            await retryReopen({ db, client, row });
          } catch (err) {
            console.error(`[ZENDESK-DM] could not reopen ticket ${ticketId} (conversation ${conversationId}), will retry: ${err instanceof ZendeskError ? err.message.slice(0, 200) : (err?.name || 'Error')}`);
            if (stopsTick(err)) stop = true;
          }
        }
        if (stop) {
          console.warn('[ZENDESK-DM] Zendesk is down or refusing us, leaving the remaining solves for the next tick');
          summary.stoppedEarly = true;
          break;
        }
        continue;
      }

      // Read first: the solve's tag list is built from the live tags. A
      // ticket the read shows gone, closed or deleted, which Zendesk never
      // lets anyone update again, is settled with no update. Zendesk trouble
      // on the read stops the step; any other failed read leaves the row open.
      let live;
      try {
        live = await client.getTicket(ticketId);
      } catch (err) {
        if (stopsTick(err)) stop = true;
        throw err;
      }
      let gone = isFinished(live);
      if (!gone) {
        try {
          // null: a 409, then a re-read that found the ticket finished.
          gone = !(await safeUpdate(client, ticketId, live, (current) => solveUpdate(current, config, reason)));
        } catch (err) {
          if (!(err instanceof ZendeskError)) throw err;
          // Zendesk down or refusing us: leave the row open and stop for this
          // tick, with no fallback lookup that would meet the same answer.
          if (stopsTick(err)) {
            stop = true;
            throw err;
          }
          // A second 409: the ticket changed under both tries, so it is live.
          // Never proof it is finished; the next tick tries again.
          if (err.status === 409) throw err;
          // Any other 4xx (a 404, or a 422 for a ticket closed since the read)
          // costs one more call to find out whether the ticket is finished, so
          // it is not retried every tick for good. Only the lookup's answer
          // settles the row: a 404 page from a wrong host proves nothing. A
          // failed lookup keeps the original error, and stops the step if it
          // was Zendesk trouble.
          try {
            gone = isFinished(await client.getTicket(ticketId));
          } catch (lookupErr) {
            if (stopsTick(lookupErr)) stop = true;
          }
          if (!gone) throw err;
        }
      }

      if (await markTicketSolved(db, conversationId, nowIso, seenDmLogId)) {
        if (gone) console.log(`[ZENDESK-DM] ticket ${ticketId} is gone or closed, marked its row solved (conversation ${conversationId})`);
        else {
          result.solved += 1;
          console.log(`[ZENDESK-DM] solved ticket ${ticketId} (${reason}) for conversation ${conversationId}`);
        }
      } else if (!gone) {
        // The guard also fails when an overlapping run already solved the row
        // at the same id, which needs nothing. Reopen only when a delivery
        // moved the row on: its message is on a solved ticket, row says open.
        const current = await getTicketRow(db, conversationId);
        if (current?.state === 'open' && current.last_dm_log_id !== seenDmLogId) {
          console.warn(`[ZENDESK-DM] a delivery landed while solving ticket ${ticketId}, reopening it (conversation ${conversationId})`);
          try {
            await client.updateTicket(ticketId, { status: 'open' });
          } catch (err) {
            console.error(`[ZENDESK-DM] could not reopen ticket ${ticketId} after a concurrent delivery (conversation ${conversationId}): ${err instanceof ZendeskError ? err.message.slice(0, 200) : (err?.name || 'Error')}`);
            // Marked so a later tick retries the reopen: the ticket is solved
            // in Zendesk while the row says open and unanswered, which the
            // loop would otherwise skip for good. Guarded on the row read
            // above, so a newer delivery's 'open' is never overwritten.
            await moveTicketState(db, conversationId, 'open', 'reopen', current.last_dm_log_id);
            if (stopsTick(err)) stop = true;
          }
        }
      }
    } catch (err) {
      const code = err?.code ? ` code=${err.code}` : '';
      const detail = err instanceof ZendeskError ? err.message.slice(0, 200) : (err?.name || 'Error');
      console.error(`[ZENDESK-DM] could not solve ticket ${ticketId} (conversation ${conversationId}): ${detail}${code}`);
    }
    if (stop) {
      console.warn('[ZENDESK-DM] Zendesk is down or refusing us, leaving the remaining solves for the next tick');
      summary.stoppedEarly = true;
      break;
    }
  }
  return result;
}

// Prune at most once a day. Also prunes when it never has, or when nowMs is
// before the last prune (a clock that moved back), so a bad value can't stop
// retention for good.
async function pruneDaily(db, nowMs) {
  const last = Date.parse((await getState(db, 'last_prune_at')) ?? '');
  if (Number.isFinite(last) && nowMs >= last && nowMs - last < PRUNE_INTERVAL_MS) return;
  await pruneZendeskDm(db, nowMs);
  await setState(db, 'last_prune_at', new Date(nowMs).toISOString());
}

/**
 * Read-only summary for the status route. No Zendesk calls, no secrets, no
 * pubkeys or message text.
 *
 * @param {object} env
 */
export async function getZendeskDmStatus(env) {
  const db = env.BLOSSOM_DB;
  await initZendeskDmTables(db);
  const counts = await getOutboxCounts(db);
  const number = async (key) => {
    const value = await getState(db, key);
    return value === null ? null : Number(value);
  };
  return {
    mode: parseMode(env.ZENDESK_DM_ALERTS),
    pending: counts.pending,
    failed: counts.failed,
    oldestPendingAt: counts.oldestPendingAt,
    cursor: await number('cursor'),
    lastResetAt: await getState(db, 'last_reset_at'),
    lastResetSkipped: await number('last_reset_skipped'),
    openTickets: await countOpenTickets(db),
  };
}

/**
 * One cron tick. Never throws.
 *
 * @param {object} env
 * @param {object} [options]
 * @param {object} [options.client] Zendesk client; built from the secret bindings when omitted
 * @param {() => Promise<(hex: string) => string>} [options.accountStatus] loader for the status lookup
 */
export async function runZendeskDmSync(env, {
  client,
  accountStatus,
  nowMs = Date.now(),
  budgetMs = 60000,
  clock = Date.now,
} = {}) {
  const mode = parseMode(env?.ZENDESK_DM_ALERTS);
  const summary = emptySummary(mode);
  try {
    // One deadline for the whole tick: deliver and reconcile both stop
    // starting new work once budgetMs has passed since here.
    const tickStart = clock();
    const db = env?.BLOSSOM_DB;
    if (!db) {
      summary.error = 'BLOSSOM_DB binding is missing';
      console.error(`[ZENDESK-DM] ${summary.error}`);
      return summary;
    }
    await initZendeskDmTables(db);

    if (mode === 'off') {
      await setState(db, 'disabled', '1');
      return summary;
    }

    let zendesk = client;
    if (!zendesk) {
      // Trimmed: a stray newline from a pasted secret would break the host or
      // the Authorization header, and a blank value is no value.
      const values = (await Promise.all(SECRET_NAMES.map((name) => resolveSecret(env[name]))))
        .map((value) => (typeof value === 'string' ? value.trim() : value));
      const missing = SECRET_NAMES.filter((_name, i) => !values[i]);
      if (missing.length) {
        console.log(`[ZENDESK-DM] not syncing, missing secret binding(s): ${missing.join(', ')}`);
        return summary;
      }
      // Checked before the lock and the cursor, like the bindings above. Only
      // the name is logged, never the value.
      if (!isZendeskSubdomain(values[0])) {
        console.error('[ZENDESK-DM] not syncing, ZENDESK_DM_SUBDOMAIN must be the bare subdomain (the part before .zendesk.com)');
        return summary;
      }
      zendesk = createZendeskClient({ subdomain: values[0], email: values[1], token: values[2] });
    }

    // One run at a time. Cron runs can overlap, and every race the guards
    // below handle (the corrective reopen, solving over a delivery, the
    // cursor) needs two at once. The lock expires after SYNC_LOCK_MS, so a run
    // that died blocks at most one tick; the guards stay as the backstop for
    // a run that outlives it.
    const lock = await acquireSyncLock(db, nowMs);
    if (!lock) {
      summary.locked = true;
      console.log('[ZENDESK-DM] another sync run holds the lock, skipping this tick');
      return summary;
    }
    try {
      // One check of every id before any step. A run that can't deliver and
      // solve both does neither, and leaves the cursor and outbox alone: the
      // cursor stays where it is, so every typed message logged meanwhile is
      // scanned and delivered on the first run after the config is fixed.
      const { config, problems } = readZendeskDmConfig(env);
      if (problems.length) {
        summary.configProblems = problems;
        console.error(`[ZENDESK-DM] not syncing, missing or malformed config: ${problems.join(', ')}`);
        return summary;
      }

      // Every step below reads dm_log, which may not exist yet on a fresh
      // deploy. Created once here rather than in each step.
      await initDmLogTable(db);

      if ((await getState(db, 'cursor')) === null || (await getState(db, 'disabled')) === '1') {
        summary.skipped = await resetCursor(db, nowMs);
        summary.reset = true;
      }

      summary.enqueued = await enqueueNew(env, db, mode);

      const ctx = {
        config,
        db,
        client: zendesk,
        loadStatus: accountStatus ?? (() => loadAccountStatus(env)),
        mode,
        nowMs,
        budgetMs,
        clock,
        tickStart,
        summary,
      };
      const { zendeskDown, ...delivered } = await deliver(ctx);
      Object.assign(summary, delivered);
      // Zendesk just refused or failed the delivery, so a solve would meet the
      // same answer. Only the time budget stopping delivery still lets it run.
      if (zendeskDown) console.warn('[ZENDESK-DM] Zendesk is down or refusing us, not solving tickets this tick');
      else Object.assign(summary, await reconcile(ctx));
      await pruneDaily(db, nowMs);
    } finally {
      // A failed release only means the lock runs out on its own, and must not
      // hide the error that ended the run.
      try {
        await releaseSyncLock(db, lock);
      } catch (err) {
        console.error(`[ZENDESK-DM] could not release the sync lock, it expires on its own: ${err?.name || 'Error'}`);
      }
    }
  } catch (err) {
    summary.error = err?.message ?? String(err);
    console.error(`[ZENDESK-DM] sync failed: ${summary.error}`);
  }
  return summary;
}
