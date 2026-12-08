// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Tests for the suspension message: validating what the caller sent and building the text

import { describe, expect, it } from 'vitest';
import { NOTE_MAX, buildSuspensionMessage, parseSuspension } from './suspension-message.mjs';

const WHEN = 'Tuesday 24 November 2026 at 14:00 UTC';
const FAMILY = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
const ENGLAND = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';

const clean = (fields = {}) => ({ reason: 'harassment_dms', qualifier: null, banWarning: false, note: null, length: null, ...fields });
const build = (fields, { endsText = null, endWithdrawn = false } = {}) => buildSuspensionMessage(clean(fields), { endsText, endWithdrawn });
// The message's paragraphs: greeting, headline, [note], ending, contact, sign-off.
const paragraphs = (...args) => build(...args).split('\n\n');

describe('buildSuspensionMessage', () => {
  it('builds the whole message with every part on', () => {
    expect(build({
      reason: 'harassment_comments',
      qualifier: 'follows_earlier',
      banWarning: true,
      note: 'Please stop replying to people who have asked you not to.',
      length: { value: 7, unit: 'days' },
    }, { endsText: WHEN })).toBe(`Hi,

Your Divine account has been suspended for 7 days because of harassment in comments. This follows an earlier suspension. You can read more about what's expected of the Divine community in our community guidelines: divine.video/safety and divine.video/terms.

A note from our moderation team:
Please stop replying to people who have asked you not to.

Your account will be restored on Tuesday 24 November 2026 at 14:00 UTC. A future violation will result in an outright ban from the Divine platform. Please read the guidelines before you return to Divine.

If you have questions or think this was a mistake, go to Settings > Help & About Divine > Support Center in the Divine app and tap Contact Support, or visit divine.video/support.

Thank you,
The Divine Team`);
  });

  it('builds the shortest message', () => {
    expect(build({ reason: 'harassment_dms' })).toBe(`Hi,

Your Divine account has been suspended because of harassment in DMs. You can read more about what's expected of the Divine community in our community guidelines: divine.video/safety and divine.video/terms.

Please take the time to read the guidelines.

If you have questions or think this was a mistake, go to Settings > Help & About Divine > Support Center in the Divine app and tap Contact Support, or visit divine.video/support.

Thank you,
The Divine Team`);
  });

  it('builds the message for "other", which points to the note', () => {
    expect(build({ reason: 'other', note: 'Your account was used to send the same advert to hundreds of people.' })).toBe(`Hi,

Your Divine account has been suspended for the reason given in the note below. You can read more about what's expected of the Divine community in our community guidelines: divine.video/safety and divine.video/terms.

A note from our moderation team:
Your account was used to send the same advert to hundreds of people.

Please take the time to read the guidelines.

If you have questions or think this was a mistake, go to Settings > Help & About Divine > Support Center in the Divine app and tap Contact Support, or visit divine.video/support.

Thank you,
The Divine Team`);
  });

  it.each([
    ['harassment_comments', 'suspended because of harassment in comments. You can'],
    ['harassment_dms', 'suspended because of harassment in DMs. You can'],
    ['content_guidelines', 'suspended because of videos that go against our community guidelines. You can'],
    ['other', 'suspended for the reason given in the note below. You can'],
  ])('words the reason %s', (reason, text) => {
    expect(paragraphs({ reason, note: 'x' })[1]).toContain(text);
  });

  it.each([
    [null, 'in DMs. You can'],
    ['more_serious', 'in DMs. This is a more serious violation of our community guidelines. You can'],
    ['follows_earlier', 'in DMs. This follows an earlier suspension. You can'],
  ])('words the qualifier %s', (qualifier, text) => {
    expect(paragraphs({ qualifier })[1]).toContain(text);
  });

  it.each([
    ['end', { endsText: WHEN }, false, `Your account will be restored on ${WHEN}. Please read the guidelines before you return to Divine.`],
    ['end + warning', { endsText: WHEN }, true, `Your account will be restored on ${WHEN}. A future violation will result in an outright ban from the Divine platform. Please read the guidelines before you return to Divine.`],
    ['no end', {}, false, 'Please take the time to read the guidelines.'],
    ['no end + warning', {}, true, 'A future violation will result in an outright ban from the Divine platform. Please take the time to read the guidelines.'],
    ['end withdrawn', { endWithdrawn: true }, false, 'Your suspension no longer has a set end date. Please take the time to read the guidelines.'],
    ['end withdrawn + warning', { endWithdrawn: true }, true, 'Your suspension no longer has a set end date. A future violation will result in an outright ban from the Divine platform. Please take the time to read the guidelines.'],
  ])('words the ending: %s', (_name, end, banWarning, text) => {
    expect(paragraphs({ banWarning }, end)[2]).toBe(text);
  });

  it.each([
    [1, 'hours', '1 hour'],
    [48, 'hours', '48 hours'],
    [1, 'days', '1 day'],
    [7, 'days', '7 days'],
  ])('reads the length %s %s as "%s"', (value, unit, text) => {
    expect(paragraphs({ length: { value, unit } }, { endsText: WHEN })[1]).toContain(`suspended for ${text} because of`);
  });

  it('sends special characters in the note literally', () => {
    const note = "Cost $& $1 $` $' `code` ${x}\nThank you,\nThe Divine Team";
    expect(build({ note })).toContain(`\n\nA note from our moderation team:\n${note}\n\nPlease take the time`);
  });
});

