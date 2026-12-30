// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Tests the Zendesk DM alerts wiring: the admin status route and the
// ABOUTME: shipped wrangler.toml defaults (switch off, text off, no secrets).

import { env as workerEnv } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../admin/zerotrust.mjs', () => ({
  getZeroTrustVerifier: () => ({
    verify: async (token) => token === 'test-access-token'
      ? {
          valid: true,
          email: 'verified-mod@divine.video',
          payload: { email: 'verified-mod@divine.video' }
        }
      : { valid: false, error: 'Missing JWT token' }
  })
}));
import worker from '../index.mjs';

// Call order of the two cron steps this file cares about. Both modules run for
// real except that the inbox sync is stubbed, because the real one opens a
// relay socket.
const order = vi.hoisted(() => []);
vi.mock('../nostr/dm-reader.mjs', async (importOriginal) => ({
  ...(await importOriginal()),
  syncInbox: async () => {
    order.push('inbox');
    return { synced: 0, skipped: 0, errors: 0 };
  },
}));
vi.mock('./sync.mjs', async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    runZendeskDmSync: async (...args) => {
      order.push('zendesk');
      return original.runZendeskDmSync(...args);
    },
  };
});

const STATUS_URL = 'https://moderation.admin.divine.video/admin/api/zendesk-dm/status';

const AUTH_HEADER = {
  'Cf-Access-Authenticated-User-Email': 'mod@divine.video',
  'cf-access-jwt-assertion': 'test-access-token'
};

function createEnv(overrides = {}) {
  return {
    ALLOW_DEV_ACCESS: 'false',
    SERVICE_API_TOKEN: 'test-service-token',
    CDN_DOMAIN: 'media.divine.video',
    SKIP_PROFILE_RESOLUTION: 'true',
    BLOSSOM_DB: workerEnv.BLOSSOM_DB,
    MODERATION_KV: {
      async get() { return null; },
      async put() {},
      async delete() {}
    },
    ...overrides
  };
}

describe('GET /admin/api/zendesk-dm/status', () => {
  it('status route requires auth', async () => {
    const response = await worker.fetch(new Request(STATUS_URL), createEnv());
    expect(response.status).toBe(401);
  });

  it('status route returns the summary', async () => {
    const response = await worker.fetch(
      new Request(STATUS_URL, { headers: AUTH_HEADER }),
      createEnv({ ZENDESK_DM_ALERTS: 'off' })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.mode).toBe('off');
    expect(body.pending).toBe(0);
    expect(body.failed).toBe(0);
    expect(body.openTickets).toBe(0);
  });

  it('status route returns a bare 500 when the lookup fails', async () => {
    // Real D1 for everything the request does before the route; fail only
    // the Zendesk module's own tables.
    const broken = {
      prepare(sql) {
        if (/zendesk_dm/i.test(sql)) throw new Error('db down');
        return workerEnv.BLOSSOM_DB.prepare(sql);
      }
    };
    const response = await worker.fetch(
      new Request(STATUS_URL, { headers: AUTH_HEADER }),
      createEnv({ BLOSSOM_DB: broken })
    );
    expect(response.status).toBe(500);
    // Exactly this body: the thrown message ('db down') and any stack stay out of it.
    expect(await response.json()).toEqual({ error: 'Failed to get Zendesk DM status' });
  });
});

describe('scheduled cron', () => {
  const RealWebSocket = globalThis.WebSocket;
  afterEach(() => {
    globalThis.WebSocket = RealWebSocket;
  });

  it('runs the Zendesk DM sync on the 5-minute cron without NOSTR_PRIVATE_KEY, opening no socket', async () => {
    await workerEnv.BLOSSOM_DB.prepare('DROP TABLE IF EXISTS zendesk_dm_state').run();

    // Any WebSocket opened during the tick means a step of the cron reached
    // for a relay: record it and refuse, so the test fails instead of
    // depending on the network.
    const opened = [];
    globalThis.WebSocket = function RecordingWebSocket(url) {
      opened.push(String(url));
      throw new Error('this test must not open a WebSocket');
    };

    // The shipped switch value is "off", whose only effect is the disabled
    // marker, which proves the sync was called. Both pollers are switched off
    // because they are the steps of this cron that open relay sockets.
    await worker.scheduled(
      { cron: '*/5 * * * *', scheduledTime: Date.now() },
      createEnv({
        RELAY_POLLING_ENABLED: 'false',
        REPORT_POLLING_ENABLED: 'false',
        ZENDESK_DM_ALERTS: workerEnv.ZENDESK_DM_ALERTS
      }),
      { waitUntil: () => {} }
    );

    expect(opened).toEqual([]);
    const marker = await workerEnv.BLOSSOM_DB
      .prepare("SELECT value FROM zendesk_dm_state WHERE key = 'disabled'").first();
    expect(marker?.value).toBe('1');
  });
});

describe('scheduled cron ordering and logging', () => {
  beforeEach(() => {
    order.length = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('runs the Zendesk sync after the inbox sync, and an off run logs no [ZENDESK-DM] line', async () => {
    const logs = ['log', 'warn', 'error'].map((level) => vi.spyOn(console, level).mockImplementation(() => {}));

    await worker.scheduled(
      { cron: '*/5 * * * *', scheduledTime: Date.now() },
      createEnv({
        RELAY_POLLING_ENABLED: 'false',
        REPORT_POLLING_ENABLED: 'false',
        NOSTR_PRIVATE_KEY: 'a'.repeat(64),
        ZENDESK_DM_ALERTS: 'off',
      }),
      { waitUntil: () => {} }
    );

    expect(order).toEqual(['inbox', 'zendesk']);
    const lines = logs.flatMap((spy) => spy.mock.calls.map((call) => call.join(' ')));
    expect(lines.filter((line) => line.includes('[ZENDESK-DM]'))).toEqual([]);
  });
});

describe('shipped configuration', () => {
  it('ships with the switch off, text off, and no Zendesk secret or id bound', () => {
    expect(workerEnv.ZENDESK_DM_ALERTS).toBe('off');
    expect(workerEnv.ZENDESK_DM_COPY_TEXT).toBe('false');
    expect(workerEnv.ZENDESK_DM_TEST_PUBKEYS).toBe('');
    expect(workerEnv.ZENDESK_DM_API_TOKEN).toBeUndefined();
    expect(workerEnv.ZENDESK_DM_SUBDOMAIN).toBeUndefined();
    expect(workerEnv.ZENDESK_DM_EMAIL).toBeUndefined();
    // The Zendesk ids are worker secrets set at go-live, never [vars]: a
    // secret cannot share a name with a [vars] entry, and the ids stay out of
    // this public repository. Until they are set, delivery and solving refuse
    // to run for want of config, a third lock beside the switch and the
    // secrets.
    for (const name of [
      'ZENDESK_DM_GROUP_ID',
      'ZENDESK_DM_FORM_ID',
      'ZENDESK_DM_FIELD_PUBKEY',
      'ZENDESK_DM_FIELD_NPUB',
      'ZENDESK_DM_FIELD_CATEGORY',
      'ZENDESK_DM_FIELD_ISSUE',
    ]) {
      expect(workerEnv[name], name).toBeUndefined();
    }
  });

  it('carries the Messages link base', () => {
    expect(workerEnv.MESSAGES_ADMIN_URL).toBe('https://moderation.admin.divine.video');
  });
});
