// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Tests for the shared Zendesk id parser used by deliver and reconcile to read ids from the worker secrets
// ABOUTME: Pins that only positive integers pass, so both steps agree on what a valid id is

import { describe, expect, it } from 'vitest';
import { parseZendeskId, readZendeskDmConfig } from './config.mjs';

describe('parseZendeskId', () => {
  it('accepts a positive integer string and returns it as a number', () => {
    expect(parseZendeskId('1000000000001')).toBe(1000000000001);
    expect(parseZendeskId('1')).toBe(1);
  });

  it('rejects zero, empty, padded, non-digit and unsafe values', () => {
    for (const value of ['0', '00', '', '12a', ' 5', '5 ', '-5', '1.5', '1e3', '0012', '99999999999999999', undefined, null]) {
      expect(parseZendeskId(value)).toBeNull();
    }
  });
});

const FULL = {
  ZENDESK_DM_GROUP_ID: '1000000000001',
  ZENDESK_DM_FORM_ID: '1000000000006',
  ZENDESK_DM_FIELD_PUBKEY: '1000000000002',
  ZENDESK_DM_FIELD_NPUB: '1000000000003',
  ZENDESK_DM_FIELD_CATEGORY: '1000000000004',
  ZENDESK_DM_FIELD_ISSUE: '1000000000005',
  MESSAGES_ADMIN_URL: ' https://admin.example.test ',
};

describe('readZendeskDmConfig', () => {
  it('parses all seven values and reports no problems', () => {
    expect(readZendeskDmConfig({ ...FULL, ZENDESK_DM_COPY_TEXT: 'true' })).toEqual({
      config: {
        groupId: 1000000000001,
        formId: 1000000000006,
        pubkeyField: 1000000000002,
        npubField: 1000000000003,
        categoryField: 1000000000004,
        issueField: 1000000000005,
        messagesUrl: 'https://admin.example.test',
        copyText: true,
      },
      problems: [],
    });
  });

  for (const name of Object.keys(FULL)) {
    it(`names ${name} when it is missing or malformed, and only that`, () => {
      for (const bad of [undefined, '', '   ', ...(name === 'MESSAGES_ADMIN_URL' ? [] : ['abc', '0', '-3'])]) {
        const env = { ...FULL, [name]: bad };
        expect(readZendeskDmConfig(env).problems).toEqual([name]);
      }
    });
  }

  it('lists every problem, names only', () => {
    const { problems } = readZendeskDmConfig({ ZENDESK_DM_GROUP_ID: 'secret-looking-value' });
    expect(problems).toHaveLength(7);
    expect(problems.join(' ')).not.toContain('secret-looking-value');
  });
});
