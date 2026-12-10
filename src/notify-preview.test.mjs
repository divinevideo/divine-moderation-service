// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Tests /api/v1/notify/preview: the text it returns is the text /api/v1/notify sends for the same fields
// ABOUTME: Also that it refuses what notify refuses, sends and stores nothing, and never logs the note

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { unwrapEvent } from 'nostr-tools/nip17';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import worker from './index.mjs';
import { handleNotifyPreview } from './notify-preview.mjs';

const SK = generateSecretKey();
const PK = getPublicKey(SK);
const END = '2026-11-24T14:00:00.000Z';
const NOTE = 'An invented note nobody should log.';
const MAX_BODY = 16384;

let published; // events handed to the fake relay
let sql; // every statement the routes prepared or executed
let kvCalls; // every MODERATION_KV call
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
    this.on.message?.({ data: JSON.stringify(['OK', event.id, true, '']) });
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
      prepare(statement) {
        sql.push(statement);
        return {
          bind() { return this; },
          async run() { return { success: true, meta: { changes: 0 } }; },
          async first() { return null; },
          async all() { return { results: [] }; },
        };
      },
      async batch(statements) { sql.push('batch'); return statements.map(() => ({ results: [] })); },
      async exec(statement) { sql.push(statement); return { count: 0 }; },
    },
    MODERATION_KV: {
      async get(key) { kvCalls.push(['get', key]); return null; },
      async put(key) { kvCalls.push(['put', key]); },
      async delete(key) { kvCalls.push(['delete', key]); },
      async list() { kvCalls.push(['list']); return { keys: [], list_complete: true, cursor: null }; }
    },
    REPORT_POLLING_ENABLED: 'false',
    ...overrides
  };
}

async function post(path, body, { env, headers } = {}) {
  const response = await worker.fetch(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body)
    }),
    createEnv(env)
  );
  return { status: response.status, body: await response.text(), headers: response.headers };
}
const notify = (fields) => post('/api/v1/notify', { recipientPubkey: PK, ...fields });
const preview = (fields, options) => post('/api/v1/notify/preview', fields, options);

