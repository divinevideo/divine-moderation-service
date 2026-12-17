// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Tests /api/v1/notify with a suspension reason, from the request to the decrypted message
// ABOUTME: Also pins every message sent without one: content notices as before, account notices in the shared voice (#258)

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { unwrapEvent } from 'nostr-tools/nip17';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import worker from './index.mjs';

const SK = generateSecretKey();
const PK = getPublicKey(SK);
const END = '2026-11-24T14:00:00.000Z';
const NOTE = 'An invented note nobody should log.';
const SUSPENSION = { reason: 'harassment_comments', qualifier: 'follows_earlier', banWarning: true, note: NOTE };
const DAYS = { value: 7, unit: 'days' };

const CONTACT = `If you have questions or think this was a mistake, go to Settings > Help & About Divine > Support Center in the Divine app and tap Contact Support, or visit divine.video/support.

Thank you,
The Divine Team`;
const message = (length, ending) => `Hi,

Your Divine account has been suspended${length} because of harassment in comments. This follows an earlier suspension. You can read more about what's expected of the Divine community in our community guidelines: divine.video/safety and divine.video/terms.

A note from our moderation team:
${NOTE}

${ending}

${CONTACT}`;
const WARNING = 'A future violation will result in an outright ban from the Divine platform.';
const TIMED = message(' for 7 days', `Your account will be restored on Tuesday 24 November 2026 at 14:00 UTC. ${WARNING} Please read the guidelines before you return to Divine.`);
const OPEN = message('', `${WARNING} Please take the time to read the guidelines.`);
const WITHDRAWN = message('', `Your suspension no longer has a set end date. ${WARNING} Please take the time to read the guidelines.`);

let published; // events handed to the fake relay
let logged; // content column of each dm_log insert
let relayAccepts;
let consoleCalls;

// No real sockets: the sender is pointed at one relay, and this answers for it.
class FakeRelay {
  constructor() {
    this.on = {};
    queueMicrotask(() => this.on.open?.());
  }
  addEventListener(type, callback) { this.on[type] = callback; }
  send(text) {
    const [type, event] = JSON.parse(text);
    if (type !== 'EVENT') return;
    published.push(event);
    this.on.message?.({ data: JSON.stringify(['OK', event.id, relayAccepts, '']) });
  }
  close() {}
}

function createEnv(overrides) {
  return {
    ALLOW_DEV_ACCESS: 'true',
    SERVICE_API_TOKEN: 'test-service-token',
    NOSTR_PRIVATE_KEY: 'deadbeef'.repeat(8),
    DM_RELAY_URLS: 'ws://127.0.0.1:1',
    BLOSSOM_DB: {
      prepare(sql) {
        return {
          bind(...values) { this.values = values; return this; },
          async run() {
            // prepareDmLogInsert binds content seventh.
            if (sql.includes('INSERT INTO dm_log')) logged.push(this.values[6]);
            return { success: true, meta: { changes: 0 } };
          },
          async first() { return null; },
          async all() { return { results: [] }; },
        };
      },
      async batch() { return []; },
      async exec() { return { count: 0 }; },
    },
    MODERATION_KV: {
      async get() { return null; },
      async put() {},
      async delete() {},
      async list() { return { keys: [], list_complete: true, cursor: null }; }
    },
    REPORT_POLLING_ENABLED: 'false',
    ...overrides
  };
}

async function notify(fields, envOverrides) {
  const response = await worker.fetch(
    new Request('http://localhost/api/v1/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipientPubkey: PK, ...fields })
    }),
    createEnv(envOverrides)
  );
  return { status: response.status, body: await response.text() };
}
const suspend = (fields, env) => notify({ action: 'ACCOUNT_SUSPENDED', ...fields }, env);

