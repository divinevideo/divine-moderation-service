// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Tests for the pure Zendesk DM formatting helpers: subject, link, tags and note text
// ABOUTME: No I/O; these pin the exact strings that agents see in Zendesk

import { describe, it, expect } from 'vitest';
import {
  toNpub, ticketSubject, messagesLink, lastSentKind, messageTags,
  REPLACEABLE_TAGS, messageNote, solveNote,
} from './format.mjs';

const HEX = '81549bc0b5153b4b970fe4a3892ad185698b8b8b26ec69321a527d0644cd2898';

// The pair from NIP-19's Examples section, so the encoding is checked against
// the spec rather than against toNpub itself.
const NIP19_HEX = '7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e';
const NIP19_NPUB = 'npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptg';

describe('zendesk-dm format', () => {
  it('encodes a pubkey to the npub NIP-19 gives for it', () => {
    expect(toNpub(NIP19_HEX)).toBe(NIP19_NPUB);
    expect(ticketSubject(NIP19_HEX)).toBe(`Moderation DM: ${NIP19_NPUB}`);
  });

  it('subject carries the full npub', () => {
    const npub = toNpub(HEX);
    expect(npub.startsWith('npub1')).toBe(true);
    expect(npub).toHaveLength(63);
    expect(ticketSubject(HEX)).toBe(`Moderation DM: ${npub}`);
  });

  it('link strips a trailing slash from the base', () => {
    expect(messagesLink('https://x.example/', HEX)).toBe(`https://x.example/admin/messages?pubkey=${HEX}`);
    expect(messagesLink('https://x.example', HEX)).toBe(`https://x.example/admin/messages?pubkey=${HEX}`);
  });

  it('lastSentKind maps message types', () => {
    expect(lastSentKind('moderation_notice')).toBe('notice');
    expect(lastSentKind('report_outcome')).toBe('outcome');
    expect(lastSentKind('community_warning')).toBe('warning');
    expect(lastSentKind('moderator_reply')).toBe('reply');
    expect(lastSentKind('creator_reply')).toBe('none');
    expect(lastSentKind(null)).toBe('none');
  });

  it('tags for a banned sender after a notice, returning', () => {
    expect(messageTags({ status: 'banned', lastSent: 'notice', returning: true }))
      .toEqual(['dm_inbound', 'dm_status_banned', 'dm_after_notice', 'dm_returning']);
  });

  it('unprompted sender gets dm_unprompted', () => {
    expect(messageTags({ status: 'active', lastSent: 'none', returning: false }))
      .toEqual(['dm_inbound', 'dm_status_active', 'dm_unprompted']);
  });

  it('note matches the five spec lines', () => {
    const npub = toNpub(HEX);
    const link = messagesLink('https://x.example', HEX);
    expect(messageNote({ npub, link, status: 'suspended', lastSent: 'outcome' })).toBe([
      `New message in Messages from ${npub}.`,
      `Open the conversation: ${link}`,
      'Account status: suspended',
      'Last thing we sent them: a report outcome',
      'Reply in Messages. Replies posted here are not sent yet.',
    ].join('\n'));
  });

  it('note names each last-sent kind', () => {
    const names = { notice: 'a moderation notice', outcome: 'a report outcome', warning: 'a community warning', reply: 'a moderator reply', none: 'nothing' };
    for (const [k, v] of Object.entries(names)) {
      expect(messageNote({ npub: 'n', link: 'l', status: 'unknown', lastSent: k })).toContain(`Last thing we sent them: ${v}\n`);
    }
  });

  it('REPLACEABLE_TAGS covers every status and after tag', () => {
    expect([...REPLACEABLE_TAGS].sort()).toEqual([
      'dm_after_notice', 'dm_after_outcome', 'dm_after_reply', 'dm_after_warning',
      'dm_status_active', 'dm_status_banned', 'dm_status_suspended', 'dm_status_unknown',
      'dm_unprompted',
    ]);
    expect(REPLACEABLE_TAGS).not.toContain('dm_inbound');
    expect(REPLACEABLE_TAGS).not.toContain('dm_returning');
    expect(REPLACEABLE_TAGS).not.toContain('dm_reply_not_sent');
  });

  it('solveNote has both reasons', () => {
    expect(solveNote('reply')).toBe('Solved: a moderator replied in Messages.');
    expect(solveNote('no_reply_needed')).toBe('Solved: marked No reply needed in Messages.');
  });
});
