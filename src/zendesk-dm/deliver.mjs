// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Zendesk DM alert delivery: turns claimed outbox rows into tickets (or private notes on the open ticket)
// ABOUTME: Guards against duplicate tickets by external id, never updates an existing user, and retries with backoff

import { TYPED_MESSAGE_CUTOFF } from '../nostr/dm-store.mjs';
import { isFinished, safeUpdate, stopsTick, ZendeskError } from './client.mjs';
import {
  claimDeliverable,
  getTicketRow,
  markDone,
  markFailed,
  markRetry,
  MAX_ATTEMPTS,
  retryDelayMs,
  upsertTicketRow,
} from './store.mjs';
import {
  lastSentKind,
  messageNote,
  messagesLink,
  messageTags,
  REPLACEABLE_TAGS,
  ticketSubject,
  toNpub,
} from './format.mjs';

// Outbox rows taken per tick.
const BATCH = 25;
const STATUSES = new Set(['active', 'suspended', 'banned', 'unknown']);
const SENT_TYPES = ['moderation_notice', 'report_outcome', 'community_warning', 'moderator_reply'];
const MAX_ERROR_LENGTH = 200;
// Longest a Retry-After can park a row, so a huge header can neither overflow
// the date nor hold a conversation back for more than an hour.
const MAX_RETRY_DELAY_MS = 60 * 60 * 1000;

// The status lookup degrades to 'unknown' on any failure, and anything outside
// the four known values reads as 'unknown' too, so a stray status tag that
// REPLACEABLE_TAGS would never remove can't reach a ticket.
async function loadStatusLookup(loadStatus) {
  let lookup;
  try {
    lookup = await loadStatus();
  } catch (err) {
    console.warn(`[ZENDESK-DM] account status lookup failed, tagging tickets unknown: ${err?.name || 'Error'}`);
    return () => 'unknown';
  }
  return (hex) => {
    try {
      const status = lookup(hex);
      return STATUSES.has(status) ? status : 'unknown';
    } catch {
      return 'unknown';
    }
  };
}

async function lastSentBefore(db, conversationId, dmLogId) {
  const row = await db.prepare(`
    SELECT message_type FROM dm_log
    WHERE conversation_id = ? AND id < ? AND message_type IN (${SENT_TYPES.map(() => '?').join(', ')})
    ORDER BY id DESC LIMIT 1
  `).bind(conversationId, dmLogId, ...SENT_TYPES).first();
  return lastSentKind(row?.message_type);
}

async function hasEarlierTyped(db, conversationId, dmLogId) {
  const row = await db.prepare(`
    SELECT 1 AS found FROM dm_log
    WHERE conversation_id = ? AND id < ?
      AND direction = 'incoming' AND message_type = 'creator_reply' AND created_at >= ?
    LIMIT 1
  `).bind(conversationId, dmLogId, TYPED_MESSAGE_CUTOFF).first();
  return Boolean(row);
}

// Find the person's Zendesk user by npub, or create one. An existing user is
// used exactly as it is: there is no update call anywhere in this module, and
// the create is a plain POST, never create_or_update. A 422 from the create
// means someone else created them in between, so search once more.
async function findOrCreateRequester(client, npub) {
  const found = await client.findUserByExternalId(npub);
  if (found) return found.id;
  try {
    return (await client.createEndUser({ name: npub, externalId: npub })).id;
  } catch (err) {
    if (!(err instanceof ZendeskError) || err.status !== 422) throw err;
    const raced = await client.findUserByExternalId(npub);
    if (raced) return raced.id;
    throw err;
  }
}

// New ticket for this row, or the one an earlier attempt already created. The
// external id is per dm_log row, so a retry after a create whose reply was lost
// (timeout, or a crash before the outbox row was settled) adopts that ticket
// instead of making a second one.
async function createOrAdoptTicket(client, ticket) {
  const existing = await client.findTicketByExternalId(ticket.external_id);
  if (existing) return { id: existing.id, adopted: true };
  return { id: (await client.createTicket(ticket)).id, adopted: false };
}

