// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Tests for the minimal Zendesk REST client: auth, request shapes, error mapping and the body-read deadline
// ABOUTME: Uses a stub fetchImpl that records calls, so nothing touches the network

import { describe, it, expect } from 'vitest';
import { createZendeskClient, isFinished, stopsTick, ZendeskError } from './client.mjs';

const json = (body, init = {}) => new Response(JSON.stringify(body), {
  status: 200,
  headers: { 'Content-Type': 'application/json' },
  ...init
});

function stub(...responses) {
  const calls = [];
  const queue = [...responses];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const next = queue.length > 1 ? queue.shift() : queue[0];
    return typeof next === 'function' ? next(url, init) : next;
  };
  return { calls, fetchImpl };
}

const make = (fetchImpl, extra = {}) =>
  createZendeskClient({ subdomain: 'acme', email: 'bot@example.com', token: 'tok123', fetchImpl, ...extra });

describe('zendesk client', () => {
  it('sends basic auth as email/token', async () => {
    const { calls, fetchImpl } = stub(json({ users: [] }));
    await make(fetchImpl).findUserByExternalId('nostr:abc');
    const auth = calls[0].init.headers.Authorization;
    expect(auth.startsWith('Basic ')).toBe(true);
    expect(atob(auth.slice(6))).toBe('bot@example.com/token:tok123');
    expect(calls[0].init.headers.Accept).toBe('application/json');
    expect(calls[0].url).toBe('https://acme.zendesk.com/api/v2/users/search.json?external_id=nostr%3Aabc');
  });

  it('findUserByExternalId returns the first match or null', async () => {
    const found = stub(json({ users: [{ id: 7, name: 'x' }, { id: 8 }] }));
    expect(await make(found.fetchImpl).findUserByExternalId('a')).toEqual({ id: 7 });
    const none = stub(json({ users: [] }));
    expect(await make(none.fetchImpl).findUserByExternalId('a')).toBeNull();
  });

  it('createEndUser sends no email and role end-user', async () => {
    const { calls, fetchImpl } = stub(json({ user: { id: 42, email: null } }, { status: 201 }));
    const result = await make(fetchImpl).createEndUser({ name: 'npub1x', externalId: 'ext1' });
    expect(result).toEqual({ id: 42 });
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].url).toBe('https://acme.zendesk.com/api/v2/users.json');
    expect(calls[0].init.headers['Content-Type']).toBe('application/json');
    const body = JSON.parse(calls[0].init.body);
    expect(body).toEqual({ user: { name: 'npub1x', external_id: 'ext1', role: 'end-user' } });
    expect('email' in body.user).toBe(false);
  });

  it('findTicketByExternalId returns id and status, or null', async () => {
    const found = stub(json({ tickets: [{ id: 5, status: 'open', subject: 's' }] }));
    expect(await make(found.fetchImpl).findTicketByExternalId('t:1')).toEqual({ id: 5, status: 'open' });
    expect(found.calls[0].url).toBe('https://acme.zendesk.com/api/v2/tickets.json?external_id=t%3A1');
    const none = stub(json({ tickets: [] }));
    expect(await make(none.fetchImpl).findTicketByExternalId('t:1')).toBeNull();
  });

  it('getTicket returns id, status, tags, updatedAt and requesterId', async () => {
    const { calls, fetchImpl } = stub(json({ ticket: {
      id: 9, status: 'solved', subject: 's', tags: ['dm_inbound', 'vip'], updated_at: '2027-01-01T00:00:05Z', requester_id: 77
    } }));
    expect(await make(fetchImpl).getTicket(9)).toEqual({
      id: 9, status: 'solved', tags: ['dm_inbound', 'vip'], updatedAt: '2027-01-01T00:00:05Z', requesterId: 77
    });
    expect(calls[0].url).toBe('https://acme.zendesk.com/api/v2/tickets/9.json');
  });

  it('getTicket reads missing tags as [] and a missing requester as null', async () => {
    const { fetchImpl } = stub(json({ ticket: { id: 9, status: 'open', updated_at: '2027-01-01T00:00:05Z' } }));
    expect(await make(fetchImpl).getTicket(9)).toEqual({
      id: 9, status: 'open', tags: [], updatedAt: '2027-01-01T00:00:05Z', requesterId: null
    });
  });

  it('a safe-update conflict on updateTicket throws a ZendeskError with status 409', async () => {
    const { fetchImpl } = stub(json({ error: 'UpdateConflict', description: 'changed' }, { status: 409 }));
    const err = await make(fetchImpl).updateTicket(11, { status: 'open', safe_update: true, updated_stamp: 'x' }).catch((e) => e);
    expect(err).toBeInstanceOf(ZendeskError);
    expect(err.status).toBe(409);
    expect(err.code).toBe('UpdateConflict');
  });

  it('getTicket returns null on a RecordNotFound 404', async () => {
    const { fetchImpl } = stub(json({ error: 'RecordNotFound' }, { status: 404 }));
    expect(await make(fetchImpl).getTicket(9)).toBeNull();
  });

  it('getTicket throws on any other 404, so a wrong host never reads as a deleted ticket', async () => {
    for (const response of [
      () => new Response('<html>Not Found</html>', { status: 404 }),
      () => new Response('', { status: 404 }),
      () => json({ error: 'InvalidEndpoint' }, { status: 404 })
    ]) {
      const err = await make(stub(response).fetchImpl).getTicket(9).catch((e) => e);
      expect(err).toBeInstanceOf(ZendeskError);
      expect(err.status).toBe(404);
    }
  });

  it('createTicket posts {ticket} and returns the id', async () => {
    const { calls, fetchImpl } = stub(json({ ticket: { id: 11 } }, { status: 201 }));
    const ticket = { subject: 'Moderation DM: npub1x', tags: ['dm_inbound'] };
    expect(await make(fetchImpl).createTicket(ticket)).toEqual({ id: 11 });
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].url).toBe('https://acme.zendesk.com/api/v2/tickets.json');
    expect(JSON.parse(calls[0].init.body)).toEqual({ ticket });
  });

  it('updateTicket puts {ticket} and resolves void', async () => {
    const { calls, fetchImpl } = stub(json({ ticket: { id: 11 } }));
    expect(await make(fetchImpl).updateTicket(11, { status: 'solved' })).toBeUndefined();
    expect(calls[0].init.method).toBe('PUT');
    expect(calls[0].init.headers['Content-Type']).toBe('application/json');
    expect(calls[0].url).toBe('https://acme.zendesk.com/api/v2/tickets/11.json');
    expect(JSON.parse(calls[0].init.body)).toEqual({ ticket: { status: 'solved' } });
  });

  it('429 throws with retryAfterSec from Retry-After', async () => {
    const { fetchImpl } = stub(new Response('{}', { status: 429, headers: { 'Retry-After': '30' } }));
    const err = await make(fetchImpl).createTicket({}).catch((e) => e);
    expect(err).toBeInstanceOf(ZendeskError);
    expect(err.status).toBe(429);
    expect(err.retryAfterSec).toBe(30);
  });

  it('non-2xx without Retry-After has null retryAfterSec and takes code from error', async () => {
    const { fetchImpl } = stub(json({ error: 'RecordInvalid', description: 'bad' }, { status: 422 }));
    const err = await make(fetchImpl).createTicket({}).catch((e) => e);
    expect(err).toBeInstanceOf(ZendeskError);
    expect(err.status).toBe(422);
    expect(err.retryAfterSec).toBeNull();
    expect(err.code).toBe('RecordInvalid');
  });

  it('code is null when error is not a string', async () => {
    const { fetchImpl } = stub(json({ error: { title: 'x' } }, { status: 500 }));
    const err = await make(fetchImpl).updateTicket(1, {}).catch((e) => e);
    expect(err.code).toBeNull();
  });

  it('times out a body that never finishes', async () => {
    const stalled = new ReadableStream({ start() {} });
    const { fetchImpl } = stub(new Response(stalled, { status: 200 }));
    const err = await make(fetchImpl, { timeoutMs: 50 }).findUserByExternalId('a').catch((e) => e);
    expect(err).toBeInstanceOf(ZendeskError);
    expect(err.status).toBeNull();
  });

  it('a 200 HTML body on a lookup throws instead of reading as not found', async () => {
    const html = () => new Response('<html>gateway</html>', { status: 200 });
    for (const call of [
      (c) => c.findUserByExternalId('nostr:abc'),
      (c) => c.findTicketByExternalId('nostr:abc')
    ]) {
      const err = await call(make(stub(html).fetchImpl)).catch((e) => e);
      expect(err).toBeInstanceOf(ZendeskError);
      expect(err.status).toBe(200);
      expect(err.message).toContain('unexpected response body');
      expect(err.message).not.toContain('nostr');
    }
  });

  it('an empty 200 body on a lookup throws', async () => {
    const { fetchImpl } = stub(() => new Response('', { status: 200 }));
    await expect(make(fetchImpl).findUserByExternalId('a')).rejects.toBeInstanceOf(ZendeskError);
  });

  it('a malformed 2xx on create and show throws ZendeskError, not TypeError', async () => {
    const empty = () => json({});
    const c = make(stub(empty).fetchImpl);
    for (const call of [
      () => c.createTicket({}),
      () => c.createEndUser({ name: 'n', externalId: 'e' }),
      () => c.getTicket(1)
    ]) {
      const err = await call().catch((e) => e);
      expect(err).toBeInstanceOf(ZendeskError);
      expect(err.status).toBe(200);
    }
  });

  it('a 204 or an empty 200 on updateTicket resolves', async () => {
    const noContent = stub(() => new Response(null, { status: 204 }));
    expect(await make(noContent.fetchImpl).updateTicket(1, { status: 'solved' })).toBeUndefined();
    const empty = stub(() => new Response('', { status: 200 }));
    expect(await make(empty.fetchImpl).updateTicket(1, { status: 'solved' })).toBeUndefined();
  });

  it('a 200 HTML body on updateTicket throws instead of counting as delivered', async () => {
    const { fetchImpl } = stub(() => new Response('<html>gateway</html>', { status: 200 }));
    const err = await make(fetchImpl).updateTicket(1, { comment: { body: 'SECRET-MARKER-TEXT' } }).catch((e) => e);
    expect(err).toBeInstanceOf(ZendeskError);
    expect(err.status).toBe(200);
    expect(err.message).toContain('unexpected response body');
    expect(err.message).not.toContain('SECRET-MARKER-TEXT');
  });

  it('a JSON 200 without ticket.id on updateTicket throws', async () => {
    const { fetchImpl } = stub(() => json({ ok: true }));
    await expect(make(fetchImpl).updateTicket(1, {})).rejects.toBeInstanceOf(ZendeskError);
  });

  it('maps a network failure to a ZendeskError with null status', async () => {
    const fetchImpl = async () => { throw new TypeError('boom'); };
    const err = await make(fetchImpl).getTicket(1).catch((e) => e);
    expect(err).toBeInstanceOf(ZendeskError);
    expect(err.status).toBeNull();
  });

  it('error message never contains the request body, auth or query string', async () => {
    // A 422 body can echo submitted values and account data, such as an
    // email address, in `description` and `details`.
    const echo = 'person@example.com SECRET-MARKER-TEXT';
    const { fetchImpl } = stub(json({
      error: 'RecordInvalid',
      description: `Record validation errors: ${echo}`,
      details: { base: [{ description: `Invalid value ${echo}`, error: 'InvalidValue' }] },
    }, { status: 422 }));
    const err = await make(fetchImpl)
      .createTicket({ comment: { body: 'SECRET-MARKER-TEXT' } })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ZendeskError);
    expect(err.code).toBe('RecordInvalid');
    expect(err.message).not.toContain('SECRET-MARKER-TEXT');
    expect(err.message).not.toContain('person@example.com');
    expect(err.message).not.toContain('tok123');
    const q = stub(json({}, { status: 500 }));
    const err2 = await make(q.fetchImpl).findUserByExternalId('nostr:leak').catch((e) => e);
    expect(err2.message).not.toContain('nostr');
    expect(err2.message).toContain('/api/v2/users/search.json');
  });

  it('never follows a redirect: a 3xx is a failure and the credentials go nowhere else', async () => {
    const redirect = () => new Response(null, {
      status: 302,
      headers: { Location: 'https://elsewhere.example.test/login?token=SECRET-IN-QUERY' }
    });
    const { calls, fetchImpl } = stub(redirect);

    const err = await make(fetchImpl).findUserByExternalId('nostr:abc').catch((e) => e);

    expect(err).toBeInstanceOf(ZendeskError);
    expect(err.status).toBe(302);
    // Manual mode hands the 3xx back instead of following it with the Authorization header.
    expect(calls).toHaveLength(1);
    expect(calls[0].init.redirect).toBe('manual');
    expect(err.message).toBe('Zendesk GET /api/v2/users/search.json failed: HTTP 302');
    expect(err.message).not.toMatch(/SECRET|tok123|bot@example|elsewhere|nostr/);
    // Not a request-specific refusal, so it ends the tick like a 5xx.
    expect(stopsTick(err)).toBe(true);
  });

  it('isFinished: gone, closed and soft-deleted tickets take no more updates; solved still does', () => {
    expect(isFinished(null)).toBe(true);
    expect(isFinished({ id: 1, status: 'closed' })).toBe(true);
    // A soft-deleted ticket must get a new ticket, not an update Zendesk refuses.
    expect(isFinished({ id: 1, status: 'deleted' })).toBe(true);
    expect(isFinished({ id: 1, status: 'solved' })).toBe(false);
    expect(isFinished({ id: 1, status: 'open' })).toBe(false);
  });

  it('refuses a subdomain that is not one DNS label, before any request', () => {
    const { calls, fetchImpl } = stub(json({ users: [] }));
    for (const subdomain of ['evil.example/', 'acme.zendesk.com', 'acme#', '', 'Acme-']) {
      expect(() => make(fetchImpl, { subdomain })).toThrow(/subdomain/);
    }
    expect(calls).toHaveLength(0);
    expect(() => make(fetchImpl, { subdomain: 'acme-support2' })).not.toThrow();
  });
});
