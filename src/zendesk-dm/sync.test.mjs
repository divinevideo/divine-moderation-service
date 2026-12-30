// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Tests for the Zendesk DM sync tick: mode switch, forward-only cursor and enqueue, delivery to Zendesk,
// ABOUTME: solving answered tickets (never past an unseen delivery), pruning, and the status summary

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { getZendeskDmStatus, isAnswered, parseAllowlist, parseMode, runZendeskDmSync } from './sync.mjs';
import {
  acquireSyncLock,
  enqueueRows,
  getState,
  getTicketRow,
  initZendeskDmTables,
  markDone,
  markFailed,
  markTicketSolved,
  setState,
  upsertTicketRow,
} from './store.mjs';
import { ZendeskError } from './client.mjs';
import { solveNote, toNpub } from './format.mjs';
import { computeConversationId, initDmLogTable, logDm, markNoReplyNeeded, TYPED_MESSAGE_CUTOFF } from '../nostr/dm-store.mjs';

const MODERATOR = 'a'.repeat(64);
const PERSON_1 = '1'.repeat(64);
const PERSON_2 = '2'.repeat(64);
const PERSON_3 = '3'.repeat(64);

// The fake Zendesk, for the cursor and enqueue tests that only look at calls.
function recordingClient() {
  const zd = fakeZendesk();
  return { client: zd.client, calls: zd.calls };
}

function seed(person, { direction = 'incoming', messageType = 'creator_reply', content = 'text' } = {}) {
  const incoming = direction === 'incoming';
  return logDm(env.BLOSSOM_DB, {
    conversationId: computeConversationId(MODERATOR, person),
    direction,
    senderPubkey: incoming ? person : MODERATOR,
    recipientPubkey: incoming ? MODERATOR : person,
    messageType,
    content,
    nostrEventId: null,
  });
}

async function outboxIds() {
  const { results } = await env.BLOSSOM_DB.prepare('SELECT dm_log_id FROM zendesk_dm_outbox ORDER BY dm_log_id').all();
  return results.map((r) => r.dm_log_id);
}

function run(mode, extra = {}, client) {
  return runZendeskDmSync(
    { BLOSSOM_DB: env.BLOSSOM_DB, ZENDESK_DM_ALERTS: mode, ...ZENDESK_CONFIG, ...extra },
    { client, accountStatus: async () => () => 'active' },
  );
}

async function resetTables() {
  const db = env.BLOSSOM_DB;
  await db.prepare('DROP TABLE IF EXISTS zendesk_dm_outbox').run();
  await db.prepare('DROP TABLE IF EXISTS zendesk_dm_tickets').run();
  await db.prepare('DROP TABLE IF EXISTS zendesk_dm_state').run();
  await db.prepare('DROP TABLE IF EXISTS dm_log').run();
  await initZendeskDmTables(db);
  await initDmLogTable(db);
}

// The D1 binding, except that `fn` runs once just before the first statement
// whose SQL matches `pattern` executes, to land a write mid-step.
function dbWithHook(db, pattern, fn) {
  let fired = false;
  const fire = async () => {
    if (fired) return;
    fired = true;
    await fn();
  };
  const wrap = (stmt) => ({
    bind: (...args) => wrap(stmt.bind(...args)),
    first: async (...args) => { await fire(); return stmt.first(...args); },
    all: async (...args) => { await fire(); return stmt.all(...args); },
    run: async (...args) => { await fire(); return stmt.run(...args); },
  });
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql) => (pattern.test(sql) ? wrap(target.prepare(sql)) : target.prepare(sql));
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// The D1 binding, counting the statements prepared whose SQL matches `pattern`.
function countingDb(db, pattern) {
  const counter = { count: 0 };
  counter.db = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql) => {
          if (pattern.test(sql)) counter.count += 1;
          return target.prepare(sql);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return counter;
}

// Keeps the [ZENDESK-DM] lines out of the test output; the spies stay readable.
function quietConsole() {
  return ['log', 'warn', 'error'].map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
}

