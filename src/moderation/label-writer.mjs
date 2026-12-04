// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: ClickHouse label writer for moderation labels
// ABOUTME: Writes normalized, source-aware moderation rows to the shared moderation_labels table

import { normalizeLabel, classifierCategoryToLabels } from './vocabulary.mjs';

const DEDUPE_COLUMNS = [
  'sha256',
  'label',
  'source_id',
  'source_owner',
  'source_type',
  'transport',
  'operation',
  'review_state',
  'action',
];

function canonicalizeDedupeValue(value) {
  if (value === undefined || value === null) return '';
  return String(value);
}

function buildDedupeKey(row) {
  return DEDUPE_COLUMNS.map((column) => canonicalizeDedupeValue(row[column])).join('|');
}

function escapeClickHouseString(value) {
  return canonicalizeDedupeValue(value).replaceAll('\\', '\\\\').replaceAll('\'', '\\\'');
}

function buildDedupeWhereClause(row) {
  return `(${DEDUPE_COLUMNS.map((column) => `${column} = '${escapeClickHouseString(row[column])}'`).join(' AND ')})`;
}

async function fetchExistingDedupeKeys(rows, env) {
  if (rows.length === 0) return new Set();
  const whereClause = rows.map((row) => buildDedupeWhereClause(row)).join(' OR ');
  const query = `SELECT ${DEDUPE_COLUMNS.join(', ')} FROM moderation_labels WHERE ${whereClause} FORMAT JSONEachRow`;
  const resp = await fetch(`${env.CLICKHOUSE_URL}/?database=default&query=${encodeURIComponent(query)}`, {
    method: 'POST',
    headers: {
      'X-ClickHouse-User': env.CLICKHOUSE_USER || 'default',
      'X-ClickHouse-Key': env.CLICKHOUSE_PASSWORD,
      'Content-Type': 'application/x-ndjson',
    },
  });
  if (!resp.ok) {
    throw new Error(`dedupe check failed with ${resp.status}: ${await resp.text()}`);
  }

  const body = (await resp.text()).trim();
  if (!body) return new Set();

  const existing = new Set();
  for (const line of body.split('\n')) {
    if (!line) continue;
    existing.add(buildDedupeKey(JSON.parse(line)));
  }
  return existing;
}

/**
 * Outcome of one writeModerationLabels call.
 *
 * status:
 * - `written`: `inserted` rows reached the table
 * - `deduped`: every row was already in the table, nothing inserted
 * - `no_labels`: no supported category produced a row at the confidence threshold
 * - `not_configured`: rows were dropped because the ClickHouse binding is missing
 * - `failed`: the insert was attempted but delivery could not be confirmed; see `error`
 *
 * @typedef {Object} LabelWriteResult
 * @property {'written'|'deduped'|'no_labels'|'not_configured'|'failed'} status
 * @property {number} attempted - rows built from scores above threshold
 * @property {number} deduped - rows skipped because they already exist
 * @property {number} inserted - rows confirmed by a successful insert response
 * @property {string} [error]
 */
function labelWriteResult(status, { attempted = 0, deduped = 0, inserted = 0, error } = {}) {
  const result = { status, attempted, deduped, inserted };
  if (error) result.error = error;
  return result;
}

/**
 * Write normalized moderation labels to the ClickHouse moderation_labels table.
 *
 * Only writes labels with scores >= 0.5 (meaningful confidence).
 * Logs configuration and write failures. Returns counts so callers can report
 * confirmed writes.
 *
 * @param {string} sha256 - Content hash
 * @param {Object} classification - Moderation classification result
 * @param {string} classification.action - Moderation action (SAFE, QUARANTINE, etc.)
 * @param {Object} classification.scores - Category scores { nudity: 0.9, violence: 0.1, ... }
 * @param {string} [classification.reviewed_by] - If set, marks as human-confirmed
 * @param {string} [classification.provider] - Provider ID
 * @param {Object} env - Worker environment bindings
 * @param {Object} [source] - Source metadata
 * @param {string} [source.sourceId] - Source identifier
 * @param {string} [source.sourceOwner] - Source owner type
 * @param {string} [source.sourceType] - Source type
 * @param {string} [source.transport] - Transport mechanism
 * @param {string} [source.operation] - Operation type (apply/clear)
 * @returns {Promise<LabelWriteResult>}
 */
