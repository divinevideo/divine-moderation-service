// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: GET /api/v1/verdict-changes: pages through the moderation_verdict_changes log
// ABOUTME: and reports each changed hash's current verdict, for funnelcake's media gate.

import { MODERATION_ACTIONS } from './actions.mjs';

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 1000;
const MISSING_TABLE_MESSAGE = 'no such table: moderation_verdict_changes';
const RESPONSE_HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };

// The verdict /check-result reports for a recognized action, minus its detail
// fields. The action is compared exactly: normalizeModerationAction maps an
// unknown action to SAFE, which would lift a block on bad data, so an
// unrecognized action is reported as such instead.
export function verdictFromAction(action) {
  if (action === null || action === undefined) {
    return { verdict: null, error: 'no_row' };
  }
  if (!MODERATION_ACTIONS.includes(action)) {
    return { verdict: null, error: 'unrecognized_action' };
  }
  return {
    verdict: {
      status: action.toLowerCase(),
      moderated: true,
      blocked: action === 'PERMANENT_BAN',
      quarantined: action === 'QUARANTINE',
      age_restricted: action === 'AGE_RESTRICTED',
    },
  };
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: RESPONSE_HEADERS });
}

// null when the parameter is absent, so the caller's default applies; NaN when
// present but not a plain non-negative integer, which the caller rejects.
function parseIntegerParam(raw) {
  if (raw === null) return null;
  if (!/^\d+$/.test(raw)) return Number.NaN;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : Number.NaN;
}

function isMissingChangeLogTable(error) {
  return typeof error?.message === 'string' && error.message.includes(MISSING_TABLE_MESSAGE);
}

export async function handleVerdictChanges(url, env) {
  const afterParam = parseIntegerParam(url.searchParams.get('after'));
  const limitParam = parseIntegerParam(url.searchParams.get('limit'));
  const after = afterParam ?? 0;
  const limit = limitParam ?? DEFAULT_LIMIT;

  if (Number.isNaN(after)) {
    return jsonResponse(400, { error: 'after must be an integer of at least 0' });
  }
  if (Number.isNaN(limit) || limit < 1 || limit > MAX_LIMIT) {
    return jsonResponse(400, { error: `limit must be an integer from 1 to ${MAX_LIMIT}` });
  }

  let rows;
  try {
    const result = await env.BLOSSOM_DB.prepare(`
      SELECT c.seq, c.sha256, r.action
      FROM moderation_verdict_changes AS c
      LEFT JOIN moderation_results AS r ON r.sha256 = c.sha256
      WHERE c.seq > ?
      ORDER BY c.seq
      LIMIT ?
    `).bind(after, limit).all();
    rows = result.results;

    // An empty page is normal at the end of the log, but not past it. A cursor
    // beyond the highest seq means the log restarted behind the consumer (it was
    // re-created, or the database was restored to an earlier point), and paging
    // on would skip every change until seq caught up. Saying so makes the
    // consumer stop instead. Anything that prunes the log must keep its newest row.
    if (rows.length === 0) {
      const { max_seq: maxSeq } = await env.BLOSSOM_DB.prepare(
        'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM moderation_verdict_changes',
      ).first();
      if (after > maxSeq) {
        return jsonResponse(409, { error: 'cursor_ahead_of_log', max_seq: maxSeq });
      }
    }
  } catch (error) {
    // Until migrations/015-verdict-changes.sql is applied the log does not
    // exist, and a rollback can drop it between the two reads above. Either
    // way that is an outage the consumer retries, not a server fault.
    if (isMissingChangeLogTable(error)) {
      return jsonResponse(503, { error: 'verdict_changes_unavailable' });
    }
    throw error;
  }

  const changes = rows.map((row) => ({
    seq: row.seq,
    sha256: row.sha256,
    ...verdictFromAction(row.action),
  }));

  return jsonResponse(200, {
    changes,
    next_after: changes.length > 0 ? changes[changes.length - 1].seq : after,
    has_more: changes.length === limit,
  });
}
