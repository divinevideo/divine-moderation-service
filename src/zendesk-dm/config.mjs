// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Shared config for the Zendesk DM alerts: one check of every id and the link base, read once per run by sync
// ABOUTME: No imports of its own, so either module can use it without an import cycle

const POSITIVE_INTEGER = /^[1-9]\d*$/;

/**
 * A Zendesk id from the worker's secrets: a positive integer with no sign,
 * padding or leading zero, small enough to survive as a JS number. Callers
 * trim the raw value first.
 *
 * @param {unknown} value
 * @returns {number|null} the id, or null when the value is not one
 */
export function parseZendeskId(value) {
  if (typeof value !== 'string' || !POSITIVE_INTEGER.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

// The Zendesk ids are worker secrets set at go-live, and the link base is a
// [vars] entry. Every one is required before anything runs, so a half-set
// worker can't create tickets that the solve step would then refuse to solve.
const ID_BINDINGS = [
  ['groupId', 'ZENDESK_DM_GROUP_ID'],
  ['formId', 'ZENDESK_DM_FORM_ID'],
  ['pubkeyField', 'ZENDESK_DM_FIELD_PUBKEY'],
  ['npubField', 'ZENDESK_DM_FIELD_NPUB'],
  ['categoryField', 'ZENDESK_DM_FIELD_CATEGORY'],
  ['issueField', 'ZENDESK_DM_FIELD_ISSUE'],
];

/**
 * Reads and validates the whole Zendesk DM config together.
 *
 * @param {object} env
 * @returns {{config: object, problems: string[]}} problems lists the names of
 *   the bindings that are missing or malformed, never their values
 */
export function readZendeskDmConfig(env) {
  const text = (name) => String(env?.[name] ?? '').trim();
  const problems = [];
  const config = {};
  for (const [key, name] of ID_BINDINGS) {
    config[key] = parseZendeskId(text(name));
    if (config[key] === null) problems.push(name);
  }
  config.messagesUrl = text('MESSAGES_ADMIN_URL');
  if (!config.messagesUrl) problems.push('MESSAGES_ADMIN_URL');
  config.copyText = env?.ZENDESK_DM_COPY_TEXT === 'true';
  return { config, problems };
}
