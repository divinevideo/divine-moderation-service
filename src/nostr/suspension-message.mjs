// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: The suspension message sent when a moderator gave a reason: checks the request and builds the text.
// ABOUTME: Also the greeting, guideline links, contact line and sign-off every account notice shares (accountNotice).
// ABOUTME: Keep the note out of operational logs and API errors. The sent message, including the note, is saved in dm_log.

// Keep these request rules in sync with the Relay Manager caller (divinevideo/divine-relay-manager#468).
const REASONS = {
  harassment_comments: 'because of harassment in comments',
  harassment_dms: 'because of harassment in DMs',
  content_guidelines: 'because of videos that go against our community guidelines',
  other: 'for the reason given in the note below',
};

const QUALIFIERS = {
  more_serious: 'This is a more serious violation of our community guidelines.',
  follows_earlier: 'This follows an earlier suspension.',
};

const MAX_LENGTH = { hours: 365 * 24, days: 365 };

// Shared by every account notice (#258), so the person hears one voice across the whole
// suspension. The contact line names the in-app route, not "reply to this message",
// which not every suspended person can do (support-trust-safety#264).
const GUIDELINES = "You can read more about what's expected of the Divine community in our community guidelines: divine.video/safety and divine.video/terms.";
const CONTACT_ROUTE = 'go to Settings > Help & About Divine > Support Center in the Divine app and tap Contact Support, or visit divine.video/support.';
const SIGN_OFF = 'Thank you,\nThe Divine Team';

/**
 * An account notice in the suspension message's voice: greeting, headline with the
 * guideline links, contact line, sign-off.
 * @param {string} headline - the notice's own first sentence or sentences
 * @param {{ contested?: boolean }} [options] - false when nothing is being contested (a restore)
 * @returns {string}
 */
export function accountNotice(headline, { contested = true } = {}) {
  return ['Hi,', `${headline} ${GUIDELINES}`, contactLine(contested), SIGN_OFF].join('\n\n');
}

function contactLine(contested) {
  return `If you have questions${contested ? ' or think this was a mistake' : ''}, ${CONTACT_ROUTE}`;
}

/** Longest note allowed, in Unicode code points, after cleaning. */
export const NOTE_MAX = 500;
const NOTE_TOO_LONG = `suspension.note must be at most ${NOTE_MAX} characters`;
// A note longer than this, in UTF-16 units, is refused before it is cleaned, so its size
// never decides how much work cleaning and counting do. A full note of emoji (two units
// each) fits, with up to 1000 units to spare for what cleaning would remove.
const RAW_NOTE_MAX = NOTE_MAX * 4;

// Control characters other than a line break, and characters that are invisible or
// change text direction. U+200C and U+200D stay: Persian spelling and joined emoji need them.
// So do variation selectors (emoji presentation) and U+180E (Mongolian spelling).
const UNSAFE = /(?!\n)\p{Cc}|[\u061C\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/gu;
// Tag characters are invisible too, except inside a subdivision flag such as England's:
// a black flag, a subdivision code (3 to 7 tag letters or digits), then a cancel tag.
// Those flags are kept and every other tag goes, so no tag run can carry longer hidden text.
const STRAY_TAGS = /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{3,7}\u{E007F})|[\u{E0000}-\u{E007F}]/gu;

// Anything a reader can see. U+2800 is a blank braille cell.
const VISIBLE = /[^\s\p{Default_Ignorable_Code_Point}\u2800]/u;

function cleanNote(raw) {
  const note = raw
    .toWellFormed()
    .replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, '\n')
    .replace(/\t/g, ' ')
    .replace(UNSAFE, '')
    .replace(STRAY_TAGS, (_tag, flag) => flag ?? '')
    .split('\n')
    // Preserve joiners in visible text and blank out lines with nothing visible.
    .map((line) => VISIBLE.test(line) ? line : '')
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return note || null;
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
// typeof first: hasOwn would turn ['other'] into 'other'.
const isKeyOf = (table, value) => typeof value === 'string' && Object.hasOwn(table, value);

function isValidLength(length) {
  return isObject(length) && isKeyOf(MAX_LENGTH, length.unit)
    && Number.isInteger(length.value) && length.value >= 1 && length.value <= MAX_LENGTH[length.unit];
}

/**
 * Check the `suspension` object of a notify request.
 * @param {unknown} value
 * @param {{ hasEndsAt: boolean }} context - whether the request also carries an end time
 * @returns {{ suspension: { reason: string, qualifier: string|null, banWarning: boolean, note: string|null, length: {value: number, unit: string}|null } } | { error: string }}
 */
export function parseSuspension(value, { hasEndsAt }) {
  if (!isObject(value)) return { error: 'suspension must be an object' };
  const { reason, banWarning = false } = value;
  const qualifier = value.qualifier ?? null;
  const rawNote = value.note ?? null;
  const length = value.length ?? null;

  if (!isKeyOf(REASONS, reason)) {
    return { error: `suspension.reason must be one of: ${Object.keys(REASONS).join(', ')}` };
  }
  if (qualifier !== null && !isKeyOf(QUALIFIERS, qualifier)) {
    return { error: `suspension.qualifier must be one of: ${Object.keys(QUALIFIERS).join(', ')}` };
  }
  if (typeof banWarning !== 'boolean') return { error: 'suspension.banWarning must be true or false' };

  if (rawNote !== null && typeof rawNote !== 'string') return { error: 'suspension.note must be text' };
  if (rawNote !== null && rawNote.length > RAW_NOTE_MAX) return { error: NOTE_TOO_LONG };
  const note = rawNote === null ? null : cleanNote(rawNote);
  if (note !== null && [...note].length > NOTE_MAX) return { error: NOTE_TOO_LONG };
  if (reason === 'other' && note === null) {
    return { error: 'suspension.note is required when suspension.reason is other' };
  }

  if (length !== null && !isValidLength(length)) {
    return { error: 'suspension.length must be a whole number of hours or days, from 1 hour to 365 days' };
  }
  if ((length !== null) !== hasEndsAt) return { error: 'suspension.length and endsAt must be sent together' };

  return {
    suspension: { reason, qualifier, banWarning, note, length: length && { value: length.value, unit: length.unit } },
  };
}

function lengthText({ value, unit }) {
  return `${value} ${value === 1 ? unit.slice(0, -1) : unit}`;
}

/**
 * Build the message. Takes parseSuspension's result, never raw input.
 * @param {Object} suspension
 * @param {{ endsText: string|null, endWithdrawn: boolean }} end - the formatted end time, and
 *   whether an end the person was told earlier no longer applies
 * @returns {string}
 */
export function buildSuspensionMessage({ reason, qualifier, banWarning, note, length }, { endsText, endWithdrawn }) {
  const headline = [
    `Your Divine account has been suspended${length ? ` for ${lengthText(length)}` : ''} ${REASONS[reason]}.`,
    qualifier && QUALIFIERS[qualifier],
    GUIDELINES,
  ];
  const ending = [
    endsText ? `Your account will be restored on ${endsText}.` : endWithdrawn && 'Your suspension no longer has a set end date.',
    banWarning && 'A future violation will result in an outright ban from the Divine platform.',
    // "Before you return" would imply a return date.
    endsText ? 'Please read the guidelines before you return to Divine.' : 'Please take the time to read the guidelines.',
  ];
  return [
    'Hi,',
    headline.filter(Boolean).join(' '),
    note && `A note from our moderation team:\n${note}`,
    ending.filter(Boolean).join(' '),
    contactLine(true),
    SIGN_OFF,
  ].filter(Boolean).join('\n\n');
}