// Deliver one outbox row. Returns 'missing' when its dm_log row is gone;
// throws on any failure, which the caller turns into a retry.
async function deliverRow({ db, client, nowIso }, config, statusOf, row) {
  const dm = await db.prepare(
    'SELECT id, conversation_id, sender_pubkey, content FROM dm_log WHERE id = ?'
  ).bind(row.dm_log_id).first();
  if (!dm) return 'missing';

  const conversationId = row.conversation_id;
  const sender = dm.sender_pubkey;
  const npub = toNpub(sender);
  const status = statusOf(sender);
  const lastSent = await lastSentBefore(db, conversationId, dm.id);
  const note = messageNote({ npub, link: messagesLink(config.messagesUrl, sender), status, lastSent });

  const mapped = await getTicketRow(db, conversationId);
  const live = mapped ? await client.getTicket(mapped.ticket_id) : null;

  let ticketId;
  let requesterId;
  let openedAt;
  // No mapping, a ticket that 404s (deleted), or a closed one (which Zendesk
  // won't reopen) all mean a new ticket.
  if (isFinished(live)) {
    requesterId = await findOrCreateRequester(client, npub);
    const returning = await hasEarlierTyped(db, conversationId, dm.id);
    const ticket = {
      requester_id: requesterId,
      subject: ticketSubject(sender),
      group_id: config.groupId,
      status: 'new',
      tags: messageTags({ status, lastSent, returning }),
      custom_fields: [
        { id: config.pubkeyField, value: sender },
        { id: config.npubField, value: npub },
      ],
      comment: { body: note, public: false },
      external_id: `dm:${conversationId}:${dm.id}`,
      ticket_form_id: config.formId,
    };
    if (live?.status === 'closed') ticket.via_followup_source_id = mapped.ticket_id;
    const result = await createOrAdoptTicket(client, ticket);
    ticketId = result.id;
    openedAt = nowIso;
    const verb = result.adopted ? 'adopted' : 'created';
    const followUp = ticket.via_followup_source_id ? ` (follow-up to ${ticket.via_followup_source_id})` : '';
    console.log(`[ZENDESK-DM] ${verb} ticket ${ticketId}${followUp} for conversation ${conversationId}, dm_log ${dm.id}`);
  } else {
    ticketId = mapped.ticket_id;
    openedAt = mapped.opened_at;
    let current = live;
    if (mapped.last_dm_log_id >= dm.id) {
      // This message's note is already on the ticket: an earlier attempt
      // added it and recorded it below, then a later step failed (the text
      // copy, or settling the outbox row). Rows go oldest first per
      // conversation, so last_dm_log_id only moves forward. Posting again
      // would repeat the note, so carry on with the remaining steps.
      console.log(`[ZENDESK-DM] note for dm_log ${dm.id} is already on ticket ${ticketId}, not adding it again (conversation ${conversationId})`);
    } else {
      const tags = messageTags({ status, lastSent, returning: false });
      // One update: the note, the tags and the status. `tags` replaces the
      // ticket's whole tag list, so it is the live list less the tags each
      // message replaces, plus this message's. Every other tag stays:
      // dm_returning, dm_reply_not_sent, an agent's tags and drop-down field
      // option tags. A new message leaves the ticket waiting on us, so it goes
      // out with status open: solved and pending (waiting on the requester,
      // who just answered) reopen. Only hold (parked on purpose) and new (not
      // yet picked up) keep their status. If the ticket changes before the
      // update lands (an agent solves it, say), safeUpdate rebuilds all of
      // this from a fresh read.
      current = await safeUpdate(client, ticketId, live, (read) => {
        const update = {
          comment: { body: note, public: false },
          tags: [...new Set([...read.tags.filter((tag) => !REPLACEABLE_TAGS.includes(tag)), ...tags])],
        };
        if (read.status !== 'hold' && read.status !== 'new') update.status = 'open';
        return update;
      });
      // Closed or deleted since the read, so nothing was applied. The retry
      // finds it finished and opens a new ticket.
      if (!current) throw new Error(`ticket ${ticketId} was closed or deleted before the note landed`);
      const reopened = !['open', 'hold', 'new'].includes(current.status) ? ' and reopened it' : '';
      console.log(`[ZENDESK-DM] added note to ticket ${ticketId}${reopened} for conversation ${conversationId}, dm_log ${dm.id}`);
    }
    // The ticket's requester as Zendesk has it now. A merge in Zendesk since
    // the ticket was opened replaces the stored one, which would then fail
    // every text copy below.
    requesterId = current.requesterId ?? mapped.requester_id;
  }

  // Written as soon as the note is in, so a later failure (the text copy
  // below) retries against this ticket rather than losing the mapping. Every
  // delivered message leaves the conversation waiting on us, so the row is
  // 'open' whatever it was, for the reconcile step to solve.
  await upsertTicketRow(db, {
    conversation_id: conversationId,
    ticket_id: ticketId,
    requester_id: requesterId,
    last_dm_log_id: dm.id,
    state: 'open',
    opened_at: openedAt,
    solved_at: null,
  });

  // The only public comment this service ever posts, and only with the switch
  // set to exactly "true". Zendesk takes one comment per update, so this is a
  // second call; if it fails the row retries, and the retry skips the note
  // already recorded above.
  if (config.copyText) {
    await client.updateTicket(ticketId, {
      comment: { body: dm.content, public: true, author_id: requesterId },
    });
  }
  return 'delivered';
}