const sentTexts = () => published.map((event) => unwrapEvent(event, SK).content);
const logLines = () => consoleCalls.map((args) => args.map((arg) => (arg instanceof Error ? `${arg.name} ${arg.message}${arg.stack}` : typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
const previewLines = () => logLines().filter((line) => line.includes('/api/v1/notify/preview:'));

beforeEach(() => {
  published = [];
  sql = [];
  kvCalls = [];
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

const suspended = (suspension, end = {}) => ({ action: 'ACCOUNT_SUSPENDED', ...end, suspension });
const timed = { endsAt: END };
const week = { value: 7, unit: 'days' };

const PREVIEW_CASES = [
  ['harassment in comments', suspended({ reason: 'harassment_comments' })],
  ['harassment in DMs', suspended({ reason: 'harassment_dms' })],
  ['content guidelines', suspended({ reason: 'content_guidelines' })],
  ['other, with its required note', suspended({ reason: 'other', note: NOTE })],
  ['a more serious violation', suspended({ reason: 'harassment_comments', qualifier: 'more_serious' })],
  ['a follow-up suspension', suspended({ reason: 'harassment_dms', qualifier: 'follows_earlier' })],
  ['an explicit null qualifier', suspended({ reason: 'content_guidelines', qualifier: null })],
  ['a ban warning', suspended({ reason: 'harassment_comments', banWarning: true })],
  ['no ban warning', suspended({ reason: 'harassment_comments', banWarning: false })],
  ['a note with line breaks', suspended({ reason: 'harassment_comments', note: 'First line.\nSecond line.\n\n\n\nAfter a gap.' })],
  ['an emoji note', suspended({ reason: 'harassment_comments', note: 'Please stop \u{1F64F} \u{1F469}\u200D\u{1F469}\u200D\u{1F467} \u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}' })],
  ['a note with characters cleaning strips', suspended({ reason: 'harassment_comments', note: '  Hidden\u200B text\u202E here\tand\r\nthere\u0007.\u{E0041}  ' })],
  ['a length with endsAt', suspended({ reason: 'harassment_comments', banWarning: true, note: NOTE, length: week }, timed)],
  ['a one-hour length', suspended({ reason: 'harassment_dms', length: { value: 1, unit: 'hours' } }, timed)],
  ['a withdrawn end date', suspended({ reason: 'harassment_comments', qualifier: 'follows_earlier' }, { endDateWithdrawn: true })],
  ['no end, explicit nulls', suspended({ reason: 'harassment_comments', note: NOTE }, { endsAt: null, endDateWithdrawn: false })],
  // Without a suspension, notify sends the older message with no reason, and so does the preview.
  ['no suspension, open-ended', { action: 'ACCOUNT_SUSPENDED' }],
  ['no suspension, timed', { action: 'ACCOUNT_SUSPENDED', endsAt: END }],
  ['no suspension, explicit nulls', { action: 'ACCOUNT_SUSPENDED', endsAt: null, endDateWithdrawn: false }],
];

describe('POST /api/v1/notify/preview returns the message notify sends', () => {
  it.each(PREVIEW_CASES)('for %s', async (_name, fields) => {
    const sent = await notify(fields);
    expect(sent.status).toBe(200);
    expect(sentTexts()).toHaveLength(1);
    const [sentText] = sentTexts();

    const previewed = await preview(fields);
    expect(previewed.status).toBe(200);
    expect(JSON.parse(previewed.body)).toEqual({ text: sentText });
  });
});

describe('POST /api/v1/notify/preview refuses what notify refuses', () => {
  const SAME_REFUSALS = [
    ['an endsAt that does not parse', suspended({ reason: 'harassment_comments', length: week }, { endsAt: 'next week' })],
    ['a length without endsAt', suspended({ reason: 'harassment_comments', length: week })],
    ['endsAt without a length', suspended({ reason: 'harassment_comments' }, timed)],
    ['a withdrawal with endsAt', suspended({ reason: 'harassment_comments', length: week }, { endsAt: END, endDateWithdrawn: true })],
    ['a non-boolean endDateWithdrawn', suspended({ reason: 'harassment_comments' }, { endDateWithdrawn: 'yes' })],
    ['a null endDateWithdrawn', suspended({ reason: 'harassment_comments' }, { endDateWithdrawn: null })],
    ['a suspension that is not an object', suspended('harassment')],
    ['a null suspension', suspended(null)],
    ['an unknown reason', suspended({ reason: 'spam' })],
    ['an unknown qualifier', suspended({ reason: 'harassment_dms', qualifier: 'worse' })],
    ['a non-boolean banWarning', suspended({ reason: 'harassment_dms', banWarning: 'yes' })],
    ['other without a note', suspended({ reason: 'other' })],
    ['a note over the cap', suspended({ reason: 'harassment_comments', note: `${NOTE} ${'x'.repeat(500)}` })],
    ['a note that is not text', suspended({ reason: 'harassment_comments', note: 42 })],
    ['a length out of range', suspended({ reason: 'harassment_comments', length: { value: 366, unit: 'days' } }, timed)],
    ['an endsAt that does not parse, without a suspension', { action: 'ACCOUNT_SUSPENDED', endsAt: 'next week' }],
    ['a withdrawal without a suspension', { action: 'ACCOUNT_SUSPENDED', endDateWithdrawn: true }],
  ];

  it.each(SAME_REFUSALS)('refuses %s with the same 400', async (_name, fields) => {
    const fromNotify = await notify(fields);
    const fromPreview = await preview(fields);
    expect(fromNotify.status).toBe(400);
    expect(fromPreview.status).toBe(400);
    expect(fromPreview.body).toBe(fromNotify.body);
    expect(published).toHaveLength(0);
  });

  it('refuses a body that is not JSON with notify\'s text', async () => {
    const fromNotify = await post('/api/v1/notify', '{"action":');
    const fromPreview = await preview('{"action":');
    expect(fromPreview.status).toBe(400);
    expect(fromPreview.body).toBe(fromNotify.body);
    expect(JSON.parse(fromPreview.body)).toEqual({ error: 'Invalid JSON body' });
  });

  it('refuses a POST with no body with notify\'s 400', async () => {
    const empty = (path) => worker.fetch(new Request(`http://localhost${path}`, { method: 'POST' }), createEnv());
    const fromNotify = await empty('/api/v1/notify');
    const fromPreview = await empty('/api/v1/notify/preview');
    expect(fromNotify.status).toBe(400);
    expect(fromPreview.status).toBe(400);
    expect(await fromPreview.text()).toBe(await fromNotify.text());
  });

  it('refuses a body that starts with a byte-order mark, as notify does', async () => {
    // notify's request.json() keeps a leading BOM, so JSON.parse refuses the body there.
    const body = String.fromCodePoint(0xfeff) + JSON.stringify({ recipientPubkey: PK, ...suspended({ reason: 'harassment_comments' }) });
    const fromNotify = await post('/api/v1/notify', body);
    const fromPreview = await preview(body);
    expect(fromNotify.status).toBe(400);
    expect(fromPreview.status).toBe(400);
    expect(fromPreview.body).toBe(fromNotify.body);
    expect(published).toHaveLength(0);
  });

  it('refuses a body whose stream fails partway with notify\'s 400, and logs no server error', async () => {
    // As when the client goes away mid-upload: the caller's fault, not a 500.
    let pulls = 0;
    const request = new Request('http://localhost/api/v1/notify/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: new ReadableStream({
        pull(controller) {
          pulls += 1;
          if (pulls === 1) controller.enqueue(new TextEncoder().encode('{"action":"ACCOUNT_SUSPENDED",'));
          else controller.error(new TypeError('client went away'));
        }
      }),
      duplex: 'half'
    });
    const fromPreview = await worker.fetch(request, createEnv());
    // Notify's request.json() catch answers a stream that fails exactly as it answers JSON that
    // does not parse. It is not sent this stream: in workerd that leaves an unhandled rejection.
    const fromNotify = await post('/api/v1/notify', '{"action":');
    expect(fromNotify.status).toBe(400);
    expect(fromPreview.status).toBe(400);
    expect(await fromPreview.text()).toBe(fromNotify.body);
    expect(previewLines()).toEqual(['[API] /api/v1/notify/preview: preview 400']);
  });

  it('refuses another action rather than render its template', async () => {
    const response = await preview({ action: 'ACCOUNT_RESTORED', suspension: { reason: 'harassment_comments' } });
    expect(response.status).toBe(400);
    expect(JSON.parse(response.body)).toEqual({ error: 'action must be ACCOUNT_SUSPENDED' });
  });

  it('refuses a body with no action, including JSON null', async () => {
    expect(JSON.parse((await preview({ suspension: { reason: 'harassment_comments' } })).body)).toEqual({ error: 'action must be ACCOUNT_SUSPENDED' });
    expect(JSON.parse((await preview('null')).body)).toEqual({ error: 'action must be ACCOUNT_SUSPENDED' });
  });

});

describe('POST /api/v1/notify/preview has no side effects', () => {
  it('sends nothing and touches no D1, KV or relay', async () => {
    const response = await preview(suspended({ reason: 'harassment_comments', note: NOTE, length: week }, timed));
    expect(response.status).toBe(200);
    expect(published).toHaveLength(0);
    expect(sql).toEqual([]);
    expect(kvCalls).toEqual([]);
  });

  it('asks caches not to keep the answer, which holds the note', async () => {
    const response = await preview(suspended({ reason: 'harassment_comments', note: NOTE }));
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Content-Type')).toBe('application/json');
  });
});

describe('POST /api/v1/notify/preview routing', () => {
  const body = JSON.stringify(suspended({ reason: 'harassment_comments' }));
  const withToken = { method: 'POST', body, headers: { Authorization: 'Bearer test-service-token' } };
  const send = (url, init) => worker.fetch(new Request(url, init), createEnv());

  it('answers on the API host', async () => {
    const response = await send('https://moderation-api.divine.video/api/v1/notify/preview', withToken);
    expect(response.status).toBe(200);
    expect(JSON.parse(await response.text()).text).toContain('harassment in comments');
  });

  // fetch's host checks run before the route, so no other host serves the preview, even with a valid token.
  it.each([
    ['a workers.dev host', 'https://divine-moderation-service.protestnet.workers.dev'],
    ['the admin host', 'https://moderation.admin.divine.video'],
  ])('answers 404 on %s', async (_name, origin) => {
    const response = await send(`${origin}/api/v1/notify/preview`, withToken);
    expect(response.status).toBe(404);
    expect(previewLines()).toEqual([]);
  });

  it('leaves a GET to the routes after it', async () => {
    await send('http://localhost/api/v1/notify/preview');
    expect(previewLines()).toEqual([]);
  });
});

describe('POST /api/v1/notify/preview auth', () => {
  const fields = suspended({ reason: 'harassment_comments' });

  it('answers 401 without a credential when dev access is off', async () => {
    const response = await preview(fields, { env: { ALLOW_DEV_ACCESS: undefined } });
    expect(response.status).toBe(401);
    expect(response.body).not.toContain('text');
  });

  it('answers 401 before reading the body', async () => {
    const response = await preview('not json at all', { env: { ALLOW_DEV_ACCESS: undefined } });
    expect(response.status).toBe(401);
  });

  it('answers 401 for a wrong bearer token', async () => {
    const response = await preview(fields, { env: { ALLOW_DEV_ACCESS: undefined }, headers: { Authorization: 'Bearer wrong-token' } });
    expect(response.status).toBe(401);
  });

  it('accepts the service bearer token', async () => {
    const response = await preview(fields, { env: { ALLOW_DEV_ACCESS: undefined }, headers: { Authorization: 'Bearer test-service-token' } });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body).text).toContain('harassment in comments');
  });
});