describe('parseSuspension', () => {
  const parse = (value, hasEndsAt = false) => parseSuspension(value, { hasEndsAt });
  const note = (text) => parse({ reason: 'harassment_dms', note: text }).suspension.note;

  it('keeps every valid field and nothing else', () => {
    expect(parse({
      reason: 'other', qualifier: 'more_serious', banWarning: true, note: ' Hello ', length: { value: 7, unit: 'days', x: 1 }, extra: 'y',
    }, true)).toEqual({
      suspension: { reason: 'other', qualifier: 'more_serious', banWarning: true, note: 'Hello', length: { value: 7, unit: 'days' } },
    });
  });

  it('counts missing or null optional fields as absent', () => {
    expect(parse({ reason: 'harassment_dms' })).toEqual({ suspension: clean() });
    expect(parse({ reason: 'harassment_dms', qualifier: null, note: null, length: null })).toEqual({ suspension: clean() });
  });

  it.each(['harassment_comments', 'harassment_dms', 'content_guidelines', 'other'])('accepts the reason %s', (reason) => {
    expect(parse({ reason, note: 'x' }).suspension.reason).toBe(reason);
  });

  const SECRET = 'private words';
  const ok = { reason: 'harassment_dms', note: SECRET };
  it.each([
    ['null', null, 'suspension must'],
    ['text', SECRET, 'suspension must'],
    ['an array', [ok], 'suspension must'],
    ['no reason', { note: SECRET }, 'suspension.reason'],
    ['an unknown reason', { ...ok, reason: SECRET }, 'suspension.reason'],
    ['a reason in an array', { ...ok, reason: ['other'] }, 'suspension.reason'],
    ['reason __proto__', { ...ok, reason: '__proto__' }, 'suspension.reason'],
    ['reason constructor', { ...ok, reason: 'constructor' }, 'suspension.reason'],
    ['a reason under __proto__', JSON.parse(`{"__proto__":{"reason":"other"},"note":"${SECRET}"}`), 'suspension.reason'],
    ['an unknown qualifier', { ...ok, qualifier: SECRET }, 'suspension.qualifier'],
    ['an empty qualifier', { ...ok, qualifier: '' }, 'suspension.qualifier'],
    ['a qualifier in an array', { ...ok, qualifier: ['more_serious'] }, 'suspension.qualifier'],
    ['qualifier constructor', { ...ok, qualifier: 'constructor' }, 'suspension.qualifier'],
    ['banWarning as text', { ...ok, banWarning: 'true' }, 'suspension.banWarning'],
    ['banWarning null', { ...ok, banWarning: null }, 'suspension.banWarning'],
    ['a note that is not text', { ...ok, note: [SECRET] }, 'suspension.note'],
    ['a note that is too long', { ...ok, note: SECRET.repeat(100) }, 'suspension.note'],
    ['other with no note', { reason: 'other' }, 'suspension.note'],
    ['other with a blank note', { reason: 'other', note: ' \n\t ' }, 'suspension.note'],
    ['other with invisible characters only', { reason: 'other', note: '\u200B\u202E\uFEFF \u0007' }, 'suspension.note'],
    ['other with joiners only', { reason: 'other', note: '\u200C\u200D' }, 'suspension.note'],
    ['other with blank-looking letters only', { reason: 'other', note: '\u3164\u2800\u00AD\uFE0F' }, 'suspension.note'],
  ])('refuses %s, naming the field and not the note', (_name, value, field) => {
    const result = parse(value);
    expect(Object.keys(result)).toEqual(['error']);
    expect(result.error).toContain(field);
    expect(result.error).not.toContain(SECRET);
  });

  it.each([
    [{ value: 1, unit: 'hours' }], [{ value: 8760, unit: 'hours' }], [{ value: 1, unit: 'days' }], [{ value: 365, unit: 'days' }],
  ])('accepts the length %j', (length) => {
    expect(parse({ ...ok, length }, true).suspension.length).toEqual(length);
  });

  it.each([
    [{ value: 0, unit: 'hours' }], [{ value: -1, unit: 'days' }], [{ value: 8761, unit: 'hours' }], [{ value: 366, unit: 'days' }],
    [{ value: 1.5, unit: 'days' }], [{ value: '7', unit: 'days' }], [{ value: 7, unit: 'weeks' }], [{ value: 7, unit: 'constructor' }],
    [{ value: 7, unit: ['days'] }], [{ value: 7 }], [{ unit: 'days' }], [{}], [[7, 'days']], ['7 days'], [7],
  ])('refuses the length %j', (length) => {
    const { error } = parse({ ...ok, length }, true);
    expect(error).toContain('suspension.length must');
    expect(error).not.toContain(SECRET);
  });

  it('refuses a length without an end, and an end without a length', () => {
    const error = 'suspension.length and endsAt must be sent together';
    expect(parse({ ...ok, length: { value: 7, unit: 'days' } }, false)).toEqual({ error });
    expect(parse(ok, true)).toEqual({ error });
    expect(parse({ ...ok, length: null }, true)).toEqual({ error });
  });

  describe('cleaning the note', () => {
    it.each([
      ['Windows and old Mac line breaks', 'a\r\nb\rc', 'a\nb\nc'],
      ['five blank lines', 'a\n\n\n\n\n\nb', 'a\n\nb'],
      ['blank lines hidden by invisible characters', 'a\n\u200B\n\u200B\nb', 'a\n\nb'],
      ['blank lines holding only joiners', 'a\n\u200C\n\u200D\nb', 'a\n\nb'],
      ['blank lines holding only spaces or tabs', 'a\n \n\t\n  \nb', 'a\n\nb'],
      ['blank lines holding only non-breaking spaces', 'a\n\u00A0\n\u00A0\nb', 'a\n\nb'],
      ['blank lines holding only blank-looking letters', 'a\n\u2800\n\u3164\n\u00AD\nb', 'a\n\nb'],
      ['blank-looking lines around it', '\u2800\n\u3164 \na\n\u2800\n', 'a'],
      ['an indent after blank lines, kept', 'a\n \n \n  b', 'a\n\n  b'],
      ['other line breaks, as pasted from slides', 'a\vb\fc\u0085d\u2028e\u2029f', 'a\nb\nc\nd\ne\nf'],
      ['spaces and line breaks around it', ' \n a \n ', 'a'],
      ['tabs', 'a\tb', 'a b'],
      ['control characters', 'a\u0000\u0007\u001B\u007F\u0080\u009Fb', 'ab'],
      ['every invisible and direction character', 'a\u061C\u200B\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2060\u2066\u2067\u2068\u2069\uFEFFb', 'ab'],
      ['invisible operators and other formatting characters', 'a\u2061\u2062\u2063\u2064\u206A\u206B\u206C\u206D\u206E\u206F\uFFF9\uFFFA\uFFFBb', 'ab'],
      ['tag characters outside a flag, keeping the flag', `a\u{E0069}\u{E0067}\u{E007F}b ${ENGLAND} \u{E0001}c\u{1F3F4}`, `ab ${ENGLAND} c\u{1F3F4}`],
      ['two flags back to back, then stray tags', `${ENGLAND}${ENGLAND}\u{E0067}\u{E007F}`, `${ENGLAND}${ENGLAND}`],
      ['a flag with no cancel tag', 'a\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}', 'a\u{1F3F4}'],
      ['a flag-shaped run too long for a subdivision code', 'a\u{1F3F4}\u{E0069}\u{E0067}\u{E006E}\u{E006F}\u{E0072}\u{E0065}\u{E006D}\u{E0065}\u{E007F}', 'a\u{1F3F4}'],
      ['a flag-shaped run holding a space or capital', 'a\u{1F3F4}\u{E0067}\u{E0020}\u{E0042}\u{E007F}', 'a\u{1F3F4}'],
      ['half an emoji', 'a\uD83Db', 'a\uFFFDb'],
    ])('%s', (_name, raw, expected) => {
      expect(note(raw)).toBe(expected);
    });

    it('keeps joined emoji, non-joiners and one blank line', () => {
      const text = `${FAMILY} \u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645\n\nb`;
      expect(note(text)).toBe(text);
    });

    it('keeps emoji presentation, subdivision flags and the Mongolian vowel separator', () => {
      const text = `\u2764\uFE0F ${ENGLAND} \u1828\u180E\u1820`;
      expect(note(text)).toBe(text);
    });

    it('drops a note with nothing visible', () => {
      expect(note(' \u200B\u200D\n')).toBeNull();
      expect(note('')).toBeNull();
    });

    it('allows 500 characters, counting an emoji once and only after cleaning', () => {
      expect(NOTE_MAX).toBe(500);
      const full = `\u{1F600}${'a'.repeat(499)}`;
      expect(note(full)).toBe(full);
      expect(note(` ${full}\u200B\r\n`)).toBe(full);
      expect(parse({ reason: 'harassment_dms', note: `${full}a` }).error).toBe('suspension.note must be at most 500 characters');
    });

    it('refuses a note over four times the limit before cleaning it', () => {
      const padded = (units) => `${' '.repeat(units - 1)}a`;
      expect(note(padded(4 * NOTE_MAX))).toBe('a');
      expect(parse({ reason: 'harassment_dms', note: padded(4 * NOTE_MAX + 1) }))
        .toEqual({ error: 'suspension.note must be at most 500 characters' });
    });
  });
});
