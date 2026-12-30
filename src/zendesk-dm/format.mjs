// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Pure formatting for the Zendesk DM alerts: ticket subject, Messages link, tags and internal-note text
// ABOUTME: No I/O, so the exact strings agents see in Zendesk are pinned by unit tests

import { npubEncode } from 'nostr-tools/nip19';

const STATUSES = ['active', 'suspended', 'banned', 'unknown'];
const AFTER_KINDS = ['notice', 'outcome', 'warning', 'reply'];

const LAST_SENT_BY_TYPE = {
  moderation_notice: 'notice',
  report_outcome: 'outcome',
  community_warning: 'warning',
  moderator_reply: 'reply',
};

const LAST_SENT_LABEL = {
  notice: 'a moderation notice',
  outcome: 'a report outcome',
  warning: 'a community warning',
  reply: 'a moderator reply',
  none: 'nothing',
};

// Tags that describe the latest message and are removed before new ones are added.
// dm_inbound, dm_returning and dm_reply_not_sent are deliberately absent.
export const REPLACEABLE_TAGS = [
  ...STATUSES.map((s) => `dm_status_${s}`),
  ...AFTER_KINDS.map((k) => `dm_after_${k}`),
  'dm_unprompted',
];

export function toNpub(hex) {
  return npubEncode(hex);
}

export function ticketSubject(hex) {
  return `Moderation DM: ${toNpub(hex)}`;
}

export function messagesLink(baseUrl, hex) {
  return `${String(baseUrl).replace(/\/+$/, '')}/admin/messages?pubkey=${hex}`;
}

export function lastSentKind(messageType) {
  return LAST_SENT_BY_TYPE[messageType] || 'none';
}

export function messageTags({ status, lastSent, returning }) {
  const tags = ['dm_inbound', `dm_status_${status}`, lastSent === 'none' ? 'dm_unprompted' : `dm_after_${lastSent}`];
  if (returning) tags.push('dm_returning');
  return tags;
}

export function messageNote({ npub, link, status, lastSent }) {
  return [
    `New message in Messages from ${npub}.`,
    `Open the conversation: ${link}`,
    `Account status: ${status}`,
    `Last thing we sent them: ${LAST_SENT_LABEL[lastSent] || LAST_SENT_LABEL.none}`,
    'Reply in Messages. Replies posted here are not sent yet.',
  ].join('\n');
}

export function solveNote(reason) {
  return reason === 'reply'
    ? 'Solved: a moderator replied in Messages.'
    : 'Solved: marked No reply needed in Messages.';
}