describe('zendesk-dm sync', () => {
  let logSpies;

  beforeEach(async () => {
    await resetTables();
    logSpies = quietConsole();
  });

  afterEach(() => {
    for (const spy of logSpies) spy.mockRestore();
  });

  it('parseMode treats only test and on as enabled', () => {
    expect(parseMode('On')).toBe('on');
    expect(parseMode(' test ')).toBe('test');
    expect(parseMode('true')).toBe('off');
    expect(parseMode('')).toBe('off');
    expect(parseMode(undefined)).toBe('off');
  });

  it('parseAllowlist trims, lowercases and drops non-hex', () => {
    const upper = 'ABCDEF0123456789'.repeat(4);
    const set = parseAllowlist(` ${upper}, npub1xyz,,`);
    expect([...set]).toEqual([upper.toLowerCase()]);
  });

  it('off makes no Zendesk calls and marks disabled', async () => {
    // Everything `on` would act on: a typed message waiting in the outbox, and
    // an open ticket whose conversation has been answered. The config is
    // complete and the secrets would resolve, so only the `off` check stands
    // between this tick and Zendesk.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in this test'));
    try {
      const answeredMsg = await seed(PERSON_2);
      await seed(PERSON_2, { direction: 'outgoing', messageType: 'moderator_reply' });
      await upsertTicketRow(env.BLOSSOM_DB, {
        conversation_id: conversationOf(PERSON_2),
        ticket_id: 4242,
        requester_id: 1,
        last_dm_log_id: answeredMsg.id,
        state: 'open',
        opened_at: '2026-12-01T00:00:00.000Z',
        solved_at: null,
      });
      const pending = await seed(PERSON_1);
      await enqueueRows(env.BLOSSOM_DB, [{ id: pending.id, conversation_id: conversationOf(PERSON_1) }]);
      const resolved = [];
      const secret = (name, value) => ({ get: async () => { resolved.push(name); return value; } });

      const summary = await runZendeskDmSync({
        BLOSSOM_DB: env.BLOSSOM_DB,
        ZENDESK_DM_ALERTS: 'off',
        ...ZENDESK_CONFIG,
        ...RECONCILE_CONFIG,
        ZENDESK_DM_SUBDOMAIN: secret('ZENDESK_DM_SUBDOMAIN', 'acme'),
        ZENDESK_DM_EMAIL: secret('ZENDESK_DM_EMAIL', 'agent@example.test'),
        ZENDESK_DM_API_TOKEN: secret('ZENDESK_DM_API_TOKEN', 'tok'),
      }, { accountStatus: active });

      expect(summary).toMatchObject({ mode: 'off', enqueued: 0, delivered: 0, reset: false, skipped: 0 });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(resolved).toEqual([]);
      expect(await outboxRow(pending.id)).toMatchObject({ status: 'pending', attempts: 0 });
      expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_2))).toMatchObject({ state: 'open', solved_at: null });
      expect(await getState(env.BLOSSOM_DB, 'disabled')).toBe('1');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('missing secrets log and leave the cursor alone', async () => {
    await seed(PERSON_1);
    // Full id config, so only the missing credentials can stop the run.
    const summary = await runZendeskDmSync({ BLOSSOM_DB: env.BLOSSOM_DB, ZENDESK_DM_ALERTS: 'on', ...ZENDESK_CONFIG });
    expect(summary.mode).toBe('on');
    expect(summary.configProblems).toBeUndefined();
    expect(summary.reset).toBe(false);
    expect(await getState(env.BLOSSOM_DB, 'cursor')).toBeNull();
    expect(await getState(env.BLOSSOM_DB, 'disabled')).toBeNull();
    const lines = logSpies.flatMap((spy) => spy.mock.calls.map((c) => c.join(' ')));
    const line = lines.find((l) => l.includes('[ZENDESK-DM]'));
    expect(line).toContain('ZENDESK_DM_SUBDOMAIN');
    expect(line).toContain('ZENDESK_DM_EMAIL');
    expect(line).toContain('ZENDESK_DM_API_TOKEN');
  });

  it('a whitespace-only secret counts as missing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in this test'));
    try {
      await seed(PERSON_1);
      const summary = await runZendeskDmSync({
        BLOSSOM_DB: env.BLOSSOM_DB,
        ZENDESK_DM_ALERTS: 'on',
        // Full id config, so only the blank credentials can stop the run.
        ...ZENDESK_CONFIG,
        ZENDESK_DM_SUBDOMAIN: 'acme',
        ZENDESK_DM_EMAIL: '   ',
        ZENDESK_DM_API_TOKEN: { get: async () => ' \n' },
      });

      expect(summary.configProblems).toBeUndefined();
      expect(summary.reset).toBe(false);
      expect(await getState(env.BLOSSOM_DB, 'cursor')).toBeNull();
      const line = logSpies.flatMap((spy) => spy.mock.calls.map((c) => c.join(' '))).find((l) => l.includes('missing secret'));
      expect(line).toContain('ZENDESK_DM_EMAIL');
      expect(line).toContain('ZENDESK_DM_API_TOKEN');
      expect(line).not.toContain('ZENDESK_DM_SUBDOMAIN');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('trims the secrets before building the Zendesk client', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 503 }));
    try {
      const secrets = {
        BLOSSOM_DB: env.BLOSSOM_DB,
        ZENDESK_DM_ALERTS: 'on',
        ...ZENDESK_CONFIG,
        ZENDESK_DM_SUBDOMAIN: ' acme\n',
        ZENDESK_DM_EMAIL: ' agent@example.test ',
        ZENDESK_DM_API_TOKEN: { get: async () => ' tok\n' },
      };
      await runZendeskDmSync(secrets, { accountStatus: active });
      await seed(PERSON_1);
      await runZendeskDmSync(secrets, { accountStatus: active });

      expect(fetchSpy).toHaveBeenCalled();
      const [url, init] = fetchSpy.mock.calls[0];
      expect(String(url).startsWith('https://acme.zendesk.com/')).toBe(true);
      const headers = new Headers(init.headers);
      expect(headers.get('Authorization')).toBe(`Basic ${btoa('agent@example.test/token:tok')}`);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  // A subdomain is one DNS label. Anything else either breaks every call or,
  // with a '/', '?' or '#', points the request, and its Authorization header,
  // at another host.
  for (const bad of ['acme.zendesk.com', 'https://acme.zendesk.com', 'evil.example/', 'acme?', 'ac me', '-acme']) {
    it(`a subdomain of ${JSON.stringify(bad)} is refused before anything runs, and never logged`, async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
      try {
        await seed(PERSON_1);
        const summary = await runZendeskDmSync({
          BLOSSOM_DB: env.BLOSSOM_DB,
          ZENDESK_DM_ALERTS: 'on',
          ...ZENDESK_CONFIG,
          ZENDESK_DM_SUBDOMAIN: bad,
          ZENDESK_DM_EMAIL: 'agent@example.test',
          ZENDESK_DM_API_TOKEN: 'tok',
        }, { accountStatus: active });

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(summary.reset).toBe(false);
        expect(await getState(env.BLOSSOM_DB, 'cursor')).toBeNull();
        const lines = logSpies.flatMap((spy) => spy.mock.calls.map((c) => c.join(' '))).filter((l) => l.includes('[ZENDESK-DM]'));
        expect(lines.join('\n')).toContain('ZENDESK_DM_SUBDOMAIN');
        for (const line of lines) expect(line).not.toContain(bad);
      } finally {
        fetchSpy.mockRestore();
      }
    });
  }

  it('first enabled run sets the cursor to MAX(id) and enqueues nothing', async () => {
    const { client, calls } = recordingClient();
    await seed(PERSON_1);
    const last = await seed(PERSON_2);
    // The delivery config is complete, so a row enqueued by mistake would reach the client.
    const summary = await run('on', ZENDESK_CONFIG, client);
    expect(summary).toMatchObject({ mode: 'on', enqueued: 0, reset: true, skipped: 0 });
    expect(await getState(env.BLOSSOM_DB, 'cursor')).toBe(String(last.id));
    expect(await getState(env.BLOSSOM_DB, 'disabled')).toBe('0');
    expect(await getState(env.BLOSSOM_DB, 'last_reset_at')).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(await outboxIds()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('first enabled run on a database without dm_log creates it and resets', async () => {
    const { client } = recordingClient();
    await env.BLOSSOM_DB.prepare('DROP TABLE dm_log').run();
    const summary = await run('on', {}, client);
    expect(summary.error).toBeUndefined();
    expect(summary).toMatchObject({ reset: true, skipped: 0 });
    expect(await getState(env.BLOSSOM_DB, 'cursor')).toBe('0');
  });

  it('enqueues only typed rows after the cursor', async () => {
    const { client } = recordingClient();
    await run('on', {}, client);
    const typed = await seed(PERSON_1);
    await seed(PERSON_1, { messageType: 'conversation_report' });
    await seed(PERSON_1, { direction: 'outgoing', messageType: 'moderator_reply' });
    const summary = await run('on', {}, client);
    expect(summary.enqueued).toBe(1);
    expect(summary.reset).toBe(false);
    expect(await outboxIds()).toEqual([typed.id]);
    const maxId = (await env.BLOSSOM_DB.prepare('SELECT MAX(id) AS m FROM dm_log').first()).m;
    expect(await getState(env.BLOSSOM_DB, 'cursor')).toBe(String(maxId));
  });

  // Rows that look typed but are not: an incoming creator_reply from before
  // TYPED_MESSAGE_CUTOFF (its content was not a typed message then), and an
  // outgoing creator_reply after it. The row exactly at the cutoff is typed.
  const BEFORE_CUTOFF = '2026-08-12 23:59:59';
  const AFTER_CUTOFF = '2026-12-01 00:00:00';
  async function seedNearTypedRows() {
    await insertDm(PERSON_1, { createdAt: BEFORE_CUTOFF });
    await insertDm(PERSON_2, { direction: 'outgoing', createdAt: AFTER_CUTOFF });
    return (await insertDm(PERSON_3, { createdAt: TYPED_MESSAGE_CUTOFF })).meta.last_row_id;
  }

  it('enqueues an incoming creator_reply at the cutoff, but not one before it or an outgoing one', async () => {
    const { client } = recordingClient();
    await run('on', {}, client);
    const typedId = await seedNearTypedRows();

    const summary = await run('on', {}, client);

    expect(summary.enqueued).toBe(1);
    expect(await outboxIds()).toEqual([typedId]);
  });

  it('a reset does not count a creator_reply from before the cutoff or an outgoing one as skipped', async () => {
    const { client } = recordingClient();
    await run('on', {}, client);
    await run('off', {}, client);
    await seedNearTypedRows();

    const summary = await run('on', {}, client);

    expect(summary).toMatchObject({ reset: true, skipped: 1, enqueued: 0 });
    expect(await getState(env.BLOSSOM_DB, 'last_reset_skipped')).toBe('1');
  });

  it('test enqueues only allowlisted senders and still advances the cursor', async () => {
    const { client } = recordingClient();
    const extra = { ZENDESK_DM_TEST_PUBKEYS: PERSON_1.toUpperCase() };
    await run('test', extra, client);
    const allowed = await seed(PERSON_1);
    const other = await seed(PERSON_2);
    const summary = await run('test', extra, client);
    expect(summary.enqueued).toBe(1);
    expect(await outboxIds()).toEqual([allowed.id]);
    expect(await getState(env.BLOSSOM_DB, 'cursor')).toBe(String(other.id));
  });

  it('test with an empty allowlist enqueues nothing', async () => {
    const { client } = recordingClient();
    await run('test', {}, client);
    const row = await seed(PERSON_1);
    const summary = await run('test', {}, client);
    expect(summary.enqueued).toBe(0);
    expect(await outboxIds()).toEqual([]);
    expect(await getState(env.BLOSSOM_DB, 'cursor')).toBe(String(row.id));
  });

  it('off then on resets and reports the skipped count', async () => {
    const { client } = recordingClient();
    await run('on', {}, client);
    await run('off', {}, client);
    await seed(PERSON_1);
    await seed(PERSON_2);
    const last = await seed(PERSON_3);
    const summary = await run('on', {}, client);
    expect(summary).toMatchObject({ reset: true, skipped: 3, enqueued: 0 });
    expect(await getState(env.BLOSSOM_DB, 'last_reset_skipped')).toBe('3');
    expect(await getState(env.BLOSSOM_DB, 'cursor')).toBe(String(last.id));
    expect(await getState(env.BLOSSOM_DB, 'disabled')).toBe('0');
    expect(await outboxIds()).toEqual([]);
  });

  it('a row logged during a reset is enqueued, not counted as skipped', async () => {
    const { client } = recordingClient();
    await run('on', {}, client);
    await run('off', {}, client);
    await seed(PERSON_1);
    const gapEnd = await seed(PERSON_2);
    let late;
    // Lands a new message between the reset reading MAX(id) and counting.
    const db = dbWithHook(env.BLOSSOM_DB, /COUNT\(\*\) AS n FROM dm_log/, async () => { late = await seed(PERSON_3); });

    const summary = await runZendeskDmSync(
      { BLOSSOM_DB: db, ZENDESK_DM_ALERTS: 'on', ...ZENDESK_CONFIG },
      { client, accountStatus: async () => () => 'active' },
    );

    expect(late).toBeDefined();
    expect(summary).toMatchObject({ reset: true, skipped: 2, enqueued: 1 });
    expect(await getState(env.BLOSSOM_DB, 'last_reset_skipped')).toBe('2');
    expect(await outboxIds()).toEqual([late.id]);
    expect(Number(await getState(env.BLOSSOM_DB, 'cursor'))).toBeGreaterThan(gapEnd.id);
  });

  it('test then on does not reset', async () => {
    const { client } = recordingClient();
    await run('test', { ZENDESK_DM_TEST_PUBKEYS: PERSON_1 }, client);
    const row = await seed(PERSON_2);
    const summary = await run('on', {}, client);
    expect(summary.reset).toBe(false);
    expect(summary.enqueued).toBe(1);
    expect(await outboxIds()).toEqual([row.id]);
  });
});

// In-memory Zendesk with the six client methods. Every call is recorded, and
// any other method a caller reaches for is recorded too (and does nothing), so
// a test can prove a call never happened.
//
// Ticket updates follow Zendesk's documented single-ticket update: `tags`
// replaces the whole list, `additional_tags` / `remove_tags` are refused (they
// belong to the bulk endpoint only), every change moves updated_at, a safe
// update with a stale updated_stamp is a 409 that applies nothing, and a closed
// ticket can't be updated (422).
function fakeZendesk() {
  const users = new Map();
  const tickets = new Map();
  const calls = [];
  const plans = [];
  let nextId = 900001;
  let clock = 0;
  const stamp = () => new Date(Date.UTC(2027, 0, 1) + 1000 * ++clock).toISOString();

  async function hook(method, phase) {
    const i = plans.findIndex((p) => p.method === method && p.phase === phase);
    if (i < 0) return;
    const plan = plans[i];
    plan.times -= 1;
    if (plan.times <= 0) plans.splice(i, 1);
    if (plan.fn) await plan.fn();
    if (plan.error) throw plan.error;
  }

  const userByExternalId = (externalId) => [...users.values()].find((u) => u.external_id === externalId);

  const methods = {
    async findUserByExternalId(externalId) {
      await hook('findUserByExternalId', 'before');
      const user = userByExternalId(externalId);
      return user ? { id: user.id } : null;
    },
    async createEndUser({ name, externalId }) {
      await hook('createEndUser', 'before');
      if (userByExternalId(externalId)) {
        throw new ZendeskError('Zendesk POST /api/v2/users.json failed: HTTP 422', { status: 422, code: 'RecordInvalid' });
      }
      const id = nextId++;
      users.set(id, { id, name, external_id: externalId, role: 'end-user' });
      await hook('createEndUser', 'after');
      return { id };
    },
    async findTicketByExternalId(externalId) {
      await hook('findTicketByExternalId', 'before');
      const ticket = [...tickets.values()].find((t) => t.external_id === externalId);
      return ticket ? { id: ticket.id, status: ticket.status } : null;
    },
    async getTicket(id) {
      await hook('getTicket', 'before');
      const ticket = tickets.get(Number(id));
      if (!ticket) return null;
      return {
        id: ticket.id,
        status: ticket.status,
        tags: [...ticket.tags],
        updatedAt: ticket.updated_at,
        requesterId: ticket.requester_id ?? null,
      };
    },
    async createTicket(ticket) {
      await hook('createTicket', 'before');
      const id = nextId++;
      const { comment, ...rest } = structuredClone(ticket);
      tickets.set(id, { ...rest, id, tags: [...(rest.tags ?? [])], comments: [comment], updated_at: stamp() });
      await hook('createTicket', 'after');
      return { id };
    },
    async updateTicket(id, update) {
      await hook('updateTicket', 'before');
      const path = `Zendesk PUT /api/v2/tickets/${id}.json failed`;
      const ticket = tickets.get(Number(id));
      if (!ticket) throw new ZendeskError(`${path}: HTTP 404`, { status: 404, code: 'RecordNotFound' });
      if ('additional_tags' in update || 'remove_tags' in update) {
        throw new ZendeskError(`${path}: HTTP 400`, { status: 400, code: 'InvalidParams' });
      }
      const { comment, safe_update: safe, updated_stamp: seen, ...rest } = structuredClone(update);
      if (safe && seen !== ticket.updated_at) {
        throw new ZendeskError(`${path}: HTTP 409`, { status: 409, code: 'UpdateConflict' });
      }
      if (ticket.status === 'closed') throw new ZendeskError(`${path}: HTTP 422`, { status: 422, code: 'RecordInvalid' });
      if (rest.tags) rest.tags = [...rest.tags];
      Object.assign(ticket, rest);
      if (comment) ticket.comments.push(comment);
      ticket.updated_at = stamp();
      await hook('updateTicket', 'after');
    },
  };

  const client = new Proxy({}, {
    get: (_t, name) => async (...args) => {
      calls.push({ method: String(name), args: structuredClone(args) });
      if (!(name in methods)) return {};
      return methods[name](...args);
    },
  });

  return {
    client,
    users,
    tickets,
    calls,
    // Throw `error` on the next `times` calls of `method`, before its effect,
    // or after it with { after: true } (Zendesk did the work, the reply was lost).
    fail(method, error, { times = 1, after = false } = {}) {
      plans.push({ method, phase: after ? 'after' : 'before', times, error });
    },
    // Run `fn` once just before the next call of `method` does its work.
    before(method, fn) {
      plans.push({ method, phase: 'before', times: 1, fn });
    },
    addUser(user) {
      const id = user.id ?? nextId++;
      users.set(id, { ...user, id });
      return id;
    },
    // A change made in Zendesk by someone else (an agent, a trigger): applies
    // `fn` to the ticket and moves its updated_at, so a safe update built from
    // an earlier read gets a 409.
    edit(ticket, fn) {
      fn(ticket);
      ticket.updated_at = stamp();
    },
    callsOf(method) {
      return calls.filter((c) => c.method === method);
    },
    allComments() {
      return [...tickets.values()].flatMap((t) => t.comments);
    },
  };
}

const ZENDESK_CONFIG = {
  ZENDESK_DM_GROUP_ID: '1000000000001',
  ZENDESK_DM_FORM_ID: '1000000000006',
  ZENDESK_DM_FIELD_PUBKEY: '1000000000002',
  ZENDESK_DM_FIELD_NPUB: '1000000000003',
  ZENDESK_DM_FIELD_CATEGORY: '1000000000004',
  ZENDESK_DM_FIELD_ISSUE: '1000000000005',
  MESSAGES_ADMIN_URL: 'https://admin.example.test',
};

const active = async () => () => 'active';

function tick(zd, { extra = {}, accountStatus = active, nowMs, clock, budgetMs, db = env.BLOSSOM_DB } = {}) {
  return runZendeskDmSync(
    { BLOSSOM_DB: db, ZENDESK_DM_ALERTS: 'on', ...ZENDESK_CONFIG, ...extra },
    { client: zd.client, accountStatus, nowMs, clock, budgetMs },
  );
}

function outboxRow(dmLogId) {
  return env.BLOSSOM_DB.prepare('SELECT * FROM zendesk_dm_outbox WHERE dm_log_id = ?').bind(dmLogId).first();
}

function conversationOf(person) {
  return computeConversationId(MODERATOR, person);
}

function onlyTicket(zd) {
  expect(zd.tickets.size).toBe(1);
  return [...zd.tickets.values()][0];
}

describe('config check', () => {
  let logSpies;

  beforeEach(async () => {
    await resetTables();
    logSpies = quietConsole();
  });

  afterEach(() => {
    for (const spy of logSpies) spy.mockRestore();
  });

  const loggedText = () => logSpies.flatMap((spy) => spy.mock.calls.map((c) => c.join(' '))).join('\n');

  const BAD_VALUES = { MESSAGES_ADMIN_URL: [''], default: ['', 'abc'] };
  for (const name of Object.keys(ZENDESK_CONFIG)) {
    for (const bad of BAD_VALUES[name] ?? BAD_VALUES.default) {
      it(`${name} ${bad === '' ? 'missing' : 'malformed'}: no Zendesk call, nothing delivered or failed, next run delivers`, async () => {
        const zd = fakeZendesk();
        await tick(zd);
        const msg = await seed(PERSON_1, { content: 'SECRET-MESSAGE-TEXT' });
        const cursorBefore = await getState(env.BLOSSOM_DB, 'cursor');

        const summary = await tick(zd, { extra: { [name]: bad } });

        expect(summary.configProblems).toEqual([name]);
        expect(summary).toMatchObject({ delivered: 0, failed: 0, retrying: 0, enqueued: 0, locked: false });
        expect(zd.calls).toEqual([]);
        expect(await outboxIds()).toEqual([]);
        expect(await getState(env.BLOSSOM_DB, 'cursor')).toBe(cursorBefore);
        const lines = loggedText().split('\n').filter((l) => l.includes('[ZENDESK-DM]') && l.includes(name));
        expect(lines).toHaveLength(1);
        expect(loggedText()).not.toContain('SECRET-MESSAGE-TEXT');
        if (bad) expect(loggedText()).not.toContain(bad);
        // The lock was released, so the next run is not blocked.
        const fixed = await tick(zd);
        expect(fixed.locked).toBe(false);
        expect(fixed.configProblems).toBeUndefined();
        expect(fixed.delivered).toBe(1);
        expect(await outboxRow(msg.id)).toMatchObject({ status: 'done' });
        expect(onlyTicket(zd).ticket_form_id).toBe(1000000000006);
      });
    }
  }

  it('a whitespace-padded value is trimmed, a malformed one is never logged', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await seed(PERSON_1);
    const summary = await tick(zd, { extra: { ZENDESK_DM_FIELD_ISSUE: ' 1000000000005\n', ZENDESK_DM_GROUP_ID: '12x-LEAKCHECK' } });
    expect(summary.configProblems).toEqual(['ZENDESK_DM_GROUP_ID']);
    expect(loggedText()).not.toContain('LEAKCHECK');
  });
});