export async function writeModerationLabels(sha256, classification, env, source) {
  const { action } = classification;
  const scores = classification.downstreamSignals?.scores || classification.scores;
  const reviewState = classification.reviewed_by ? 'human-confirmed' : 'automated';
  const sourceId = source?.sourceId || classification.provider || 'divine-hive';
  const sourceOwner = source?.sourceOwner || 'divine';
  const sourceType = source?.sourceType || 'machine-labeler';
  const transport = source?.transport || 'moderation-api';
  const operation = source?.operation || 'apply';

  // Build label rows from scores above threshold
  const rows = [];
  const thresholdForLabel = 0.5; // Only write labels with meaningful confidence

  for (const [cat, score] of Object.entries(scores || {})) {
    if (score < thresholdForLabel) continue;
    const labels = classifierCategoryToLabels(cat, score);
    for (const label of labels) {
      rows.push({
        sha256,
        label: normalizeLabel(label),
        source_id: sourceId,
        source_owner: sourceOwner,
        source_type: sourceType,
        transport,
        confidence: score,
        operation,
        review_state: reviewState,
        action: action || '',
      });
    }
  }

  if (rows.length === 0) return labelWriteResult('no_labels');

  const attemptedCount = rows.length;
  if (!env.CLICKHOUSE_URL || !env.CLICKHOUSE_PASSWORD) {
    console.warn(
      `[LABELS] ${sha256}: dropped ${attemptedCount} label(s) from ${sourceId}: `
      + 'CLICKHOUSE_URL or CLICKHOUSE_PASSWORD is not configured'
    );
    return labelWriteResult('not_configured', { attempted: attemptedCount });
  }

  const dedupeEnabled = env.LABEL_WRITE_DEDUPE_ENABLED !== 'false';
  let rowsToWrite = rows;
  if (dedupeEnabled) {
    try {
      const existingKeys = await fetchExistingDedupeKeys(rows, env);
      rowsToWrite = rows.filter((row) => !existingKeys.has(buildDedupeKey(row)));
    } catch (err) {
      console.error('[LABELS] ClickHouse dedupe check failed:', err.message);
    }
  }

  const dedupedCount = attemptedCount - rowsToWrite.length;
  if (rowsToWrite.length === 0) {
    console.log(`[LABELS] attempted=${attemptedCount} deduped=${dedupedCount} inserted=0`);
    return labelWriteResult('deduped', { attempted: attemptedCount, deduped: dedupedCount });
  }

  const query = 'INSERT INTO moderation_labels FORMAT JSONEachRow';

  try {
    const resp = await fetch(`${env.CLICKHOUSE_URL}/?database=default&query=${encodeURIComponent(query)}`, {
      method: 'POST',
      headers: {
        'X-ClickHouse-User': env.CLICKHOUSE_USER || 'default',
        'X-ClickHouse-Key': env.CLICKHOUSE_PASSWORD,
        'Content-Type': 'application/x-ndjson',
      },
      body: rowsToWrite.map(r => JSON.stringify({
        ...r,
        updated_at: new Date().toISOString(),
      })).join('\n'),
    });
    const body = await resp.text();
    if (!resp.ok) {
      console.error(`[LABELS] ${sha256}: ClickHouse write failed for ${rowsToWrite.length} label(s):`, resp.status, body);
      return labelWriteResult('failed', {
        attempted: attemptedCount,
        deduped: dedupedCount,
        error: `HTTP ${resp.status}`,
      });
    }
    // ClickHouse returns an empty body for a successful INSERT. An error
    // after headers were sent or a proxy error page can arrive with HTTP 200.
    const exceptionCode = resp.headers?.get?.('x-clickhouse-exception-code');
    if (exceptionCode || body.trim()) {
      const error = exceptionCode || body.includes('DB::Exception')
        ? `ClickHouse exception${exceptionCode ? ` ${exceptionCode}` : ''} after HTTP ${resp.status}`
        : `Unexpected ClickHouse response body after HTTP ${resp.status}`;
      console.error(`[LABELS] ${sha256}: could not confirm delivery of ${rowsToWrite.length} label(s): ${error}`);
      return labelWriteResult('failed', {
        attempted: attemptedCount,
        deduped: dedupedCount,
        error,
      });
    }
    console.log(`[LABELS] attempted=${attemptedCount} deduped=${dedupedCount} inserted=${rowsToWrite.length}`);
    return labelWriteResult('written', {
      attempted: attemptedCount,
      deduped: dedupedCount,
      inserted: rowsToWrite.length,
    });
  } catch (err) {
    console.error(`[LABELS] ${sha256}: ClickHouse write error, could not confirm delivery of ${rowsToWrite.length} label(s):`, err.message);
    return labelWriteResult('failed', { attempted: attemptedCount, deduped: dedupedCount, error: err.message });
  }
}

/**
 * Write an inbound ATProto label to ClickHouse moderation_labels table.
 *
 * @param {string} sha256 - Content hash
 * @param {Object} labelData
 * @param {string} labelData.labeler_did - Source labeler DID
 * @param {string} labelData.val - ATProto label value
 * @param {boolean} labelData.neg - Is this a negation
 * @param {Object} env - Worker environment
 */
export async function writeInboundAtprotoLabel(sha256, labelData, env) {
  if (!env.CLICKHOUSE_URL || !env.CLICKHOUSE_PASSWORD) return;

  const row = {
    sha256,
    label: normalizeLabel(labelData.val),
    source_id: labelData.labeler_did,
    source_owner: 'atproto',
    source_type: 'external-labeler',
    transport: 'atproto-firehose',
    confidence: 1.0,
    operation: labelData.neg ? 'clear' : 'apply',
    review_state: 'external',
    action: '',
    updated_at: new Date().toISOString(),
  };

  const query = 'INSERT INTO moderation_labels FORMAT JSONEachRow';

  try {
    const resp = await fetch(`${env.CLICKHOUSE_URL}/?database=default&query=${encodeURIComponent(query)}`, {
      method: 'POST',
      headers: {
        'X-ClickHouse-User': env.CLICKHOUSE_USER || 'default',
        'X-ClickHouse-Key': env.CLICKHOUSE_PASSWORD,
        'Content-Type': 'application/x-ndjson',
      },
      body: JSON.stringify(row),
    });
    if (!resp.ok) {
      console.error('[LABELS] ClickHouse inbound write failed:', resp.status, await resp.text());
    }
  } catch (err) {
    console.error('[LABELS] ClickHouse inbound write error:', err.message);
  }
}
