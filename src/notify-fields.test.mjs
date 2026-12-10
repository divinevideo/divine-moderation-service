// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Tests checkNoticeFields, the end-date and suspension checks /api/v1/notify and its preview share
// ABOUTME: Error strings are the exact 400 texts notify has always returned

import { describe, expect, it } from 'vitest';
import { checkNoticeFields } from './notify-fields.mjs';

const END = '2026-11-24T14:00:00.000Z';
const SUSPENSION = { reason: 'harassment_comments', note: 'An invented note.' };
const PARSED = { reason: 'harassment_comments', qualifier: null, banWarning: false, note: 'An invented note.', length: null };
const ENDS_AT_ERROR = 'endsAt must be an ISO-8601 date-time with a zone (Z or an offset like -05:00), e.g. 2026-11-24T14:00:00Z';

describe('checkNoticeFields refuses what notify refuses, with the same text', () => {
  it.each([
    ['an endsAt that does not parse', { action: 'ACCOUNT_SUSPENDED', endsAt: 'tomorrow' }, ENDS_AT_ERROR],
    ['an endsAt without a zone', { action: 'ACCOUNT_SUSPENSION_CHANGED', endsAt: '2026-11-24T14:00:00' }, ENDS_AT_ERROR],
    ['a suspension on another action', { action: 'ACCOUNT_BANNED', suspension: SUSPENSION }, 'suspension is only valid for ACCOUNT_SUSPENDED'],
    ['a suspension that is not an object', { action: 'ACCOUNT_SUSPENDED', suspension: 'harassment' }, 'suspension must be an object'],
    ['a length without endsAt', { action: 'ACCOUNT_SUSPENDED', suspension: { ...SUSPENSION, length: { value: 7, unit: 'days' } } }, 'suspension.length and endsAt must be sent together'],
    ['endsAt without a length', { action: 'ACCOUNT_SUSPENDED', endsAt: END, suspension: SUSPENSION }, 'suspension.length and endsAt must be sent together'],
    ['a non-boolean endDateWithdrawn', { action: 'ACCOUNT_SUSPENSION_CHANGED', endDateWithdrawn: 'yes' }, 'endDateWithdrawn must be true or false'],
    ['a null endDateWithdrawn', { action: 'ACCOUNT_SUSPENSION_CHANGED', endDateWithdrawn: null }, 'endDateWithdrawn must be true or false'],
    ['a withdrawal on a plain suspension', { action: 'ACCOUNT_SUSPENDED', endDateWithdrawn: true }, 'endDateWithdrawn is only valid for ACCOUNT_SUSPENSION_CHANGED'],
    ['a withdrawal on a ban', { action: 'ACCOUNT_BANNED', endDateWithdrawn: true }, 'endDateWithdrawn is only valid for ACCOUNT_SUSPENSION_CHANGED'],
    ['a withdrawal with endsAt', { action: 'ACCOUNT_SUSPENSION_CHANGED', endsAt: END, endDateWithdrawn: true }, 'endDateWithdrawn cannot be combined with endsAt'],
    ['a change with neither', { action: 'ACCOUNT_SUSPENSION_CHANGED' }, 'endsAt or endDateWithdrawn required for ACCOUNT_SUSPENSION_CHANGED'],
    ['a change with endsAt null', { action: 'ACCOUNT_SUSPENSION_CHANGED', endsAt: null }, 'endsAt or endDateWithdrawn required for ACCOUNT_SUSPENSION_CHANGED'],
  ])('refuses %s', (_name, fields, error) => {
    expect(checkNoticeFields(fields)).toEqual({ error });
  });

  // The checks run in notify's order, so a body with two faults gets the same first complaint.
  it('reports a bad endsAt before a bad suspension', () => {
    expect(checkNoticeFields({ action: 'ACCOUNT_SUSPENDED', endsAt: 'tomorrow', suspension: 'x' })).toEqual({ error: ENDS_AT_ERROR });
  });
  it('reports a bad suspension before a bad endDateWithdrawn', () => {
    expect(checkNoticeFields({ action: 'ACCOUNT_SUSPENDED', suspension: 'x', endDateWithdrawn: 'yes' })).toEqual({ error: 'suspension must be an object' });
  });
  it('reports a withdrawal on the wrong action before a withdrawal with endsAt', () => {
    expect(checkNoticeFields({ action: 'ACCOUNT_SUSPENDED', endsAt: END, endDateWithdrawn: true })).toEqual({ error: 'endDateWithdrawn is only valid for ACCOUNT_SUSPENSION_CHANGED' });
  });
});

describe('checkNoticeFields accepts what notify accepts', () => {
  it('accepts no end and no suspension', () => {
    expect(checkNoticeFields({ action: 'ACCOUNT_SUSPENDED' })).toEqual({ hasEndsAt: false, withdrawsEnd: false, suspension: null });
  });
  it('reads endsAt null as absent', () => {
    expect(checkNoticeFields({ action: 'ACCOUNT_SUSPENDED', endsAt: null, endDateWithdrawn: false })).toEqual({ hasEndsAt: false, withdrawsEnd: false, suspension: null });
  });
  it('accepts an endsAt', () => {
    expect(checkNoticeFields({ action: 'ACCOUNT_SUSPENDED', endsAt: END })).toEqual({ hasEndsAt: true, withdrawsEnd: false, suspension: null });
  });
  it('accepts a withdrawal on ACCOUNT_SUSPENSION_CHANGED', () => {
    expect(checkNoticeFields({ action: 'ACCOUNT_SUSPENSION_CHANGED', endDateWithdrawn: true })).toEqual({ hasEndsAt: false, withdrawsEnd: true, suspension: null });
  });
  it('accepts a withdrawal on ACCOUNT_SUSPENDED with a suspension, and returns the parsed suspension', () => {
    expect(checkNoticeFields({ action: 'ACCOUNT_SUSPENDED', endDateWithdrawn: true, suspension: SUSPENSION })).toEqual({ hasEndsAt: false, withdrawsEnd: true, suspension: PARSED });
  });
  it('accepts a length with endsAt', () => {
    const result = checkNoticeFields({ action: 'ACCOUNT_SUSPENDED', endsAt: END, suspension: { ...SUSPENSION, length: { value: 7, unit: 'days' } } });
    expect(result).toEqual({ hasEndsAt: true, withdrawsEnd: false, suspension: { ...PARSED, length: { value: 7, unit: 'days' } } });
  });
});