describe('POST /api/v1/notify/preview size limit', () => {
  const padTo = (fields, bytes) => {
    const json = JSON.stringify(fields);
    return json + ' '.repeat(bytes - new TextEncoder().encode(json).length);
  };

  it('refuses a body over 16 KB before parsing it', async () => {
    const response = await preview('x'.repeat(MAX_BODY + 1));
    expect(response.status).toBe(413);
    expect(JSON.parse(response.body)).toEqual({ error: 'body too large' });
  });

  it('counts bytes, not characters', async () => {
    // 8,193 two-byte characters: under the limit in characters, over it in bytes.
    const response = await preview('é'.repeat(MAX_BODY / 2 + 1));
    expect(response.status).toBe(413);
  });

  it('accepts a body of exactly 16 KB', async () => {
    const response = await preview(padTo(suspended({ reason: 'harassment_comments' }), MAX_BODY));
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body).text).toContain('harassment in comments');
  });

  it('stops reading a streamed body with no Content-Length once it passes 16 KB', async () => {
    const CHUNK = 1024;
    const TOTAL = 1024 * 1024;
    let pulled = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (pulled >= TOTAL) { controller.close(); return; }
        pulled += CHUNK;
        controller.enqueue(new Uint8Array(CHUNK).fill(0x20));
      }
    });
    const request = new Request('http://localhost/api/v1/notify/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: stream,
      duplex: 'half'
    });
    expect(request.headers.get('Content-Length')).toBeNull();
    const response = await worker.fetch(request, createEnv());
    expect(response.status).toBe(413);
    // A little read-ahead is fine; reading the whole megabyte is not.
    expect(pulled).toBeLessThan(MAX_BODY + 64 * CHUNK);
  });

  it('cancels a streamed body once it passes 16 KB, so the sender stops', async () => {
    let cancelled = false;
    const stream = new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(1024).fill(0x20)); },
      cancel() { cancelled = true; }
    });
    const request = new Request('http://localhost/api/v1/notify/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: stream,
      duplex: 'half'
    });
    const response = await worker.fetch(request, createEnv());
    expect(response.status).toBe(413);
    expect(cancelled).toBe(true);
  });

  it('fits the largest note notify accepts: a full raw note of characters JSON must escape', async () => {
    // 2,000 UTF-16 units is the raw note cap; each \u0007 is escaped to six bytes.
    const fields = suspended({ reason: 'harassment_comments', banWarning: true, qualifier: 'follows_earlier', note: '\u0007'.repeat(2000), length: week }, timed);
    expect(new TextEncoder().encode(JSON.stringify(fields)).length).toBeGreaterThan(12000);

    const sent = await notify(fields);
    expect(sent.status).toBe(200);
    expect(sentTexts()).toHaveLength(1);
    const previewed = await preview(fields);
    expect(previewed.status).toBe(200);
    expect(JSON.parse(previewed.body)).toEqual({ text: sentTexts()[0] });
  });

  it('refuses early when Content-Length says the body is too large', async () => {
    const request = new Request('http://localhost/api/v1/notify/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(MAX_BODY + 1) },
      body: JSON.stringify(suspended({ reason: 'harassment_comments' }))
    });
    const response = await handleNotifyPreview(request, createEnv());
    expect(response.status).toBe(413);
  });
});