describe('deliver', () => {
  let logSpies;

  beforeEach(async () => {
    await resetTables();
    logSpies = quietConsole();
  });

  afterEach(() => {
    for (const spy of logSpies) spy.mockRestore();
  });

  function loggedLines() {
    return logSpies.flatMap((spy) => spy.mock.calls.map((c) => c.join(' ')));
  }

  it('creates one ticket with the person as requester, private note, tags and fields', async () => {
    const zd = fakeZendesk();
    await seed(PERSON_1, { direction: 'outgoing', messageType: 'moderation_notice' });
    await tick(zd);
    const content = 'SECRET-MESSAGE-TEXT reach me at person@example.com';
    const msg = await seed(PERSON_1, { content });

    const summary = await tick(zd);

    expect(summary).toMatchObject({ delivered: 1, retrying: 0, failed: 0, stoppedEarly: false });
    const npub = toNpub(PERSON_1);
    expect(zd.users.size).toBe(1);
    const [user] = [...zd.users.values()];
    expect(user).toMatchObject({ name: npub, external_id: npub, role: 'end-user' });
    const ticket = onlyTicket(zd);
    expect(ticket.requester_id).toBe(user.id);
    expect(ticket.subject).toBe(`Moderation DM: ${npub}`);
    expect(ticket.group_id).toBe(1000000000001);
    expect(ticket.status).toBe('new');
    expect(ticket.external_id).toBe(`dm:${conversationOf(PERSON_1)}:${msg.id}`);
    expect(ticket.tags).toEqual(['dm_inbound', 'dm_status_active', 'dm_after_notice']);
    expect(ticket.custom_fields).toEqual([
      { id: 1000000000002, value: PERSON_1 },
      { id: 1000000000003, value: npub },
    ]);
    expect(ticket.ticket_form_id).toBe(1000000000006);
    expect('via_followup_source_id' in ticket).toBe(false);
    expect(ticket.comments).toEqual([{
      public: false,
      body: [
        `New message in Messages from ${npub}.`,
        `Open the conversation: https://admin.example.test/admin/messages?pubkey=${PERSON_1}`,
        'Account status: active',
        'Last thing we sent them: a moderation notice',
        'Reply in Messages. Replies posted here are not sent yet.',
      ].join('\n'),
    }]);

    expect(JSON.stringify(zd.calls)).not.toContain('SECRET-MESSAGE-TEXT');
    expect(loggedLines().join('\n')).not.toContain('SECRET-MESSAGE-TEXT');
    expect(loggedLines().join('\n')).not.toContain('person@example.com');

    expect(await outboxRow(msg.id)).toMatchObject({ status: 'done', attempts: 1, last_error: null, next_attempt_at: null });
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({
      ticket_id: ticket.id,
      requester_id: user.id,
      last_dm_log_id: msg.id,
      state: 'open',
    });
  });

  it('copies the text as a requester-authored public comment only when the switch is "true"', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await seed(PERSON_1, { content: 'upper-case switch' });
    await tick(zd, { extra: { ZENDESK_DM_COPY_TEXT: 'TRUE' } });
    await seed(PERSON_2, { content: 'switch unset' });
    await tick(zd);
    await seed(PERSON_3, { content: 'copied text' });
    await tick(zd, { extra: { ZENDESK_DM_COPY_TEXT: 'true' } });

    expect(zd.tickets.size).toBe(3);
    const byPerson = (person) => [...zd.tickets.values()].find((t) => t.custom_fields[0].value === person);
    for (const person of [PERSON_1, PERSON_2]) {
      const comments = byPerson(person).comments;
      expect(comments).toHaveLength(1);
      expect(comments[0].public).toBe(false);
    }
    const copied = byPerson(PERSON_3);
    expect(copied.comments).toHaveLength(2);
    expect(copied.comments[0].public).toBe(false);
    expect(copied.comments[1]).toEqual({ body: 'copied text', public: true, author_id: copied.requester_id });
    expect(zd.allComments().filter((c) => c.public !== false)).toHaveLength(1);
    expect(JSON.stringify(zd.calls)).not.toContain('upper-case switch');
    expect(JSON.stringify(zd.calls)).not.toContain('switch unset');
  });

  it('never updates an existing user', async () => {
    const zd = fakeZendesk();
    const npub = toNpub(PERSON_1);
    const existing = { id: 42, name: 'Existing Person', email: 'person@example.com', external_id: npub, role: 'end-user' };
    zd.addUser(existing);
    await tick(zd);
    await seed(PERSON_1);

    expect((await tick(zd)).delivered).toBe(1);

    expect(onlyTicket(zd).requester_id).toBe(42);
    expect(zd.users.size).toBe(1);
    expect(zd.users.get(42)).toEqual(existing);
    const userCalls = zd.calls.map((c) => c.method).filter((m) => /user/i.test(m));
    expect(userCalls).toEqual(['findUserByExternalId']);
  });

  it('a second message adds a private note to the same ticket and swaps status tags', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await seed(PERSON_1);
    await tick(zd);
    // Stamped well before the typed messages, so the conversation stays
    // unanswered and the solve step leaves the ticket alone.
    await insertDm(PERSON_1, { direction: 'outgoing', messageType: 'moderator_reply', createdAt: '2000-01-01 00:00:00' });
    const second = await seed(PERSON_1);

    const summary = await tick(zd, { accountStatus: async () => () => 'banned' });

    expect(summary.delivered).toBe(1);
    const ticket = onlyTicket(zd);
    expect(ticket.comments).toHaveLength(2);
    expect(ticket.comments.every((c) => c.public === false)).toBe(true);
    expect(ticket.comments[1].body).toContain('Account status: banned');
    expect(ticket.comments[1].body).toContain('Last thing we sent them: a moderator reply');
    expect([...ticket.tags].sort()).toEqual(['dm_after_reply', 'dm_inbound', 'dm_status_banned']);
    const updates = zd.callsOf('updateTicket');
    expect(updates).toHaveLength(1);
    expect(updates[0].args[1]).not.toHaveProperty('status');
    expect(updates[0].args[1]).toMatchObject({ safe_update: true });
    expect(zd.callsOf('findUserByExternalId')).toHaveLength(1);
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({
      ticket_id: ticket.id,
      last_dm_log_id: second.id,
      state: 'open',
    });
  });

  it('a new message keeps every tag it does not replace, including ones it does not own', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await seed(PERSON_1);
    await tick(zd);
    const ticket = onlyTicket(zd);
    // Added in Zendesk since: an agent's tag, the field option tags, and the
    // two dm_ tags a new message must not drop.
    zd.edit(ticket, (t) => t.tags.push('vip', 'trust___safety', 'moderation_dm', 'dm_returning', 'dm_reply_not_sent'));
    await seed(PERSON_1, { direction: 'outgoing', messageType: 'community_warning' });
    await seed(PERSON_1);

    expect((await tick(zd, { accountStatus: async () => () => 'suspended' })).delivered).toBe(1);

    expect([...ticket.tags].sort()).toEqual([
      'dm_after_warning', 'dm_inbound', 'dm_reply_not_sent', 'dm_returning', 'dm_status_suspended',
      'moderation_dm', 'trust___safety', 'vip',
    ]);
    expect(ticket.comments).toHaveLength(2);
    expect(zd.callsOf('updateTicket')).toHaveLength(1);
  });

  it('a 409 (the ticket changed since the read) re-reads and retries once, posting one note', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await seed(PERSON_1);
    await tick(zd);
    const ticket = onlyTicket(zd);
    // An agent tags the ticket between our read and our update.
    zd.before('updateTicket', () => zd.edit(ticket, (t) => t.tags.push('vip')));
    const second = await seed(PERSON_1);

    const summary = await tick(zd);

    expect(summary).toMatchObject({ delivered: 1, retrying: 0 });
    expect(zd.callsOf('updateTicket')).toHaveLength(2);
    expect(ticket.comments).toHaveLength(2);
    expect(ticket.tags).toContain('vip');
    expect(await outboxRow(second.id)).toMatchObject({ status: 'done' });
  });

  it('a second 409 is an ordinary failure: the row retries with backoff, no note lands, and the next row still goes', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await seed(PERSON_1);
    await tick(zd);
    const ticket = onlyTicket(zd);
    zd.before('updateTicket', () => zd.edit(ticket, (t) => t.tags.push('vip')));
    zd.before('updateTicket', () => zd.edit(ticket, (t) => t.tags.push('vip2')));
    const second = await seed(PERSON_1);
    const other = await seed(PERSON_2);
    const t0 = Date.parse('2027-01-01T00:00:00.000Z');

    const summary = await tick(zd, { nowMs: t0 });

    expect(summary).toMatchObject({ delivered: 1, retrying: 1, failed: 0, stoppedEarly: false });
    expect(zd.callsOf('updateTicket')).toHaveLength(2);
    expect(ticket.comments).toHaveLength(1);
    const row = await outboxRow(second.id);
    expect(row).toMatchObject({ status: 'pending', attempts: 1 });
    expect(row.last_error).toContain('409');
    expect(row.next_attempt_at).toBe(new Date(t0 + 60 * 1000).toISOString());
    expect(await outboxRow(other.id)).toMatchObject({ status: 'done' });
  });

  it('a retry after the note already landed does not post it again', async () => {
    const zd = fakeZendesk();
    const copy = { extra: { ZENDESK_DM_COPY_TEXT: 'true' } };
    await tick(zd, copy);
    await seed(PERSON_1, { content: 'first' });
    await tick(zd, copy);
    const ticket = onlyTicket(zd);
    // The note goes in, then the text copy (the next update) fails.
    zd.before('updateTicket', () => zd.fail('updateTicket', new ZendeskError('Zendesk PUT failed: HTTP 500', { status: 500 })));
    const second = await seed(PERSON_1, { content: 'second' });
    const t0 = Date.parse('2027-01-01T00:00:00.000Z');

    expect(await tick(zd, { ...copy, nowMs: t0 })).toMatchObject({ delivered: 0, retrying: 1 });
    expect(ticket.comments).toHaveLength(3);
    expect((await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).last_dm_log_id).toBe(second.id);

    expect(await tick(zd, { ...copy, nowMs: t0 + 2 * 60 * 1000 })).toMatchObject({ delivered: 1, retrying: 0 });

    expect(ticket.comments.map((c) => (c.public ? `copy:${c.body}` : 'note'))).toEqual([
      'note', 'copy:first', 'note', 'copy:second',
    ]);
    expect(await outboxRow(second.id)).toMatchObject({ status: 'done' });
    expect((await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).last_dm_log_id).toBe(second.id);
  });

  it('the text copy is authored by the ticket\'s live requester when Zendesk has merged them', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await seed(PERSON_1);
    await tick(zd);
    const ticket = onlyTicket(zd);
    const stored = ticket.requester_id;
    zd.edit(ticket, (t) => { t.requester_id = 4242; });
    await seed(PERSON_1, { content: 'copied text' });

    expect((await tick(zd, { extra: { ZENDESK_DM_COPY_TEXT: 'true' } })).delivered).toBe(1);

    expect(stored).not.toBe(4242);
    expect(ticket.comments.at(-1)).toEqual({ body: 'copied text', public: true, author_id: 4242 });
  });

  it('a ticket closed between the read and the note is left alone, and the retry opens a follow-up', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await seed(PERSON_1);
    await tick(zd);
    const old = onlyTicket(zd);
    zd.before('updateTicket', () => zd.edit(old, (t) => { t.status = 'closed'; }));
    const second = await seed(PERSON_1);
    const t0 = Date.parse('2027-01-01T00:00:00.000Z');

    expect(await tick(zd, { nowMs: t0 })).toMatchObject({ delivered: 0, retrying: 1, stoppedEarly: false });
    expect(old.comments).toHaveLength(1);
    expect(zd.tickets.size).toBe(1);
    expect((await outboxRow(second.id)).last_error).toContain('closed or deleted');

    expect((await tick(zd, { nowMs: t0 + 2 * 60 * 1000 })).delivered).toBe(1);
    const followUp = [...zd.tickets.values()].find((t) => t.id !== old.id);
    expect(followUp.via_followup_source_id).toBe(old.id);
    expect(old.comments).toHaveLength(1);
    expect(await outboxRow(second.id)).toMatchObject({ status: 'done' });
  });

  it('a message on a solved ticket reopens it', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await seed(PERSON_1);
    await tick(zd);
    const ticket = onlyTicket(zd);
    ticket.status = 'solved';
    const mapped = await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1));
    await markTicketSolved(env.BLOSSOM_DB, conversationOf(PERSON_1), new Date().toISOString(), mapped.last_dm_log_id);
    await seed(PERSON_1);

    expect((await tick(zd)).delivered).toBe(1);

    expect(zd.tickets.size).toBe(1);
    expect(ticket.status).toBe('open');
    expect(ticket.comments).toHaveLength(2);
    expect(ticket.comments[1].public).toBe(false);
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({ state: 'open', solved_at: null });
  });

  it('a message on a reopen row of a solved ticket reopens it in Zendesk and leaves the row open', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await seed(PERSON_1);
    await tick(zd);
    const ticket = onlyTicket(zd);
    // The failed corrective reopen: solved in Zendesk, row marked 'reopen'.
    ticket.status = 'solved';
    const mapped = await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1));
    await upsertTicketRow(env.BLOSSOM_DB, { ...mapped, state: 'reopen' });
    const next = await seed(PERSON_1);

    expect((await tick(zd)).delivered).toBe(1);

    expect(ticket.status).toBe('open');
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({ state: 'open', last_dm_log_id: next.id });
  });

  it('a message on a pending ticket reopens it with the note', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await seed(PERSON_1);
    await tick(zd);
    const ticket = onlyTicket(zd);
    ticket.status = 'pending';
    await seed(PERSON_1);

    expect((await tick(zd)).delivered).toBe(1);

    expect(ticket.status).toBe('open');
    expect(ticket.comments).toHaveLength(2);
    expect(ticket.comments[1].public).toBe(false);
  });

  it('a message on an open ticket sends status open with the note, so a solve landing meanwhile is undone', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await seed(PERSON_1);
    await tick(zd);
    const ticket = onlyTicket(zd);
    ticket.status = 'open';
    // An agent solves the ticket after the status read, before the note: the
    // safe update gets a 409, and the retry still sends status open.
    zd.before('updateTicket', () => zd.edit(ticket, (t) => { t.status = 'solved'; }));
    await seed(PERSON_1);

    expect((await tick(zd)).delivered).toBe(1);

    const updates = zd.callsOf('updateTicket');
    expect(updates.map((u) => u.args[1].status)).toEqual(['open', 'open']);
    expect(ticket.status).toBe('open');
    expect(ticket.comments).toHaveLength(2);
  });

  it('a message on a hold ticket adds the note and leaves the status', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await seed(PERSON_1);
    await tick(zd);
    const ticket = onlyTicket(zd);
    ticket.status = 'hold';
    await seed(PERSON_1);

    await tick(zd);

    expect(ticket.status).toBe('hold');
    expect(ticket.comments).toHaveLength(2);
    const [update] = zd.callsOf('updateTicket');
    expect(update.args[1]).not.toHaveProperty('status');
  });

  it('a message after the ticket closed makes a follow-up', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await seed(PERSON_1);
    await tick(zd);
    const old = onlyTicket(zd);
    old.status = 'closed';
    const second = await seed(PERSON_1);

    expect((await tick(zd)).delivered).toBe(1);

    expect(zd.tickets.size).toBe(2);
    const followUp = [...zd.tickets.values()].find((t) => t.id !== old.id);
    expect(followUp.via_followup_source_id).toBe(old.id);
    expect(followUp.requester_id).toBe(old.requester_id);
    expect(followUp.external_id).toBe(`dm:${conversationOf(PERSON_1)}:${second.id}`);
    expect(followUp.tags).toContain('dm_returning');
    expect(followUp.comments).toHaveLength(1);
    expect(old.comments).toHaveLength(1);
    expect(zd.users.size).toBe(1);
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({
      ticket_id: followUp.id,
      last_dm_log_id: second.id,
      state: 'open',
    });
  });

  it('a creator_reply from before the cutoff or an outgoing one earlier in the conversation is not "returning"', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await insertDm(PERSON_1, { createdAt: '2026-08-12 23:59:59' });
    await insertDm(PERSON_1, { direction: 'outgoing', createdAt: '2026-12-01 00:00:00' });
    await seed(PERSON_1);

    expect((await tick(zd)).delivered).toBe(1);

    expect(onlyTicket(zd).tags).not.toContain('dm_returning');
  });

  it('a deleted ticket makes a new one', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await seed(PERSON_1);
    await tick(zd);
    const oldId = onlyTicket(zd).id;
    zd.tickets.delete(oldId);
    await seed(PERSON_1);

    const summary = await tick(zd);

    expect(summary).toMatchObject({ delivered: 1, retrying: 0, failed: 0 });
    const ticket = onlyTicket(zd);
    expect(ticket.id).not.toBe(oldId);
    expect('via_followup_source_id' in ticket).toBe(false);
    expect((await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).ticket_id).toBe(ticket.id);
  });

  it('user created between search and create is reused on 422', async () => {
    const zd = fakeZendesk();
    const npub = toNpub(PERSON_1);
    let racedId;
    zd.before('createEndUser', () => { racedId = zd.addUser({ name: npub, external_id: npub }); });
    await tick(zd);
    await seed(PERSON_1);

    const summary = await tick(zd);

    expect(summary).toMatchObject({ delivered: 1, retrying: 0 });
    expect(zd.users.size).toBe(1);
    expect(onlyTicket(zd).requester_id).toBe(racedId);
    expect(zd.callsOf('findUserByExternalId')).toHaveLength(2);
  });

  it('a 422 with no user to reuse retries the row', async () => {
    const zd = fakeZendesk();
    zd.fail('createEndUser', new ZendeskError('Zendesk POST /api/v2/users.json failed: HTTP 422', { status: 422 }));
    await tick(zd);
    const msg = await seed(PERSON_1);

    const summary = await tick(zd);

    expect(summary).toMatchObject({ delivered: 0, retrying: 1 });
    expect(zd.tickets.size).toBe(0);
    expect(await outboxRow(msg.id)).toMatchObject({ status: 'pending', attempts: 1 });
  });

  // Proves the guards together, not any one alone: two concurrent ticks
  // interleave unpredictably, so the single-run lock, the claim lease or the
  // external-id lookup may be the one that stops the second ticket. The lease
  // alone is pinned by 'a run that outlives its lock is still held back by the
  // claim lease'.
  it('overlapping runs make one ticket (lock, claim lease and external-id lookup together)', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await seed(PERSON_1);

    const summaries = await Promise.all([tick(zd), tick(zd)]);

    expect(summaries.reduce((n, s) => n + s.delivered, 0)).toBe(1);
    expect(onlyTicket(zd).comments).toHaveLength(1);
    expect(zd.callsOf('createTicket')).toHaveLength(1);
    expect(zd.users.size).toBe(1);
  });

  it('a retry after a lost create response adopts the ticket instead of making another', async () => {
    const zd = fakeZendesk();
    // Zendesk creates the ticket, then the reply never arrives (a timeout).
    zd.fail('createTicket', new ZendeskError('Zendesk POST /api/v2/tickets.json timed out after 10s'), { after: true });
    await tick(zd);
    const msg = await seed(PERSON_1);
    const t0 = Date.parse('2027-01-01T00:00:00.000Z');

    expect((await tick(zd, { nowMs: t0 })).retrying).toBe(1);
    expect(zd.tickets.size).toBe(1);

    const summary = await tick(zd, { nowMs: t0 + 60 * 1000 });

    expect(summary.delivered).toBe(1);
    const ticket = onlyTicket(zd);
    expect(ticket.comments).toHaveLength(1);
    expect(zd.callsOf('createTicket')).toHaveLength(1);
    expect(await outboxRow(msg.id)).toMatchObject({ status: 'done', attempts: 2 });
    expect((await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).ticket_id).toBe(ticket.id);
  });

  it('retries with backoff, then fails after 10 attempts, and a failed row stops blocking its conversation', async () => {
    const zd = fakeZendesk();
    const error = new ZendeskError('Zendesk POST /api/v2/tickets.json failed: HTTP 500', { status: 500 });
    zd.fail('createTicket', error, { times: 10 });
    await tick(zd);
    const first = await seed(PERSON_1);
    const second = await seed(PERSON_1);
    const minutes = [1, 5, 15, 60, 60, 60, 60, 60, 60];
    let now = Date.parse('2027-01-01T00:00:00.000Z');

    for (let attempt = 1; attempt <= 9; attempt++) {
      const summary = await tick(zd, { nowMs: now });
      expect(summary).toMatchObject({ delivered: 0, retrying: 1, failed: 0 });
      const row = await outboxRow(first.id);
      const delay = minutes[attempt - 1] * 60 * 1000;
      expect(row).toMatchObject({ status: 'pending', attempts: attempt, last_error: error.message });
      expect(row.next_attempt_at).toBe(new Date(now + delay).toISOString());
      expect(await outboxRow(second.id)).toMatchObject({ status: 'pending', attempts: 0 });
      now += delay;
    }

    const last = await tick(zd, { nowMs: now });
    expect(last).toMatchObject({ delivered: 0, retrying: 0, failed: 1 });
    expect(await outboxRow(first.id)).toMatchObject({ status: 'failed', attempts: 10, next_attempt_at: null });
    expect(zd.tickets.size).toBe(0);

    const after = await tick(zd, { nowMs: now + 1000 });
    expect(after.delivered).toBe(1);
    expect(await outboxRow(second.id)).toMatchObject({ status: 'done' });
    expect(onlyTicket(zd).external_id).toBe(`dm:${conversationOf(PERSON_1)}:${second.id}`);
  });

  it('429 ends the tick\'s delivery early', async () => {
    const zd = fakeZendesk();
    zd.fail('findUserByExternalId', new ZendeskError('Zendesk GET /api/v2/users/search.json failed: HTTP 429', { status: 429, retryAfterSec: 120 }));
    await tick(zd);
    const first = await seed(PERSON_1);
    const second = await seed(PERSON_2);
    const t0 = Date.parse('2027-01-01T00:00:00.000Z');

    const summary = await tick(zd, { nowMs: t0 });

    expect(summary).toMatchObject({ delivered: 0, retrying: 1, failed: 0, stoppedEarly: true });
    expect(zd.calls.map((c) => c.method)).toEqual(['findUserByExternalId']);
    const row = await outboxRow(first.id);
    expect(row).toMatchObject({ status: 'pending', attempts: 1 });
    expect(row.next_attempt_at).toBe(new Date(t0 + 120 * 1000).toISOString());
    expect(await outboxRow(second.id)).toMatchObject({ status: 'pending', attempts: 0, last_error: null });
  });

  for (const [label, error] of [
    ['a 503', new ZendeskError('Zendesk POST failed: HTTP 503', { status: 503 })],
    ['a timeout', new ZendeskError('Zendesk POST timed out after 10s')],
    ['a 401', new ZendeskError('Zendesk POST failed: HTTP 401', { status: 401 })],
    ['a 403', new ZendeskError('Zendesk POST failed: HTTP 403', { status: 403 })],
  ]) {
    it(`${label} ends the tick's delivery early, after recording the retry`, async () => {
      const zd = fakeZendesk();
      zd.fail('findUserByExternalId', error);
      await tick(zd);
      const rows = [await seed(PERSON_1), await seed(PERSON_2), await seed(PERSON_3)];

      const summary = await tick(zd);

      expect(summary).toMatchObject({ delivered: 0, retrying: 1, failed: 0, stoppedEarly: true });
      expect(zd.callsOf('findUserByExternalId')).toHaveLength(1);
      expect(await outboxRow(rows[0].id)).toMatchObject({ status: 'pending', attempts: 1 });
      expect(await outboxRow(rows[1].id)).toMatchObject({ status: 'pending', attempts: 0 });
      expect(await outboxRow(rows[2].id)).toMatchObject({ status: 'pending', attempts: 0 });
    });
  }

  for (const [label, status] of [['a 422', 422], ['a 404', 404]]) {
    it(`${label} on one row still moves on to the next`, async () => {
      const zd = fakeZendesk();
      zd.fail('findUserByExternalId', new ZendeskError(`Zendesk failed: HTTP ${status}`, { status }));
      await tick(zd);
      const first = await seed(PERSON_1);
      const second = await seed(PERSON_2);

      const summary = await tick(zd);

      expect(summary).toMatchObject({ delivered: 1, retrying: 1, stoppedEarly: false });
      expect(await outboxRow(first.id)).toMatchObject({ status: 'pending', attempts: 1 });
      expect(await outboxRow(second.id)).toMatchObject({ status: 'done' });
    });
  }

  it('a huge Retry-After neither throws nor parks the row for more than an hour', async () => {
    const zd = fakeZendesk();
    zd.fail('findUserByExternalId', new ZendeskError('Zendesk failed: HTTP 429', { status: 429, retryAfterSec: 9999999999999 }));
    await tick(zd);
    const row = await seed(PERSON_1);
    const t0 = Date.parse('2027-01-01T00:00:00.000Z');

    const summary = await tick(zd, { nowMs: t0 });

    expect(summary.error).toBeUndefined();
    expect(summary).toMatchObject({ retrying: 1, stoppedEarly: true });
    expect((await outboxRow(row.id)).next_attempt_at).toBe(new Date(t0 + 60 * 60 * 1000).toISOString());
  });

  it('a Retry-After under the cap is still honoured over the backoff', async () => {
    const zd = fakeZendesk();
    zd.fail('findUserByExternalId', new ZendeskError('Zendesk failed: HTTP 429', { status: 429, retryAfterSec: 120 }));
    await tick(zd);
    const row = await seed(PERSON_1);
    const t0 = Date.parse('2027-01-01T00:00:00.000Z');

    await tick(zd, { nowMs: t0 });

    expect((await outboxRow(row.id)).next_attempt_at).toBe(new Date(t0 + 120 * 1000).toISOString());
  });

  it('stops starting rows once the time budget is used', async () => {
    const zd = fakeZendesk();
    let now = 0;
    zd.before('createTicket', () => { now += 60000; });
    await tick(zd);
    await seed(PERSON_1);
    const second = await seed(PERSON_2);

    const summary = await tick(zd, { clock: () => now, budgetMs: 60000 });

    expect(summary).toMatchObject({ delivered: 1, stoppedEarly: true });
    expect(zd.tickets.size).toBe(1);
    expect(await outboxRow(second.id)).toMatchObject({ status: 'pending', attempts: 0 });
  });

  describe('a burst in one conversation', () => {
    const notes = (ticket) => ticket.comments.map((c) => c.body);

    it('is delivered in one tick: one ticket, every row done, notes in order', async () => {
      const zd = fakeZendesk();
      await tick(zd);
      const rows = [await seed(PERSON_1, { content: 'one' }), await seed(PERSON_1, { content: 'two' }), await seed(PERSON_1, { content: 'three' })];
      const accountStatus = vi.fn(active);

      const summary = await tick(zd, { accountStatus });

      expect(summary).toMatchObject({ delivered: 3, retrying: 0, failed: 0, stoppedEarly: false });
      expect(zd.callsOf('createTicket')).toHaveLength(1);
      expect(zd.callsOf('updateTicket')).toHaveLength(2);
      for (const row of rows) expect(await outboxRow(row.id)).toMatchObject({ status: 'done' });
      expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({ last_dm_log_id: rows[2].id, state: 'open' });
      expect(notes(onlyTicket(zd))).toHaveLength(3);
      // Looked up once for the tick, not once per wave.
      expect(accountStatus).toHaveBeenCalledTimes(1);
    });

    it('plus a moderator reply is solved in the same tick', async () => {
      const zd = fakeZendesk();
      await env.BLOSSOM_DB.prepare('DELETE FROM dm_conversation_reply_state').run();
      await tick(zd, { extra: RECONCILE_CONFIG });
      await seed(PERSON_1);
      await seed(PERSON_1);
      await seed(PERSON_1);
      await seed(PERSON_1, { direction: 'outgoing', messageType: 'moderator_reply' });

      const summary = await tick(zd, { extra: RECONCILE_CONFIG });

      expect(summary).toMatchObject({ delivered: 3, solved: 1 });
      expect(onlyTicket(zd).status).toBe('solved');
      expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({ state: 'solved' });
    });

    it('parks a 4xx on the second message and does not reach the third that tick', async () => {
      const zd = fakeZendesk();
      await tick(zd);
      const first = await seed(PERSON_1);
      const second = await seed(PERSON_1);
      const third = await seed(PERSON_1);
      zd.fail('updateTicket', new ZendeskError('Zendesk PUT /api/v2/tickets/1.json failed: HTTP 422', { status: 422 }));

      const summary = await tick(zd);

      expect(summary).toMatchObject({ delivered: 1, retrying: 1, failed: 0, stoppedEarly: false });
      expect(await outboxRow(first.id)).toMatchObject({ status: 'done' });
      // Tried once, not claimed again in the same tick.
      expect(await outboxRow(second.id)).toMatchObject({ status: 'pending', attempts: 1 });
      expect(await outboxRow(third.id)).toMatchObject({ status: 'pending', attempts: 0, next_attempt_at: null });
      expect(zd.callsOf('updateTicket')).toHaveLength(1);
      expect(notes(onlyTicket(zd))).toHaveLength(1);
    });

    it('stops delivery on a 503 in the second wave and flags zendeskDown', async () => {
      const zd = fakeZendesk();
      await tick(zd);
      const first = await seed(PERSON_1);
      const second = await seed(PERSON_1);
      const third = await seed(PERSON_1);
      await seed(PERSON_2);
      zd.fail('updateTicket', new ZendeskError('Zendesk PUT /api/v2/tickets/1.json failed: HTTP 503', { status: 503 }));

      const summary = await tick(zd, { extra: RECONCILE_CONFIG });

      expect(summary).toMatchObject({ delivered: 2, retrying: 1, stoppedEarly: true });
      expect(await outboxRow(first.id)).toMatchObject({ status: 'done' });
      expect(await outboxRow(second.id)).toMatchObject({ status: 'pending', attempts: 1 });
      expect(await outboxRow(third.id)).toMatchObject({ status: 'pending', attempts: 0, next_attempt_at: null });
      expect(zd.callsOf('updateTicket')).toHaveLength(1);
      // Reconcile is skipped when Zendesk is down.
      expect(loggedLines().join('\n')).toContain('not solving tickets this tick');
    });

    it('never claims more than one batch in a tick', async () => {
      const zd = fakeZendesk();
      await tick(zd);
      const rows = [];
      for (let i = 0; i < 28; i++) rows.push(await seed(PERSON_1, { content: `m${i}` }));

      const summary = await tick(zd);

      expect(summary).toMatchObject({ delivered: 25, stoppedEarly: false });
      expect(notes(onlyTicket(zd))).toHaveLength(25);
      expect(await outboxRow(rows[24].id)).toMatchObject({ status: 'done' });
      expect(await outboxRow(rows[25].id)).toMatchObject({ status: 'pending', attempts: 0, next_attempt_at: null });

      expect((await tick(zd)).delivered).toBe(3);
    });

    it('caps a wave at what is left of the batch across conversations', async () => {
      const zd = fakeZendesk();
      await tick(zd);
      // Ten people, three messages each: waves of ten would reach 30 rows.
      const people = '456789abcd'.split('').map((digit) => digit.repeat(64));
      for (let i = 0; i < 3; i++) for (const person of people) await seed(person);

      const summary = await tick(zd);

      expect(summary.delivered).toBe(25);
      const { results } = await env.BLOSSOM_DB.prepare("SELECT COUNT(*) AS n FROM zendesk_dm_outbox WHERE status = 'pending'").all();
      expect(results[0].n).toBe(5);
    });

    it('checks the time budget between waves', async () => {
      const zd = fakeZendesk();
      let now = 0;
      zd.before('createTicket', () => { now += 60000; });
      await tick(zd);
      await seed(PERSON_1);
      const second = await seed(PERSON_1);

      const summary = await tick(zd, { clock: () => now, budgetMs: 60000 });

      expect(summary).toMatchObject({ delivered: 1, stoppedEarly: true });
      expect(await outboxRow(second.id)).toMatchObject({ status: 'pending', attempts: 0, next_attempt_at: null });
    });
  });

  it('claims nothing when the budget is already spent before deliver starts', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    const row = await seed(PERSON_1);
    // First read is the tick's start, every later one is past the budget.
    let reads = 0;
    const clock = () => (reads++ === 0 ? 0 : 100000);

    const summary = await tick(zd, { clock, budgetMs: 60000 });

    expect(summary.stoppedEarly).toBe(true);
    expect(await outboxRow(row.id)).toMatchObject({ status: 'pending', attempts: 0, next_attempt_at: null });
    expect(zd.calls).toEqual([]);
  });

  it('a status outside the four known ones is tagged dm_status_unknown', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await seed(PERSON_1);

    const summary = await tick(zd, { accountStatus: async () => () => 'deactivated' });

    expect(summary.delivered).toBe(1);
    const ticket = onlyTicket(zd);
    expect(ticket.tags).toContain('dm_status_unknown');
    expect(ticket.tags).not.toContain('dm_status_deactivated');
    expect(ticket.comments[0].body).toContain('Account status: unknown');
  });

  it('account status lookup failure still delivers with dm_status_unknown', async () => {
    const zd = fakeZendesk();
    let loads = 0;
    const accountStatus = async () => { loads += 1; throw new Error('relay unreachable'); };
    await tick(zd, { accountStatus });
    expect(loads).toBe(0);
    await seed(PERSON_1);
    await seed(PERSON_2);

    const summary = await tick(zd, { accountStatus });

    expect(summary.delivered).toBe(2);
    expect(loads).toBe(1);
    for (const ticket of zd.tickets.values()) {
      expect(ticket.tags).toContain('dm_status_unknown');
      expect(ticket.comments[0].body).toContain('Account status: unknown');
    }
  });

  it('fails a row whose dm_log entry is gone and moves on', async () => {
    const zd = fakeZendesk();
    await tick(zd);
    await enqueueRows(env.BLOSSOM_DB, [{ id: 999999, conversation_id: conversationOf(PERSON_1) }]);
    const msg = await seed(PERSON_2);

    const summary = await tick(zd);

    expect(summary).toMatchObject({ delivered: 1, failed: 1 });
    expect(await outboxRow(999999)).toMatchObject({ status: 'failed', last_error: 'dm_log row missing' });
    expect(await outboxRow(msg.id)).toMatchObject({ status: 'done' });
  });
});