const sentTexts = () => published.map((event) => unwrapEvent(event, SK).content);
const loggedText = () => consoleCalls.map((args) => args.map((arg) => (arg instanceof Error ? `${arg.message}${arg.stack}` : typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')).join('\n');

beforeEach(() => {
  published = [];
  logged = [];
  relayAccepts = true;
  consoleCalls = [];
  vi.stubGlobal('WebSocket', FakeRelay);
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
    vi.spyOn(console, method).mockImplementation((...args) => { consoleCalls.push(args); });
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SENT = '{"success":true,"dm_sent":true,"reason":null}';
const SENT_MARKED = '{"success":true,"dm_sent":true,"reason":null,"suspension_message":true}';

// Account notices sent without the suspension field speak in the same voice as the
// suspension message (#258): the same guideline links, Contact Support line and sign-off.
// No "reply to this message", which not every suspended person can do.
describe('POST /api/v1/notify account notices without suspension', () => {
  const GUIDELINES = "You can read more about what's expected of the Divine community in our community guidelines: divine.video/safety and divine.video/terms.";
  const CONTACT = 'If you have questions or think this was a mistake, go to Settings > Help & About Divine > Support Center in the Divine app and tap Contact Support, or visit divine.video/support.';
  const SIGN_OFF = 'Thank you,\nThe Divine Team';
  const notice = (headline, contact = CONTACT) => `Hi,\n\n${headline} ${GUIDELINES}\n\n${contact}\n\n${SIGN_OFF}`;
  const SUSPENDED = notice("Your account has been suspended for violating Divine's content policies.");

  it.each([
    [{ action: 'ACCOUNT_SUSPENDED' }, SUSPENDED],
    [{ action: 'ACCOUNT_SUSPENDED', reason: 'harassment_dms', endsAt: null, endDateWithdrawn: false }, SUSPENDED],
    [{ action: 'ACCOUNT_SUSPENDED', endsAt: END }, notice("Your account has been suspended until Tuesday 24 November 2026 at 14:00 UTC for violating Divine's content policies.")],
    [{ action: 'ACCOUNT_SUSPENSION_CHANGED', endsAt: END }, notice('Your suspension now ends on Tuesday 24 November 2026 at 14:00 UTC.')],
    [{ action: 'ACCOUNT_SUSPENSION_CHANGED', endDateWithdrawn: true }, notice('Your account is suspended and no longer has a set end date.')],
    [{ action: 'ACCOUNT_BANNED' }, notice("Your account has been banned for violating Divine's content policies. This is a permanent action.")],
    // Nothing is being contested when an account comes back, so no "think this was a mistake".
    [{ action: 'ACCOUNT_RESTORED' }, notice('Your account has been restored and you can use Divine again.',
      'If you have questions, go to Settings > Help & About Divine > Support Center in the Divine app and tap Contact Support, or visit divine.video/support.')],
  ])('%j', async (fields, text) => {
    expect(await notify(fields)).toEqual({ status: 200, body: SENT });
    expect(sentTexts()).toEqual([text]);
    expect(logged).toEqual([text]);
  });
});

describe('POST /api/v1/notify content notices without suspension are unchanged', () => {
  const FOOTER = 'Learn more about our content policies: divine.video/terms | about.divine.video/faqs/ | divine.video/support';
  const APPEAL = 'If you believe this was a mistake, you can reply to this message to appeal.';

  // Literal copies of what was sent before the suspension field existed, odd report texts included.
  it.each([
    [{ action: 'PERMANENT_BAN' }, `Your content was removed because it was found to violate Divine's content policies.\n\n${APPEAL}\n\n\n${FOOTER}`],
    [{ action: 'AGE_RESTRICTED' }, `Your content has been age-restricted because it was found to contain material that may not be suitable for all audiences. It's still available, but only visible to viewers who have confirmed their age.\n\n\n${FOOTER}`],
    [{ action: 'QUARANTINE' }, `Your content is currently under review by our moderation team. A human moderator will take a look within 24 hours and either restore it or contact you with next steps.\n\nUntil then, the video is hidden from public feeds but still visible to you via the direct link below or from your profile when you're signed in. If you'd like to provide context, you can reply to this message.\n\n\n${FOOTER}`],
    [{ action: 'REPORT_OUTCOME_ACTION' }, `Thanks for your report. We've reviewed the reported content and it has been violate Divine's content policies.\n\n\nIf you have questions, you can reply to this message.\n\n${FOOTER}`],
    [{ action: 'REPORT_OUTCOME_NO_ACTION' }, `Thanks for your report. We've reviewed the reported content and no action was taken at this time.\n\ndivine.video/video/violate Divine's content policies\n\nIf you disagree with this outcome, you can reply to this message.\n\n${FOOTER}`],
  ])('%j', async (fields, text) => {
    expect(await notify(fields)).toEqual({ status: 200, body: SENT });
    expect(sentTexts()).toEqual([text]);
    expect(logged).toEqual([text]);
  });

  it('gives the same answer when no signing key is set', async () => {
    expect(await suspend({}, { NOSTR_PRIVATE_KEY: undefined }))
      .toEqual({ status: 200, body: '{"success":true,"dm_sent":false,"reason":"DM sending not configured"}' });
  });

  it('gives the same answer when no relay takes the message', async () => {
    relayAccepts = false;
    expect(await suspend({})).toEqual({ status: 200, body: '{"success":true,"dm_sent":false,"reason":"All relay publishes failed"}' });
  });

  it('still refuses endDateWithdrawn with ACCOUNT_SUSPENDED', async () => {
    expect(await suspend({ endDateWithdrawn: true }))
      .toEqual({ status: 400, body: '{"error":"endDateWithdrawn is only valid for ACCOUNT_SUSPENSION_CHANGED"}' });
    expect(published).toEqual([]);
  });
});

describe('POST /api/v1/notify with suspension', () => {
  it.each([
    ['an end', { endsAt: END, suspension: { ...SUSPENSION, length: DAYS } }, TIMED],
    ['no end', { suspension: SUSPENSION }, OPEN],
    ['an earlier end withdrawn', { suspension: SUSPENSION, endDateWithdrawn: true }, WITHDRAWN],
  ])('sends and saves the new message: %s', async (_name, fields, text) => {
    expect(await suspend(fields)).toEqual({ status: 200, body: SENT_MARKED });
    expect(sentTexts()).toEqual([text]);
    expect(logged).toEqual([text]);
    expect(loggedText()).toContain('suspension_message=true');
    expect(loggedText()).not.toContain(NOTE);
  });

  it('sends the cleaned note', async () => {
    await suspend({ suspension: { ...SUSPENSION, note: `  ${NOTE}\u202E\r\n` } });
    expect(sentTexts()).toEqual([OPEN]);
  });

  it('marks the answer when no signing key is set', async () => {
    expect(await suspend({ suspension: SUSPENSION }, { NOSTR_PRIVATE_KEY: undefined }))
      .toEqual({ status: 200, body: '{"success":true,"dm_sent":false,"reason":"DM sending not configured","suspension_message":true}' });
    expect(loggedText()).not.toContain(NOTE);
  });

  it('marks the answer, and logs no note, when no relay takes the message', async () => {
    relayAccepts = false;
    expect(await suspend({ suspension: SUSPENSION }))
      .toEqual({ status: 200, body: '{"success":true,"dm_sent":false,"reason":"All relay publishes failed","suspension_message":true}' });
    expect(loggedText()).not.toContain(NOTE);
  });

  it('shows no note when encrypting the message throws', async () => {
    // Hex of the right length, but not a point on the curve.
    const { status, body } = await suspend({ recipientPubkey: 'f'.repeat(64), suspension: SUSPENSION });
    expect(status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({ dm_sent: false, suspension_message: true });
    expect(body).not.toContain(NOTE);
    expect(loggedText()).toContain('Unexpected error');
    expect(loggedText()).not.toContain(NOTE);
  });

  it.each([
    ['null', { suspension: null }, 'suspension must be an object'],
    ['text', { suspension: NOTE }, 'suspension must be an object'],
    ['an unknown reason', { suspension: { ...SUSPENSION, reason: 'constructor' } }, 'suspension.reason must'],
    ['an unknown qualifier', { suspension: { ...SUSPENSION, qualifier: 'x' } }, 'suspension.qualifier must'],
    ['banWarning as text', { suspension: { ...SUSPENSION, banWarning: 'true' } }, 'suspension.banWarning must'],
    ['a note in an array', { suspension: { ...SUSPENSION, note: [NOTE] } }, 'suspension.note must be text'],
    ['a long note', { suspension: { ...SUSPENSION, note: NOTE.repeat(20) } }, 'suspension.note must be at most'],
    ['other without a note', { suspension: { reason: 'other', note: ' ' } }, 'suspension.note is required'],
    ['a bad length', { endsAt: END, suspension: { ...SUSPENSION, length: { value: 366, unit: 'days' } } }, 'suspension.length must'],
    ['a length without an end', { suspension: { ...SUSPENSION, length: DAYS } }, 'must be sent together'],
    ['an end without a length', { endsAt: END, suspension: SUSPENSION }, 'must be sent together'],
    ['a length with a null end', { endsAt: null, suspension: { ...SUSPENSION, length: DAYS } }, 'must be sent together'],
    ['an end and its withdrawal', { endsAt: END, endDateWithdrawn: true, suspension: { ...SUSPENSION, length: DAYS } }, 'endDateWithdrawn cannot be combined with endsAt'],
  ])('refuses %s', async (_name, fields, error) => {
    const { status, body } = await suspend(fields);
    expect(status).toBe(400);
    expect(Object.keys(JSON.parse(body))).toEqual(['error']);
    expect(JSON.parse(body).error).toContain(error);
    expect(body).not.toContain(NOTE);
    expect(loggedText()).not.toContain(NOTE);
    expect(published).toEqual([]);
  });

  it.each([
    ['ACCOUNT_SUSPENSION_CHANGED', { endsAt: END }],
    ['ACCOUNT_SUSPENSION_CHANGED', { endDateWithdrawn: true }],
    ['ACCOUNT_BANNED', {}],
    ['ACCOUNT_RESTORED', {}],
    ['PERMANENT_BAN', {}],
    ['AGE_RESTRICTED', {}],
    ['QUARANTINE', {}],
    ['REPORT_OUTCOME_ACTION', {}],
    ['REPORT_OUTCOME_NO_ACTION', {}],
  ])('refuses it with %s %j', async (action, fields) => {
    expect(await notify({ action, ...fields, suspension: SUSPENSION }))
      .toEqual({ status: 400, body: '{"error":"suspension is only valid for ACCOUNT_SUSPENDED"}' });
    expect(published).toEqual([]);
    expect(loggedText()).not.toContain(NOTE);
  });
});

describe('selectTemplate with a suspension', () => {
  it('uses the new message only for ACCOUNT_SUSPENDED', async () => {
    const { selectTemplate } = await import('./nostr/dm-sender.mjs');
    const suspension = { ...SUSPENSION, length: null };
    for (const [action, endsAt, endWithdrawn] of [
      ['ACCOUNT_SUSPENSION_CHANGED', END, false],
      ['ACCOUNT_SUSPENSION_CHANGED', null, true],
      ['ACCOUNT_BANNED', null, false],
      ['ACCOUNT_RESTORED', null, false],
      ['PERMANENT_BAN', null, false],
    ]) {
      const plain = selectTemplate(action, null, null, null, null, null, endsAt, endWithdrawn);
      expect(plain).toEqual(expect.any(String));
      expect(selectTemplate(action, null, null, null, null, null, endsAt, endWithdrawn, suspension)).toBe(plain);
    }
    expect(selectTemplate('ACCOUNT_SUSPENDED', null, null, null, null, null, null, false, suspension)).toBe(OPEN);
  });

  it('never calls a given end withdrawn, even one it cannot read', async () => {
    const { selectTemplate } = await import('./nostr/dm-sender.mjs');
    const suspension = { ...SUSPENSION, length: null };
    expect(selectTemplate('ACCOUNT_SUSPENDED', null, null, null, null, null, null, true, suspension)).toBe(WITHDRAWN);
    expect(selectTemplate('ACCOUNT_SUSPENDED', null, null, null, null, null, '', true, suspension)).toBe(WITHDRAWN);
    expect(selectTemplate('ACCOUNT_SUSPENDED', null, null, null, null, null, 'not a date', true, suspension)).toBe(OPEN);
    expect(selectTemplate('ACCOUNT_SUSPENDED', null, null, null, null, null, null, 'true', suspension)).toBe(OPEN);
  });
});