describe('POST /api/v1/notify/preview never logs the note', () => {
  const noteLines = () => logLines().filter((line) => line.includes(NOTE) || line.includes('invented'));

  it('logs one line and no note on success', async () => {
    await preview(suspended({ reason: 'harassment_comments', note: NOTE }));
    expect(previewLines()).toEqual(['[API] /api/v1/notify/preview: preview ok']);
    expect(noteLines()).toEqual([]);
  });

  it('logs one line and no note on a 400', async () => {
    const response = await preview(suspended({ reason: 'harassment_comments', note: `${NOTE} ${'y'.repeat(500)}` }));
    expect(response.status).toBe(400);
    expect(response.body).not.toContain('invented');
    expect(previewLines()).toEqual(['[API] /api/v1/notify/preview: preview 400']);
    expect(noteLines()).toEqual([]);
  });

  it('logs one line and no note on a 413', async () => {
    const response = await preview(JSON.stringify(suspended({ reason: 'harassment_comments', note: NOTE })) + ' '.repeat(MAX_BODY));
    expect(response.status).toBe(413);
    expect(previewLines()).toEqual(['[API] /api/v1/notify/preview: preview 413']);
    expect(noteLines()).toEqual([]);
  });

  it('answers 500 and logs only the error class when rendering throws', async () => {
    const request = new Request('http://localhost/api/v1/notify/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(suspended({ reason: 'harassment_comments', note: NOTE }))
    });
    const response = await handleNotifyPreview(request, createEnv(), { render: () => { throw new TypeError(NOTE); } });
    expect(response.status).toBe(500);
    expect(JSON.parse(await response.text())).toEqual({ error: 'preview failed' });
    expect(previewLines()).toEqual(['[API] /api/v1/notify/preview: preview 500 TypeError']);
    expect(noteLines()).toEqual([]);
  });

  it('answers 500 rather than an empty 200 when the renderer returns no text', async () => {
    const request = new Request('http://localhost/api/v1/notify/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(suspended({ reason: 'harassment_comments', note: NOTE }))
    });
    const response = await handleNotifyPreview(request, createEnv(), { render: () => undefined });
    expect(response.status).toBe(500);
    expect(JSON.parse(await response.text())).toEqual({ error: 'preview failed' });
    expect(previewLines()).toEqual(['[API] /api/v1/notify/preview: preview 500 TypeError']);
  });

  it.each([
    ['a one-word note fragment', 'invented', 'Error'],
    ['a custom class name', 'SuspensionError', 'Error'],
    ['RangeError', 'RangeError', 'RangeError'],
    ['SyntaxError', 'SyntaxError', 'SyntaxError'],
  ])('logs an error named %s only if it is a known class', async (_label, name, logged) => {
    const request = new Request('http://localhost/api/v1/notify/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(suspended({ reason: 'harassment_comments', note: NOTE }))
    });
    const error = new Error('boom');
    error.name = name;
    const response = await handleNotifyPreview(request, createEnv(), { render: () => { throw error; } });
    expect(response.status).toBe(500);
    expect(previewLines()).toEqual([`[API] /api/v1/notify/preview: preview 500 ${logged}`]);
    expect(noteLines()).toEqual([]);
  });

  it('logs no note when a thrown error carries it in its name', async () => {
    const request = new Request('http://localhost/api/v1/notify/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(suspended({ reason: 'harassment_comments', note: NOTE }))
    });
    const error = new Error('boom');
    error.name = NOTE;
    const response = await handleNotifyPreview(request, createEnv(), { render: () => { throw error; } });
    expect(response.status).toBe(500);
    expect(previewLines()).toEqual(['[API] /api/v1/notify/preview: preview 500 Error']);
    expect(noteLines()).toEqual([]);
  });
});