// A short error for last_error and the logs. ZendeskError messages carry only
// the method, the path and the status; other errors are cut short.
function describeError(err) {
  if (err instanceof ZendeskError) return err.message.slice(0, MAX_ERROR_LENGTH);
  return `${err?.name || 'Error'}: ${err?.message ?? String(err)}`.slice(0, MAX_ERROR_LENGTH);
}

/**
 * The deliver step of a tick. Claims up to 25 outbox rows, in waves of one row
 * per conversation so a burst in one conversation lands in one tick, and delivers them in
 * order, stopping early when the tick's time budget (measured from
 * ctx.tickStart, shared with reconcile) is used or Zendesk is down or refusing
 * us (429, timeout, 5xx, 401, 403).
 * Rows claimed but not started keep their lease and are retried once it ends.
 *
 * @param {object} ctx see runZendeskDmSync
 * @returns {Promise<{delivered: number, retrying: number, failed: number, stoppedEarly: boolean, zendeskDown: boolean}>}
 *   zendeskDown is set when the step stopped because of Zendesk, not the time budget
 */
export async function deliver(ctx) {
  const result = { delivered: 0, retrying: 0, failed: 0, stoppedEarly: false, zendeskDown: false };
  const { db, client, nowMs, budgetMs, clock, tickStart } = ctx;
  const outOfTime = () => clock() - tickStart >= budgetMs;

  const { config } = ctx;
  // Checked before claiming too, so a spent budget leases nothing.
  if (outOfTime()) {
    result.stoppedEarly = true;
    return result;
  }

  const nowIso = new Date(nowMs).toISOString();
  let statusOf = null;
  let claimed = 0;

  // Waves: claimDeliverable hands out one row per conversation (its oldest
  // pending one), so a burst of k messages in a conversation needs k waves.
  // Each wave is settled before the next claim. A row that failed stays
  // pending with a future next_attempt_at and holds the rows behind it, so it
  // is not claimed again this tick. The whole tick takes at most BATCH rows.
  while (claimed < BATCH) {
    // Between waves too, so a spent budget leases nothing more.
    if (claimed > 0 && outOfTime()) {
      result.stoppedEarly = true;
      break;
    }
    const rows = await claimDeliverable(db, nowIso, BATCH - claimed);
    if (!rows.length) break;
    claimed += rows.length;
    // Only once something is claimed, and once per tick.
    statusOf ??= await loadStatusLookup(ctx.loadStatus);

    for (const row of rows) {
      if (outOfTime()) {
        result.stoppedEarly = true;
        return result;
      }
      let outcome;
      let failure;
      try {
        outcome = await deliverRow({ db, client, nowIso }, config, statusOf, row);
      } catch (err) {
        failure = err;
      }

      if (outcome === 'delivered') {
        if (await markDone(db, row.id, nowIso)) result.delivered += 1;
        continue;
      }
      if (outcome === 'missing') {
        console.error(`[ZENDESK-DM] dm_log ${row.dm_log_id} is gone, giving up on it (conversation ${row.conversation_id})`);
        if (await markFailed(db, row.id, 'dm_log row missing')) result.failed += 1;
        continue;
      }

      const error = describeError(failure);
      const code = failure?.code ? ` code=${failure.code}` : '';
      const rateLimited = failure instanceof ZendeskError && failure.status === 429;
      const outage = stopsTick(failure);
      const attempt = row.attempts + 1;
      if (attempt >= MAX_ATTEMPTS) {
        console.error(`[ZENDESK-DM] giving up on dm_log ${row.dm_log_id} (conversation ${row.conversation_id}) after ${attempt} attempts: ${error}${code}`);
        if (await markFailed(db, row.id, error)) result.failed += 1;
      } else {
        let delay = retryDelayMs(attempt);
        if (rateLimited && failure.retryAfterSec) delay = Math.max(delay, Math.min(failure.retryAfterSec * 1000, MAX_RETRY_DELAY_MS));
        console.warn(`[ZENDESK-DM] delivery failed for dm_log ${row.dm_log_id} (conversation ${row.conversation_id}), attempt ${attempt}: ${error}${code}`);
        if (await markRetry(db, row.id, { error, nextAttemptAt: new Date(nowMs + delay).toISOString() })) result.retrying += 1;
      }
      if (outage) {
        result.stoppedEarly = true;
        result.zendeskDown = true;
        return result;
      }
    }
  }
  return result;
}
