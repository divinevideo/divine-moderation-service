// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Tests for the banned and suspended account lookup used to tag Zendesk DM tickets
// ABOUTME: Uses a fake RELAY_ADMIN service binding that routes on the NIP-86 method in the request body

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { loadAccountStatus } from './account-status.mjs';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const D = 'd'.repeat(64);
const ADMIN_KEY = 'test-admin-key';

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function makeEnv(lists) {
  const relayAdmin = {
    fetch: vi.fn(async (url, init) => {
      const { method } = JSON.parse(init.body);
      const entry = lists[method];
      if (entry instanceof Response) return entry;
      return json(200, { success: true, result: entry ?? [] });
    }),
  };
  return { relayAdmin, env: { RELAY_ADMIN: relayAdmin, RELAY_ADMIN_API_KEY: ADMIN_KEY } };
}

describe('loadAccountStatus', () => {
  let warn;
  beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { warn.mockRestore(); });

  it('banned wins over suspended', async () => {
    const { env } = makeEnv({ listbannedpubkeys: [A], listsuspendedpubkeys: [A, B] });
    const status = await loadAccountStatus(env);
    expect(status(A)).toBe('banned');
    expect(status(B)).toBe('suspended');
    expect(status(C)).toBe('active');
  });

  it('accepts strings or {pubkey} items, any case', async () => {
    const { env } = makeEnv({
      listbannedpubkeys: [A.toUpperCase(), { pubkey: B.toUpperCase(), reason: 'x' }, 42, { nope: 1 }],
      listsuspendedpubkeys: [{ pubkey: C }],
    });
    const status = await loadAccountStatus(env);
    expect(status(A)).toBe('banned');
    expect(status(B)).toBe('banned');
    expect(status(C.toUpperCase())).toBe('suspended');
    expect(status(D)).toBe('active');
  });

  it('unknown for everyone when a list call fails', async () => {
    const { env } = makeEnv({
      listbannedpubkeys: [A],
      // The failing response carries a pubkey, so the warning check below can fail.
      listsuspendedpubkeys: json(500, { success: false, error: 'boom', result: [A] }),
    });
    const status = await loadAccountStatus(env);
    expect(status(A)).toBe('unknown');
    expect(status(B)).toBe('unknown');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('[ZENDESK-DM]');
    expect(warn.mock.calls[0].join(' ')).not.toContain(A);
  });

  it('treats a 200 without success true as a failure', async () => {
    const { env } = makeEnv({
      listbannedpubkeys: json(200, { success: false, error: 'nope' }),
    });
    const status = await loadAccountStatus(env);
    expect(status(A)).toBe('unknown');
  });

  it('sends the admin key over the binding', async () => {
    const { relayAdmin, env } = makeEnv({});
    await loadAccountStatus(env);
    expect(relayAdmin.fetch).toHaveBeenCalledTimes(2);
    const methods = [];
    for (const [url, init] of relayAdmin.fetch.mock.calls) {
      expect(url).toBe('https://api-relay-prod.divine.video/api/relay-rpc');
      expect(init.method).toBe('POST');
      expect(init.headers['X-Admin-Key']).toBe(ADMIN_KEY);
      expect(init.redirect).toBe('manual');
      const body = JSON.parse(init.body);
      expect(body.params).toEqual([]);
      methods.push(body.method);
    }
    expect(methods.sort()).toEqual(['listbannedpubkeys', 'listsuspendedpubkeys']);
  });

  it('falls back to the public edge with Access headers when unbound', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json(200, { success: true, result: [] }));
    try {
      const status = await loadAccountStatus({
        CF_ACCESS_CLIENT_ID: 'id',
        CF_ACCESS_CLIENT_SECRET: 'secret',
        // Set, so the check below can fail: the key must never go to the public edge.
        RELAY_ADMIN_API_KEY: ADMIN_KEY,
      });
      expect(status(A)).toBe('active');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe('https://api-relay-prod.divine.video/api/relay-rpc');
      expect(init.headers['CF-Access-Client-Id']).toBe('id');
      expect(init.headers['X-Admin-Key']).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('answers unknown instead of hanging when the relay does not respond in time', async () => {
    const env = { RELAY_ADMIN: { fetch: vi.fn(() => new Promise(() => {})) }, RELAY_ADMIN_API_KEY: ADMIN_KEY };
    const status = await loadAccountStatus(env, { timeoutMs: 20 });
    expect(status(A)).toBe('unknown');
  });

  it('answers unknown when the response arrives but its body never ends', async () => {
    // fetch() resolves at once; only the body read can hang, so this is the
    // test that the deadline covers response.text() and not just the fetch.
    const env = {
      RELAY_ADMIN: {
        fetch: vi.fn(async () => new Response(new ReadableStream({ start() {} }), { status: 200 })),
      },
      RELAY_ADMIN_API_KEY: ADMIN_KEY,
    };
    const status = await loadAccountStatus(env, { timeoutMs: 20 });
    expect(status(A)).toBe('unknown');
    expect(env.RELAY_ADMIN.fetch).toHaveBeenCalled();
  });

  it('never throws, even when the transport throws synchronously', async () => {
    const env = { RELAY_ADMIN: { fetch: () => { throw new Error('binding gone'); } }, RELAY_ADMIN_API_KEY: ADMIN_KEY };
    const status = await loadAccountStatus(env);
    expect(status(A)).toBe('unknown');
  });
});