describe('single-run lock', () => {
  let logSpies;
  const LOCK_MS = 4 * 60 * 1000;
  const t0 = Date.parse('2027-01-01T00:00:00.000Z');

  beforeEach(async () => {
    await resetTables();
    await env.BLOSSOM_DB.prepare('DELETE FROM dm_conversation_reply_state').run();
    logSpies = quietConsole();
  });

  afterEach(() => {
    for (const spy of logSpies) spy.mockRestore();
  });

  const loggedLines = () => logSpies.flatMap((spy) => spy.mock.calls.map((c) => c.join(' ')));
  const lockTick = (zd, nowMs, options = {}) => tick(zd, { ...options, nowMs, extra: { ...RECONCILE_CONFIG, ...options.extra } });

  // Work for every step: PERSON_1 has an open ticket and has been answered (a
  // solve is due), and PERSON_2 has a new message past the cursor (an enqueue
  // and a delivery are due).
  async function workForEveryStep(zd) {
    await lockTick(zd, t0 - 60 * 60 * 1000);
    await seed(PERSON_1);
    await lockTick(zd, t0 - 30 * 60 * 1000);
    await seed(PERSON_1, { direction: 'outgoing', messageType: 'moderator_reply' });
    const waiting = await seed(PERSON_2);
    return { ticket: onlyTicket(zd), waiting };
  }

  it('a run while another holds the lock makes no Zendesk call, changes nothing, and says so', async () => {
    const zd = fakeZendesk();
    const { ticket, waiting } = await workForEveryStep(zd);
    const cursor = await getState(env.BLOSSOM_DB, 'cursor');
    const callsBefore = zd.calls.length;
    await acquireSyncLock(env.BLOSSOM_DB, t0);
    logSpies.forEach((spy) => spy.mockClear());

    const summary = await lockTick(zd, t0 + 60 * 1000);

    expect(summary).toMatchObject({ mode: 'on', locked: true, enqueued: 0, delivered: 0, solved: 0, reset: false });
    expect(summary.error).toBeUndefined();
    expect(zd.calls).toHaveLength(callsBefore);
    expect(await getState(env.BLOSSOM_DB, 'cursor')).toBe(cursor);
    expect(await outboxRow(waiting.id)).toBeNull();
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({ state: 'open', solved_at: null });
    expect(ticket.status).not.toBe('solved');
    const lines = loggedLines().filter((l) => l.includes('[ZENDESK-DM]'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/lock/);
  });

  it('an expired lock is taken over', async () => {
    const zd = fakeZendesk();
    const { ticket, waiting } = await workForEveryStep(zd);
    await acquireSyncLock(env.BLOSSOM_DB, t0);

    // A millisecond before it expires the lock still holds.
    expect((await lockTick(zd, t0 + LOCK_MS - 1)).locked).toBe(true);
    const summary = await lockTick(zd, t0 + LOCK_MS);

    expect(summary).toMatchObject({ locked: false, enqueued: 1, delivered: 1, solved: 1 });
    expect(ticket.status).toBe('solved');
    expect(await outboxRow(waiting.id)).toMatchObject({ status: 'done' });
  });

  it('the lock is released after a normal run', async () => {
    const zd = fakeZendesk();
    await workForEveryStep(zd);

    expect((await lockTick(zd, t0)).locked).toBe(false);
    // Same instant, so only a released lock lets this run in.
    expect((await lockTick(zd, t0)).locked).toBe(false);
  });

  it('the lock is released after a run that throws', async () => {
    const zd = fakeZendesk();
    await workForEveryStep(zd);
    const db = dbWithHook(env.BLOSSOM_DB, /FROM dm_log WHERE id > \? ORDER BY id/, () => {
      throw new Error('enqueue read failed');
    });

    const failed = await lockTick(zd, t0, { db });

    expect(failed).toMatchObject({ locked: false, error: 'enqueue read failed' });
    expect((await lockTick(zd, t0)).locked).toBe(false);
  });

  it('a run whose lock was taken over after expiry does not release the new holder', async () => {
    const zd = fakeZendesk();
    await workForEveryStep(zd);
    // The run outlives its lock: mid-delivery, another run takes it over.
    zd.before('createTicket', async () => {
      expect(await acquireSyncLock(env.BLOSSOM_DB, t0 + LOCK_MS)).toBeTruthy();
    });

    const slow = await lockTick(zd, t0);

    expect(slow).toMatchObject({ locked: false, delivered: 1 });
    // The new holder still holds it.
    expect((await lockTick(zd, t0 + LOCK_MS + 1000)).locked).toBe(true);
  });

  it('off takes no lock', async () => {
    const zd = fakeZendesk();
    await workForEveryStep(zd);
    await setState(env.BLOSSOM_DB, 'disabled', '0');
    await acquireSyncLock(env.BLOSSOM_DB, t0);

    const summary = await lockTick(zd, t0 + 60 * 1000, { extra: { ZENDESK_DM_ALERTS: 'off' } });

    // Off still records itself as disabled, held lock or not, and leaves the
    // lock to its holder.
    expect(summary.locked).toBeFalsy();
    expect(await getState(env.BLOSSOM_DB, 'disabled')).toBe('1');
    expect((await lockTick(zd, t0 + 60 * 1000)).locked).toBe(true);
  });

  it('a run that outlives its lock is still held back by the claim lease', async () => {
    // The lock expires before the outbox lease (4 against 5 minutes), so a run
    // that takes over an expired lock while the old run is mid-delivery finds
    // the old run's rows still leased, and sends nothing twice.
    const zd = fakeZendesk();
    await workForEveryStep(zd);
    let takeover;
    zd.before('createTicket', async () => {
      takeover = await lockTick(zd, t0 + LOCK_MS);
    });

    const slow = await lockTick(zd, t0);

    expect(takeover).toMatchObject({ locked: false, delivered: 0 });
    expect(slow.delivered).toBe(1);
    expect(zd.callsOf('createTicket')).toHaveLength(2);
    expect(zd.tickets.size).toBe(2);
  });
});

describe('isAnswered', () => {
  it('a reply in the same second answers', () => {
    const at = '2026-12-01 10:00:00';
    expect(isAnswered({ lastTypedAt: at, lastReplyAt: at, noReplyNeededAt: null })).toBe('reply');
  });

  it('a mark set before an unseen message does not answer', () => {
    expect(isAnswered({
      lastTypedAt: '2026-12-01 10:00:05',
      lastReplyAt: null,
      noReplyNeededAt: '2026-12-01 10:00:04',
    })).toBe(false);
  });

  it('a mark at or after the message answers with no_reply_needed', () => {
    expect(isAnswered({
      lastTypedAt: '2026-12-01 10:00:05',
      lastReplyAt: '2026-12-01 09:00:00',
      noReplyNeededAt: '2026-12-01 10:00:05',
    })).toBe('no_reply_needed');
  });

  it('ignores the 30-day window', () => {
    expect(isAnswered({ lastTypedAt: '2026-10-21 10:00:00', lastReplyAt: null, noReplyNeededAt: null })).toBe(false);
    expect(isAnswered({ lastTypedAt: '2026-10-21 10:00:00', lastReplyAt: '2026-12-01 10:00:00', noReplyNeededAt: null })).toBe('reply');
  });

  it('a conversation with no typed message is never answered', () => {
    expect(isAnswered({ lastTypedAt: null, lastReplyAt: '2026-12-01 10:00:00', noReplyNeededAt: '2026-12-01 10:00:00' })).toBe(false);
  });
});

const RECONCILE_CONFIG = {
  ZENDESK_DM_FIELD_CATEGORY: '1000000000004',
  ZENDESK_DM_FIELD_ISSUE: '1000000000005',
};

function insertDm(person, { direction = 'incoming', messageType = 'creator_reply', createdAt }) {
  const incoming = direction === 'incoming';
  return env.BLOSSOM_DB.prepare(`
    INSERT INTO dm_log (conversation_id, direction, sender_pubkey, recipient_pubkey, message_type, content, created_at)
    VALUES (?, ?, ?, ?, ?, 'text', ?)
  `).bind(
    conversationOf(person), direction, incoming ? person : MODERATOR, incoming ? MODERATOR : person, messageType, createdAt,
  ).run();
}

describe('reconcile', () => {
  let logSpies;
  const reconcileTick = (zd, options = {}) => tick(zd, { ...options, extra: { ...RECONCILE_CONFIG, ...options.extra } });

  // A delivered ticket for PERSON_1, still waiting on us.
  async function waitingTicket(zd) {
    await reconcileTick(zd);
    const msg = await seed(PERSON_1, { content: 'SECRET-MESSAGE-TEXT' });
    await reconcileTick(zd);
    const ticket = onlyTicket(zd);
    // An agent replied in Zendesk, which tags the ticket.
    zd.edit(ticket, (t) => t.tags.push('dm_reply_not_sent'));
    return { ticket, msg };
  }

  const reply = (person = PERSON_1) => seed(person, { direction: 'outgoing', messageType: 'moderator_reply' });

  beforeEach(async () => {
    await resetTables();
    await env.BLOSSOM_DB.prepare('DELETE FROM dm_conversation_reply_state').run();
    logSpies = quietConsole();
  });

  afterEach(() => {
    for (const spy of logSpies) spy.mockRestore();
  });

  const loggedText = () => logSpies.flatMap((spy) => spy.mock.calls.map((c) => c.join(' '))).join('\n');

  it('solves on a Messages reply with Category, Issue, private note and removes dm_reply_not_sent', async () => {
    const zd = fakeZendesk();
    const { ticket } = await waitingTicket(zd);
    expect(ticket.status).toBe('new');
    zd.edit(ticket, (t) => t.tags.push('vip'));
    await reply();

    const summary = await reconcileTick(zd);

    expect(summary.solved).toBe(1);
    expect(ticket.status).toBe('solved');
    expect(ticket.custom_fields).toEqual([
      { id: 1000000000004, value: 'trust___safety' },
      { id: 1000000000005, value: 'moderation_dm' },
    ]);
    // Only dm_reply_not_sent goes; the field option tags come with the fields.
    expect([...ticket.tags].sort()).toEqual([
      'dm_inbound', 'dm_status_active', 'dm_unprompted', 'moderation_dm', 'trust___safety', 'vip',
    ]);
    const solves = zd.callsOf('updateTicket').filter((c) => c.args[1].status === 'solved');
    expect(solves).toHaveLength(1);
    expect(solves[0].args[1]).toMatchObject({ safe_update: true });
    expect(ticket.comments.at(-1)).toEqual({ body: solveNote('reply'), public: false });
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({ state: 'solved' });
    expect(loggedText()).not.toContain('SECRET-MESSAGE-TEXT');
  });

  it('solves on No reply needed with that note', async () => {
    const zd = fakeZendesk();
    const { ticket } = await waitingTicket(zd);
    await markNoReplyNeeded(env.BLOSSOM_DB, conversationOf(PERSON_1));

    expect((await reconcileTick(zd)).solved).toBe(1);

    expect(ticket.status).toBe('solved');
    expect(ticket.comments.at(-1)).toEqual({ body: solveNote('no_reply_needed'), public: false });
  });

  it('leaves an unanswered ticket alone', async () => {
    const zd = fakeZendesk();
    const { ticket } = await waitingTicket(zd);
    const updates = zd.callsOf('updateTicket').length;

    expect((await reconcileTick(zd)).solved).toBe(0);

    expect(zd.callsOf('updateTicket')).toHaveLength(updates);
    expect(ticket.status).toBe('new');
  });

  it('a pending undelivered message keeps the ticket open', async () => {
    const zd = fakeZendesk();
    await waitingTicket(zd);
    // An answer dated far ahead covers every message by timestamp alone, so
    // only the pending outbox row can hold the ticket open.
    await insertDm(PERSON_1, { direction: 'outgoing', messageType: 'moderator_reply', createdAt: '2099-01-01 00:00:00' });
    const pending = await seed(PERSON_1);
    // Full config, so the run reaches reconcile. The delivery fails with a
    // per-row 422, which parks the row pending without stopping the tick.
    zd.fail('updateTicket', new ZendeskError('Zendesk PUT failed: HTTP 422', { status: 422 }));
    const updates = zd.callsOf('updateTicket').length;

    const summary = await reconcileTick(zd);

    expect(summary.configProblems).toBeUndefined();
    expect(summary.solved).toBe(0);
    expect(await outboxRow(pending.id)).toMatchObject({ status: 'pending', attempts: 1 });
    // Only the failed delivery: reconcile skipped the conversation.
    expect(zd.callsOf('updateTicket')).toHaveLength(updates + 1);
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({ state: 'open' });
  });

  it('a failed solve (422) leaves the row open and retries next tick', async () => {
    const zd = fakeZendesk();
    const { ticket } = await waitingTicket(zd);
    await reply();
    zd.fail('updateTicket', new ZendeskError('Zendesk PUT failed: HTTP 422', { status: 422, code: 'RecordInvalid' }));

    const first = await reconcileTick(zd);

    expect(first.solved).toBe(0);
    expect(first.error).toBeUndefined();
    expect(ticket.status).toBe('new');
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({ state: 'open' });
    expect(loggedText()).toContain(`ticket ${ticket.id}`);
    expect(loggedText()).toContain('RecordInvalid');

    expect((await reconcileTick(zd)).solved).toBe(1);
    expect(ticket.status).toBe('solved');
  });

  it('a deleted ticket is settled from the read, with no update', async () => {
    const zd = fakeZendesk();
    const { ticket } = await waitingTicket(zd);
    await reply();
    zd.tickets.delete(ticket.id);
    const updates = zd.callsOf('updateTicket').length;

    const summary = await reconcileTick(zd);

    expect(summary.error).toBeUndefined();
    expect(zd.callsOf('updateTicket')).toHaveLength(updates);
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({ state: 'solved' });
  });

  it('a 409 on the solve re-reads and retries once, adding one solve note', async () => {
    const zd = fakeZendesk();
    const { ticket } = await waitingTicket(zd);
    await reply();
    zd.before('updateTicket', () => zd.edit(ticket, (t) => t.tags.push('vip')));

    const summary = await reconcileTick(zd);

    expect(summary).toMatchObject({ solved: 1, stoppedEarly: false });
    expect(ticket.status).toBe('solved');
    expect(ticket.tags).toContain('vip');
    expect(ticket.tags).not.toContain('dm_reply_not_sent');
    expect(ticket.comments.filter((c) => c.body === solveNote('reply'))).toHaveLength(1);
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({ state: 'solved' });
  });

  it('a ticket closed during a 409 on the solve is settled from the re-read', async () => {
    const zd = fakeZendesk();
    const { ticket } = await waitingTicket(zd);
    await reply();
    zd.before('updateTicket', () => zd.edit(ticket, (t) => { t.status = 'closed'; }));

    expect((await reconcileTick(zd)).solved).toBe(0);

    expect(zd.callsOf('updateTicket').filter((c) => c.args[1].status === 'solved')).toHaveLength(1);
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({ state: 'solved' });
  });

  it('a second 409 on the solve leaves the row open for the next tick and never settles it', async () => {
    const zd = fakeZendesk();
    await twoAnsweredTickets(zd);
    const both = [...zd.tickets.values()];
    // Both tickets change under the first solve and its retry, so whichever
    // ticket is solved first gets two 409s and the other goes through.
    const touchBoth = () => both.forEach((ticket) => zd.edit(ticket, (t) => t.tags.push('vip')));
    zd.before('updateTicket', touchBoth);
    zd.before('updateTicket', touchBoth);
    const before = zd.calls.length;

    const summary = await reconcileTick(zd);

    expect(summary).toMatchObject({ solved: 1, stoppedEarly: false });
    // Read, 409, re-read, 409, then straight on to the next ticket: a 409 is
    // not a reason to look the ticket up as possibly finished.
    expect(zd.calls.slice(before).map((c) => c.method)).toEqual([
      'getTicket', 'updateTicket', 'getTicket', 'updateTicket', 'getTicket', 'updateTicket',
    ]);
    const stuck = both.find((t) => t.status === 'new');
    expect(both.find((t) => t !== stuck).status).toBe('solved');
    expect(stuck.comments.some((c) => c.body === solveNote('reply'))).toBe(false);
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(stuck.custom_fields[0].value))).toMatchObject({ state: 'open' });
    expect(loggedText()).toContain('UpdateConflict');

    expect((await reconcileTick(zd)).solved).toBe(1);
    expect(stuck.status).toBe('solved');
  });

  // Two delivered tickets, both answered, so both are due a solve.
  async function twoAnsweredTickets(zd) {
    await reconcileTick(zd);
    await seed(PERSON_1);
    await seed(PERSON_2);
    await reconcileTick(zd);
    await reply(PERSON_1);
    await reply(PERSON_2);
  }

  it('an outgoing creator_reply does not count as a typed message, so it cannot hold a ticket open', async () => {
    const zd = fakeZendesk();
    const { ticket } = await waitingTicket(zd);
    await reply();
    // Far later than the reply; were it typed, the conversation would be unanswered.
    await insertDm(PERSON_1, { direction: 'outgoing', messageType: 'creator_reply', createdAt: '2999-01-01 00:00:00' });

    const summary = await reconcileTick(zd);

    expect(summary.solved).toBe(1);
    expect(ticket.status).toBe('solved');
  });

  it('a creator_reply from before the cutoff is not a typed message, so it never leads to a solve', async () => {
    const zd = fakeZendesk();
    await reconcileTick(zd);
    await insertDm(PERSON_2, { createdAt: '2026-08-12 23:59:59' });
    await upsertTicketRow(env.BLOSSOM_DB, {
      conversation_id: conversationOf(PERSON_2),
      ticket_id: 4242,
      requester_id: 1,
      last_dm_log_id: 1,
      state: 'open',
      opened_at: '2026-12-01T00:00:00.000Z',
      solved_at: null,
    });
    await reply(PERSON_2);
    const before = zd.calls.length;

    const summary = await reconcileTick(zd);

    expect(zd.calls).toHaveLength(before);
    expect(summary.solved).toBe(0);
  });

  it('a 4xx on one live ticket does not stop the next', async () => {
    const zd = fakeZendesk();
    await twoAnsweredTickets(zd);
    zd.fail('updateTicket', new ZendeskError('Zendesk PUT failed: HTTP 422', { status: 422 }));

    const summary = await reconcileTick(zd);

    expect(summary.solved).toBe(1);
    expect(summary.stoppedEarly).toBe(false);
    expect([...zd.tickets.values()].map((t) => t.status).sort()).toEqual(['new', 'solved']);
  });

  for (const [label, error] of [
    ['a 429', new ZendeskError('Zendesk PUT failed: HTTP 429', { status: 429, retryAfterSec: 30 })],
    ['a timeout', new ZendeskError('Zendesk PUT timed out after 10s')],
    ['a 5xx', new ZendeskError('Zendesk PUT failed: HTTP 503', { status: 503 })],
  ]) {
    it(`${label} on a solve stops reconcile for the tick, with no fallback lookup`, async () => {
      const zd = fakeZendesk();
      await twoAnsweredTickets(zd);
      zd.fail('updateTicket', error);
      const before = zd.calls.length;

      const summary = await reconcileTick(zd);

      const tickCalls = zd.calls.slice(before).map((c) => c.method);
      expect(tickCalls).toEqual(['getTicket', 'updateTicket']);
      expect(summary).toMatchObject({ solved: 0, stoppedEarly: true });
      expect(summary.error).toBeUndefined();
      expect([...zd.tickets.values()].map((t) => t.status)).toEqual(['new', 'new']);
      for (const person of [PERSON_1, PERSON_2]) {
        expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(person))).toMatchObject({ state: 'open' });
      }

      expect((await reconcileTick(zd)).solved).toBe(2);
    });
  }

  for (const [label, error] of [
    ['a 429', new ZendeskError('Zendesk GET failed: HTTP 429', { status: 429, retryAfterSec: 30 })],
    ['a 5xx', new ZendeskError('Zendesk GET failed: HTTP 503', { status: 503 })],
  ]) {
    it(`${label} on the read before a solve stops reconcile for the tick`, async () => {
      const zd = fakeZendesk();
      await twoAnsweredTickets(zd);
      zd.fail('getTicket', error);
      const before = zd.calls.length;

      const summary = await reconcileTick(zd);

      expect(zd.calls.slice(before).map((c) => c.method)).toEqual(['getTicket']);
      expect(summary).toMatchObject({ solved: 0, stoppedEarly: true });
    });
  }

  for (const [label, status] of [['a 401', 401], ['a 403', 403]]) {
    it(`${label} on the read before a solve stops reconcile for the tick`, async () => {
      const zd = fakeZendesk();
      await twoAnsweredTickets(zd);
      zd.fail('getTicket', new ZendeskError(`Zendesk GET failed: HTTP ${status}`, { status }));
      const before = zd.calls.length;

      const summary = await reconcileTick(zd);

      expect(zd.calls.slice(before).map((c) => c.method)).toEqual(['getTicket']);
      expect(summary).toMatchObject({ solved: 0, stoppedEarly: true });
    });

    it(`${label} on a solve stops reconcile for the tick, with no fallback lookup`, async () => {
      const zd = fakeZendesk();
      await twoAnsweredTickets(zd);
      zd.fail('updateTicket', new ZendeskError(`Zendesk PUT failed: HTTP ${status}`, { status }));
      const before = zd.calls.length;

      const summary = await reconcileTick(zd);

      expect(zd.calls.slice(before).map((c) => c.method)).toEqual(['getTicket', 'updateTicket']);
      expect(summary).toMatchObject({ solved: 0, stoppedEarly: true });
      for (const person of [PERSON_1, PERSON_2]) {
        expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(person))).toMatchObject({ state: 'open' });
      }
    });
  }

  for (const [label, error] of [
    ['a 429', new ZendeskError('Zendesk GET failed: HTTP 429', { status: 429, retryAfterSec: 30 })],
    ['a 503', new ZendeskError('Zendesk GET failed: HTTP 503', { status: 503 })],
    ['a timeout', new ZendeskError('Zendesk GET timed out after 10s')],
    ['a 401', new ZendeskError('Zendesk GET failed: HTTP 401', { status: 401 })],
    ['a 403', new ZendeskError('Zendesk GET failed: HTTP 403', { status: 403 })],
  ]) {
    it(`${label} in delivery means reconcile makes no Zendesk call that tick`, async () => {
      const zd = fakeZendesk();
      await twoAnsweredTickets(zd);
      // A new message with nothing in Zendesk yet; its delivery hits the outage.
      await seed(PERSON_3);
      zd.fail('findUserByExternalId', error);
      const before = zd.calls.length;

      const summary = await reconcileTick(zd);

      expect(zd.calls.slice(before).map((c) => c.method)).toEqual(['findUserByExternalId']);
      expect(summary).toMatchObject({ solved: 0, stoppedEarly: true });
      expect(loggedText()).toContain('[ZENDESK-DM] Zendesk is down or refusing us, not solving tickets this tick');

      // The next tick, with Zendesk back, solves what was left.
      expect((await reconcileTick(zd)).solved).toBe(2);
    });
  }

  it('a 429 on the fallback lookup also stops reconcile for the tick', async () => {
    const zd = fakeZendesk();
    await twoAnsweredTickets(zd);
    // The solve is refused (422), then the lookup that follows is rate limited.
    zd.before('updateTicket', () => {
      zd.fail('getTicket', new ZendeskError('Zendesk GET failed: HTTP 429', { status: 429 }));
      throw new ZendeskError('Zendesk PUT failed: HTTP 422', { status: 422 });
    });
    const before = zd.calls.length;

    const summary = await reconcileTick(zd);

    expect(zd.calls.slice(before).map((c) => c.method)).toEqual(['getTicket', 'updateTicket', 'getTicket']);
    expect(summary).toMatchObject({ solved: 0, stoppedEarly: true });
  });

  it('a 404 the lookup cannot confirm leaves the row open', async () => {
    const zd = fakeZendesk();
    const { ticket } = await waitingTicket(zd);
    await reply();
    // A wrong host answers every call with a non-Zendesk 404 (no RecordNotFound
    // code), which proves nothing about the ticket. The update meets one, and
    // so does the lookup that follows it, so the row stays open.
    const notZendesk = (verb) => new ZendeskError(`Zendesk ${verb} failed: HTTP 404`, { status: 404 });
    zd.before('updateTicket', () => {
      zd.fail('getTicket', notZendesk('GET'));
      throw notZendesk('PUT');
    });
    const before = zd.calls.length;

    const summary = await reconcileTick(zd);

    // The read before the solve, the update, then the fallback lookup.
    expect(zd.calls.slice(before).map((c) => c.method)).toEqual(['getTicket', 'updateTicket', 'getTicket']);
    expect(summary).toMatchObject({ solved: 0, stoppedEarly: false });
    expect(ticket.status).toBe('new');
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({ state: 'open' });
  });

  it('shares one deadline with deliver: a slow deliver leaves reconcile nothing to start', async () => {
    const zd = fakeZendesk();
    const { ticket } = await waitingTicket(zd);
    await reply();
    await seed(PERSON_2);
    let now = 0;
    zd.before('createTicket', () => { now += 60000; });

    const summary = await reconcileTick(zd, { clock: () => now, budgetMs: 60000 });

    expect(summary).toMatchObject({ delivered: 1, solved: 0, stoppedEarly: true });
    expect(ticket.status).toBe('new');
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({ state: 'open' });
  });

  it('never solves past a delivery that landed meanwhile, and reopens the ticket', async () => {
    const zd = fakeZendesk();
    const { ticket, msg } = await waitingTicket(zd);
    await reply();
    zd.before('updateTicket', async () => {
      const mapped = await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1));
      await upsertTicketRow(env.BLOSSOM_DB, { ...mapped, last_dm_log_id: msg.id + 100, state: 'open', solved_at: null });
    });

    const summary = await reconcileTick(zd);

    expect(summary.solved).toBe(0);
    const updates = zd.callsOf('updateTicket');
    expect(updates.at(-1).args).toEqual([ticket.id, { status: 'open' }]);
    expect(ticket.status).toBe('open');
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({
      state: 'open',
      last_dm_log_id: msg.id + 100,
    });
  });

  it('a closed ticket is settled from the read, with no update', async () => {
    const zd = fakeZendesk();
    const { ticket } = await waitingTicket(zd);
    await reply();
    zd.edit(ticket, (t) => { t.status = 'closed'; });
    const updates = zd.callsOf('updateTicket').length;

    expect((await reconcileTick(zd)).solved).toBe(0);

    expect(zd.callsOf('updateTicket')).toHaveLength(updates);
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({ state: 'solved' });
  });

  it('a ticket closed between the read and the solve (422) is settled instead of retried forever', async () => {
    const zd = fakeZendesk();
    const { ticket } = await waitingTicket(zd);
    await reply();
    // Closed without moving updated_at, so the update gets the 422, not a 409.
    zd.before('updateTicket', () => { ticket.status = 'closed'; });

    const summary = await reconcileTick(zd);

    expect(summary.solved).toBe(0);
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({ state: 'solved' });
    const before = zd.calls.length;
    await reconcileTick(zd);
    expect(zd.calls).toHaveLength(before);
  });

  it('a 422 on a ticket that is still live stays open for the next tick', async () => {
    const zd = fakeZendesk();
    await waitingTicket(zd);
    await reply();
    zd.fail('updateTicket', new ZendeskError('Zendesk PUT failed: HTTP 422', { status: 422 }));
    const getsBefore = zd.callsOf('getTicket').length;

    await reconcileTick(zd);

    // The read before the solve, then the fallback lookup that found the ticket live.
    expect(zd.callsOf('getTicket')).toHaveLength(getsBefore + 2);
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({ state: 'open' });
  });

  it('does not reopen when an overlapping run already solved the row at the same id', async () => {
    const zd = fakeZendesk();
    const { ticket } = await waitingTicket(zd);
    await reply();
    zd.before('updateTicket', async () => {
      const mapped = await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1));
      await markTicketSolved(env.BLOSSOM_DB, conversationOf(PERSON_1), new Date().toISOString(), mapped.last_dm_log_id);
    });

    await reconcileTick(zd);

    expect(zd.callsOf('updateTicket').some((c) => c.args[1].status === 'open')).toBe(false);
    expect(ticket.status).toBe('solved');
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1))).toMatchObject({ state: 'solved' });
  });

  it('a failed corrective reopen is logged as such, not as a solve failure', async () => {
    const zd = fakeZendesk();
    const { msg } = await waitingTicket(zd);
    await reply();
    zd.before('updateTicket', async () => {
      const mapped = await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1));
      await upsertTicketRow(env.BLOSSOM_DB, { ...mapped, last_dm_log_id: msg.id + 100, state: 'open', solved_at: null });
      zd.fail('updateTicket', new ZendeskError('Zendesk PUT failed: HTTP 500', { status: 500 }));
    });
    await reconcileTick(zd);

    expect(loggedText()).toContain('could not reopen ticket');
    expect(loggedText()).not.toContain('could not solve ticket');
  });

  // A delivery lands while the solve is in flight, so the solve is refused by
  // the row guard and the corrective reopen is sent, and `failure` is what that
  // reopen meets. The conversation stays answered (the reply is in dm_log).
  async function reopenFailsAfterConcurrentDelivery(zd, failure) {
    const { ticket, msg } = await waitingTicket(zd);
    await reply();
    zd.before('updateTicket', async () => {
      const mapped = await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1));
      await upsertTicketRow(env.BLOSSOM_DB, { ...mapped, last_dm_log_id: msg.id + 100, state: 'open', solved_at: null });
      zd.fail('updateTicket', failure);
    });
    const summary = await reconcileTick(zd);
    return { ticket, msg, summary };
  }

  const unanswer = () => env.BLOSSOM_DB.prepare("DELETE FROM dm_log WHERE message_type = 'moderator_reply'").run();
  const row1 = () => getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_1));
  const unprocessable = () => new ZendeskError('Zendesk PUT failed: HTTP 422', { status: 422 });

  it('a failed corrective reopen leaves the row in state reopen, tied to the delivery it read', async () => {
    const zd = fakeZendesk();
    const { ticket, msg, summary } = await reopenFailsAfterConcurrentDelivery(zd, unprocessable());

    expect(summary).toMatchObject({ solved: 0, stoppedEarly: false });
    expect(ticket.status).toBe('solved');
    expect(await row1()).toMatchObject({ state: 'reopen', last_dm_log_id: msg.id + 100 });
  });

  it('the next tick reopens the ticket of a reopen row and sets the row back to open', async () => {
    const zd = fakeZendesk();
    const { ticket, msg } = await reopenFailsAfterConcurrentDelivery(zd, unprocessable());
    await unanswer();

    await reconcileTick(zd);

    expect(zd.callsOf('updateTicket').at(-1).args).toEqual([ticket.id, { status: 'open' }]);
    expect(ticket.status).toBe('open');
    expect(await row1()).toMatchObject({ state: 'open', last_dm_log_id: msg.id + 100 });
  });

  it('a reopen row whose reopen keeps failing stays reopen and is tried again', async () => {
    const zd = fakeZendesk();
    const { ticket } = await reopenFailsAfterConcurrentDelivery(zd, unprocessable());
    await unanswer();
    zd.fail('updateTicket', unprocessable());

    await reconcileTick(zd);
    expect(await row1()).toMatchObject({ state: 'reopen' });
    expect(ticket.status).toBe('solved');

    await reconcileTick(zd);
    expect(ticket.status).toBe('open');
    expect(await row1()).toMatchObject({ state: 'open' });
  });

  it('a reopen row that has been answered by the next tick is solved', async () => {
    const zd = fakeZendesk();
    const { ticket } = await reopenFailsAfterConcurrentDelivery(zd, unprocessable());
    // Reopen the ticket by hand so the solve has something to do, as an agent might.
    zd.edit(ticket, (t) => { t.status = 'open'; });

    const summary = await reconcileTick(zd);

    expect(summary.solved).toBe(1);
    expect(ticket.status).toBe('solved');
    expect(await row1()).toMatchObject({ state: 'solved' });
  });

  it('a reopen row whose ticket has closed goes back to open with no update', async () => {
    const zd = fakeZendesk();
    const { ticket } = await reopenFailsAfterConcurrentDelivery(zd, unprocessable());
    await unanswer();
    zd.edit(ticket, (t) => { t.status = 'closed'; });
    const updates = zd.callsOf('updateTicket').length;

    await reconcileTick(zd);

    expect(zd.callsOf('updateTicket')).toHaveLength(updates);
    expect(await row1()).toMatchObject({ state: 'open' });
  });

  it('a reopen row whose ticket is gone goes back to open with no update', async () => {
    const zd = fakeZendesk();
    const { ticket } = await reopenFailsAfterConcurrentDelivery(zd, unprocessable());
    await unanswer();
    zd.tickets.delete(ticket.id);
    const updates = zd.callsOf('updateTicket').length;

    await reconcileTick(zd);

    expect(zd.callsOf('updateTicket')).toHaveLength(updates);
    expect(await row1()).toMatchObject({ state: 'open' });
  });

  it('a reopen row with a pending delivery is skipped: the delivery reopens the ticket itself', async () => {
    const zd = fakeZendesk();
    await reopenFailsAfterConcurrentDelivery(zd, unprocessable());
    await unanswer();
    // Backed off far into the future, so deliver leaves it pending.
    await enqueueRows(env.BLOSSOM_DB, [{ id: 999999, conversation_id: conversationOf(PERSON_1) }]);
    await env.BLOSSOM_DB.prepare("UPDATE zendesk_dm_outbox SET next_attempt_at = '2999-01-01T00:00:00.000Z' WHERE dm_log_id = 999999").run();
    const before = zd.calls.length;

    await reconcileTick(zd);

    expect(zd.calls.slice(before).filter((c) => c.method === 'updateTicket' && c.args[1].status === 'open')).toEqual([]);
  });

  it('a 5xx on the corrective reopen stops the step and leaves the row reopen', async () => {
    const zd = fakeZendesk();
    const { summary } = await reopenFailsAfterConcurrentDelivery(zd, new ZendeskError('Zendesk PUT failed: HTTP 503', { status: 503 }));

    expect(summary.stoppedEarly).toBe(true);
    expect(await row1()).toMatchObject({ state: 'reopen' });
  });

  it('a 5xx on the retried reopen stops the step too', async () => {
    const zd = fakeZendesk();
    await reopenFailsAfterConcurrentDelivery(zd, unprocessable());
    await unanswer();
    zd.fail('updateTicket', new ZendeskError('Zendesk PUT failed: HTTP 503', { status: 503 }));

    const summary = await reconcileTick(zd);

    expect(summary.stoppedEarly).toBe(true);
    expect(await row1()).toMatchObject({ state: 'reopen' });
  });

  it('a 4xx on the retried reopen leaves the row reopen without stopping the step', async () => {
    const zd = fakeZendesk();
    await reopenFailsAfterConcurrentDelivery(zd, unprocessable());
    await unanswer();
    zd.fail('updateTicket', unprocessable());

    const summary = await reconcileTick(zd);

    expect(summary.stoppedEarly).toBe(false);
    expect(await row1()).toMatchObject({ state: 'reopen' });
  });

  it('ignores the 30-day window: an old typed message answered long after is solved', async () => {
    const zd = fakeZendesk();
    await reconcileTick(zd);
    await insertDm(PERSON_3, { createdAt: '2026-10-21 10:00:00' });
    await insertDm(PERSON_3, { direction: 'outgoing', messageType: 'moderator_reply', createdAt: '2026-11-30 10:00:00' });
    const { id: ticketId } = await zd.client.createTicket({ comment: { body: 'x' }, tags: [] });
    await upsertTicketRow(env.BLOSSOM_DB, {
      conversation_id: conversationOf(PERSON_3), ticket_id: ticketId, requester_id: 5, last_dm_log_id: 1, state: 'open',
    });

    expect((await reconcileTick(zd)).solved).toBe(1);
    expect(zd.tickets.get(ticketId).status).toBe('solved');
  });

  it('leaves a conversation with no typed message alone', async () => {
    const zd = fakeZendesk();
    await reconcileTick(zd);
    await insertDm(PERSON_3, { direction: 'outgoing', messageType: 'moderator_reply', createdAt: '2026-11-30 10:00:00' });
    await upsertTicketRow(env.BLOSSOM_DB, {
      conversation_id: conversationOf(PERSON_3), ticket_id: 1, requester_id: 5, last_dm_log_id: 1, state: 'open',
    });

    expect((await reconcileTick(zd)).solved).toBe(0);
    expect(zd.callsOf('updateTicket')).toEqual([]);
    // Unanswered rows are skipped before any Zendesk read, and the row stays
    // open (a row wrongly treated as answered would read the ticket, find it
    // missing and be marked solved).
    expect(zd.callsOf('getTicket')).toEqual([]);
    expect(await getTicketRow(env.BLOSSOM_DB, conversationOf(PERSON_3))).toMatchObject({ state: 'open' });
  });

  it('skips reconcile and names the variable when a field id is missing', async () => {
    const zd = fakeZendesk();
    await waitingTicket(zd);
    await reply();
    const updates = zd.callsOf('updateTicket').length;

    const summary = await reconcileTick(zd, { extra: { ZENDESK_DM_FIELD_ISSUE: 'abc' } });

    expect(summary.solved).toBe(0);
    expect(zd.callsOf('updateTicket')).toHaveLength(updates);
    expect(loggedText()).toContain('ZENDESK_DM_FIELD_ISSUE');
  });

  it('stops when the time budget is used', async () => {
    const zd = fakeZendesk();
    await waitingTicket(zd);
    await reply();
    let t = 0;

    const summary = await reconcileTick(zd, { clock: () => { t += 1000; return t; }, budgetMs: 500 });

    expect(summary.solved).toBe(0);
    expect(summary.stoppedEarly).toBe(true);
  });

  const DAY_MS = 24 * 60 * 60 * 1000;
  const T0 = Date.parse('2027-01-01T00:00:00.000Z');

  async function oldDoneRow(dmLogId) {
    const db = env.BLOSSOM_DB;
    await enqueueRows(db, [{ id: dmLogId, conversation_id: `conv-old-${dmLogId}` }]);
    // done_at as markDone writes it: ISO, 31 days before the ticks below.
    const row = await db.prepare('SELECT id FROM zendesk_dm_outbox WHERE dm_log_id = ?').bind(dmLogId).first();
    await markDone(db, row.id, new Date(T0 - 31 * DAY_MS).toISOString());
  }

  it('prunes old done outbox rows at the end of an enabled tick, and not when off', async () => {
    const zd = fakeZendesk();
    await reconcileTick(zd, { nowMs: T0 });
    await oldDoneRow(777);

    await tick(zd, { extra: { ZENDESK_DM_ALERTS: 'off' }, nowMs: T0 + DAY_MS });
    expect(await outboxRow(777)).not.toBeNull();

    await reconcileTick(zd, { nowMs: T0 + DAY_MS });
    expect(await outboxRow(777)).toBeNull();
  });

  it('prunes at most once a day', async () => {
    const zd = fakeZendesk();
    await reconcileTick(zd, { nowMs: T0 - DAY_MS });
    const counter = countingDb(env.BLOSSOM_DB, /DELETE FROM zendesk_dm_outbox/);

    await oldDoneRow(701);
    await reconcileTick(zd, { nowMs: T0, db: counter.db });
    expect(counter.count).toBe(1);
    expect(await outboxRow(701)).toBeNull();

    await oldDoneRow(702);
    await reconcileTick(zd, { nowMs: T0 + DAY_MS - 1, db: counter.db });
    expect(counter.count).toBe(1);
    expect(await outboxRow(702)).not.toBeNull();

    await reconcileTick(zd, { nowMs: T0 + DAY_MS, db: counter.db });
    expect(counter.count).toBe(2);
    expect(await outboxRow(702)).toBeNull();
    expect(await getState(env.BLOSSOM_DB, 'last_prune_at')).toBe(new Date(T0 + DAY_MS).toISOString());
  });

  it('prunes again when last_prune_at is in the future (a clock that moved back)', async () => {
    const zd = fakeZendesk();
    await reconcileTick(zd, { nowMs: T0 });
    await setState(env.BLOSSOM_DB, 'last_prune_at', new Date(T0 + 10 * DAY_MS).toISOString());
    await oldDoneRow(703);

    await reconcileTick(zd, { nowMs: T0 });

    expect(await outboxRow(703)).toBeNull();
    expect(await getState(env.BLOSSOM_DB, 'last_prune_at')).toBe(new Date(T0).toISOString());
  });

  it('creates the dm_log tables once per enabled tick', async () => {
    const zd = fakeZendesk();
    await waitingTicket(zd);
    await reply();
    const counter = countingDb(env.BLOSSOM_DB, /CREATE TABLE IF NOT EXISTS dm_log\b/);

    const summary = await reconcileTick(zd, { nowMs: Date.now() + 2 * DAY_MS, db: counter.db });

    expect(summary.solved).toBe(1);
    expect(counter.count).toBe(1);
  });
});

describe('getZendeskDmStatus', () => {
  let logSpies;

  beforeEach(async () => {
    await resetTables();
    logSpies = quietConsole();
  });

  afterEach(() => {
    for (const spy of logSpies) spy.mockRestore();
  });

  it('works on a fresh database', async () => {
    const db = env.BLOSSOM_DB;
    await db.prepare('DROP TABLE zendesk_dm_outbox').run();
    await db.prepare('DROP TABLE zendesk_dm_tickets').run();
    await db.prepare('DROP TABLE zendesk_dm_state').run();

    expect(await getZendeskDmStatus({ BLOSSOM_DB: db })).toEqual({
      mode: 'off',
      pending: 0,
      failed: 0,
      oldestPendingAt: null,
      cursor: null,
      lastResetAt: null,
      lastResetSkipped: null,
      openTickets: 0,
    });
  });

  it('reports pending, failed and oldest pending', async () => {
    const db = env.BLOSSOM_DB;
    await enqueueRows(db, [
      { id: 1, conversation_id: 'c1' },
      { id: 2, conversation_id: 'c2' },
      { id: 3, conversation_id: 'c3' },
    ]);
    await db.prepare("UPDATE zendesk_dm_outbox SET created_at = '2026-11-01 08:00:00' WHERE dm_log_id = 1").run();
    await db.prepare("UPDATE zendesk_dm_outbox SET created_at = '2026-11-02 08:00:00' WHERE dm_log_id = 2").run();
    await markFailed(db, (await outboxRow(3)).id, 'boom');
    await setState(db, 'cursor', '42');
    await setState(db, 'last_reset_at', '2026-11-30T12:00:00.000Z');
    await setState(db, 'last_reset_skipped', '3');
    await upsertTicketRow(db, { conversation_id: 'c1', ticket_id: 1, requester_id: 1, last_dm_log_id: 1, state: 'open' });
    await upsertTicketRow(db, { conversation_id: 'c2', ticket_id: 2, requester_id: 1, last_dm_log_id: 2, state: 'solved' });
    // A row waiting on its corrective reopen is still an open ticket.
    await upsertTicketRow(db, { conversation_id: 'c3', ticket_id: 3, requester_id: 1, last_dm_log_id: 3, state: 'reopen' });

    const status = await getZendeskDmStatus({ BLOSSOM_DB: db, ZENDESK_DM_ALERTS: 'test' });

    expect(status).toEqual({
      mode: 'test',
      pending: 2,
      failed: 1,
      oldestPendingAt: '2026-11-01 08:00:00',
      cursor: 42,
      lastResetAt: '2026-11-30T12:00:00.000Z',
      lastResetSkipped: 3,
      openTickets: 2,
    });
  });
});
