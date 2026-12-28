// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Request routing tests for API/admin hostname separation
// ABOUTME: Verifies public API exposure, admin isolation, and workers.dev disablement

import { describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { Relay } from 'nostr-tools/relay';

vi.mock('./admin/zerotrust.mjs', () => ({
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

const publisherMocks = vi.hoisted(() => ({
  publishDmInboxRelayList: vi.fn()
}));

const communitySweepMocks = vi.hoisted(() => ({
  runCommunityLabelSweep: vi.fn().mockResolvedValue({
    swept: 0, published: 0, strikes: 0, warned: 0, cursorAdvanced: true
  }),
  listStrikeSummary: vi.fn().mockResolvedValue([]),
  listStrikesForCreator: vi.fn().mockResolvedValue([]),
  strikeCount: vi.fn().mockResolvedValue(0)
}));

vi.mock('./community-labels/sweep.mjs', () => ({
  runCommunityLabelSweep: communitySweepMocks.runCommunityLabelSweep
}));

vi.mock('./community-labels/d1.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    listStrikeSummary: communitySweepMocks.listStrikeSummary,
    listStrikesForCreator: communitySweepMocks.listStrikesForCreator,
    strikeCount: communitySweepMocks.strikeCount
  };
});

vi.mock('./nostr/publisher.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    publishDmInboxRelayList: publisherMocks.publishDmInboxRelayList
  };
});

const privateReportMocks = vi.hoisted(() => ({
  deliverPendingPrivateReports: vi.fn().mockResolvedValue({
    attempted: 0, delivered: 0, rejected: 0, retrying: 0, stoppedEarly: false
  }),
  prunePrivateReportIntake: vi.fn().mockResolvedValue({ deleted: 0 })
}));

vi.mock('./moderation/private-report-intake.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    deliverPendingPrivateReports: privateReportMocks.deliverPendingPrivateReports,
    prunePrivateReportIntake: privateReportMocks.prunePrivateReportIntake
  };
});

import worker from './index.mjs';
import { guardRelayPublishes } from './test/helpers.mjs';

// No test in this file may publish to a real relay (see guardRelayPublishes).
const relayGuard = guardRelayPublishes();

// A fake relay for tests that publish. It acks every EVENT and ends every REQ
// at once (both synchronously inside send; under the old single-worker pool a
// queued reply wedged this path), and records each published event with its
// relay URL. The READY_STATE_* statics are copied so the fake matches the real
// class.
function installFakeRelay() {
  const published = [];
  const previous = globalThis.WebSocket;
  class FakeRelaySocket {
    constructor(url) {
      this.url = String(url);
      this._cbs = {};
      queueMicrotask(() => this._cbs.open && this._cbs.open({}));
    }
    addEventListener(type, cb) { this._cbs[type] = cb; }
    send(data) {
      const msg = JSON.parse(data);
      let reply = null;
      if (msg[0] === 'EVENT') {
        published.push({ url: this.url, kind: msg[1].kind });
        reply = ['OK', msg[1].id, true, ''];
      } else if (msg[0] === 'REQ') {
        reply = ['EOSE', msg[1]];
      }
      if (reply && this._cbs.message) this._cbs.message({ data: JSON.stringify(reply) });
    }
    close() {}
  }
  for (const k of ['READY_STATE_CONNECTING', 'READY_STATE_OPEN', 'READY_STATE_CLOSING', 'READY_STATE_CLOSED']) {
    FakeRelaySocket[k] = previous[k];
  }
  globalThis.WebSocket = FakeRelaySocket;
  return { published, restore() { globalThis.WebSocket = previous; } };
}

// Loopback containment for the DM path: with DM_RELAY_URLS set, dm-sender skips
// relay discovery and publishes only here. Port 1 has no listener (unlike 4444,
// where a developer's local relay may be running), so a test that loses its
// fake relay fails instead of writing anywhere; the fake answers instead.
const LOCAL_DM_RELAY = 'ws://127.0.0.1:1';

describe('relay publish guard', () => {
  it('gives nostr-tools Relay the same guarded socket constructor', () => {
    // Relay stores its constructor on the instance. Check the wiring without
    // connecting; the following tests exercise the guarded constructor itself.
    expect(new Relay('wss://relay.invalid')._WebSocket).toBe(globalThis.WebSocket);
  });

  it('drops and reports an EVENT sent to a non-loopback relay', () => {
    // .invalid never resolves (RFC 2606), so nothing leaves the machine even
    // if this socket tries to connect.
    const ws = new WebSocket('wss://relay.invalid');
    try {
      ws.send(JSON.stringify(['EVENT', { id: '0'.repeat(64) }]));
      expect(relayGuard.blocked).toEqual(['wss://relay.invalid']);
    } finally {
      relayGuard.clear(); // this test's block was intended
      try { ws.close(); } catch { /* not yet open */ }
    }
  });

  it('drops every non-read frame form: binary, AUTH, BOM-prefixed, escaped', () => {
    const ws = new WebSocket('wss://relay.invalid');
    try {
      ws.send(new TextEncoder().encode(JSON.stringify(['EVENT', { id: '0'.repeat(64) }])));
      ws.send(JSON.stringify(['AUTH', { id: '0'.repeat(64) }]));
      ws.send('\uFEFF' + JSON.stringify(['EVENT', { id: '0'.repeat(64) }]));
      ws.send('["\\u0045VENT",{}]');
      expect(relayGuard.blocked).toEqual(Array(4).fill('wss://relay.invalid'));
    } finally {
      relayGuard.clear(); // this test's blocks were intended
      try { ws.close(); } catch { /* not yet open */ }
    }
  });
});

const SHA256 = 'a'.repeat(64);

// relay manager's lift check, allowing every lift: a SAFE or AGE_RESTRICTED on
// /admin/api/moderate asks it first (#231), as do the age-restricted reconcile
// and the classic vine rollback (#242). Its refusals are covered in
// admin-moderate-lift-check.test.mjs.
const ALLOW_MEDIA_LIFTS = {
  RELAY_ADMIN_API_KEY: 'test-relay-admin-key',
  RELAY_ADMIN: {
    async fetch(_url, init) {
      const { sha256 } = JSON.parse(init.body);
      return Response.json({ success: true, allowed: true, checked: true, sha256: sha256.toLowerCase() });
    }
  }
};

function createDbMock({
  moderationResults = new Map(),
  moderationListRows = [],
  webhookEvents = new Map(),
  aiDetectionEvents = [],
  aiDetectionStatsRow = null,
  aiDetectionPolicyRows = [],
  aiDetectionReviewRows = [],
  aiDetectionRecentRows = [],
  moderationWrites = [],
  reporterCount = 1,
  // Defaults to reporterCount: unless a test says otherwise, every reporter on
  // the row came from a source allowed to drive an automatic outcome.
  escalationReporterCount = reporterCount,
  onPrepare = null,
} = {}) {
  return {
    prepare(sql) {
      onPrepare?.(sql);
      let bindings = [];

      return {
        bind(...args) {
          bindings = args;
          return this;
        },
        async run() {
          if (/INSERT OR IGNORE INTO ai_detection_events/i.test(sql)) {
            aiDetectionEvents.push({
              event_key: bindings[0],
              sha256: bindings[1],
              event_type: bindings[2],
              policy_reason: bindings[3],
              c2pa_state: bindings[4],
              ai_detection_ran: bindings[5],
              ai_detection_forced: bindings[6],
              ai_score: bindings[7],
              action: bindings[8],
              report_type: bindings[9],
              metadata_json: bindings[10],
              created_at: bindings[11],
            });
          }
          if (/INSERT INTO moderation_results/i.test(sql)) {
            moderationWrites.push({ sql, bindings: [...bindings] });
          }
          return { success: true };
        },
        async first() {
          if (sql.includes('FROM moderation_results') && sql.includes('WHERE sha256 = ?')) {
            return moderationResults.get(bindings[0]) ?? null;
          }
          if (sql.includes('FROM bunny_webhook_events')) {
            return webhookEvents.get(bindings[0]) ?? null;
          }
          if (sql.includes('FROM ai_detection_events')) {
            return aiDetectionStatsRow;
          }
          if (sql.includes('FROM user_reports') && sql.includes('COUNT(DISTINCT reporter_pubkey)')) {
            return { cnt: reporterCount, escalation_cnt: escalationReporterCount };
          }
          // DM filter counts and per-conversation state: empty inbox, no mark.
          if (/AS all_count/i.test(sql)) {
            return { all_count: 0, waiting: 0, person: 0, reports: 0, notices: 0, outcomes: 0, warnings: 0 };
          }
          if (/\(SELECT waiting FROM flags\)/i.test(sql)) {
            return { waiting: null, no_reply_needed_at: null };
          }
          return null;
        },
        async all() {
          if (sql.includes('FROM moderation_results') && sql.includes('WHERE sha256 IN')) {
            return {
              results: bindings
                .map((hash) => moderationResults.get(hash))
                .filter(Boolean)
            };
          }
          if (sql.includes('FROM moderation_results') && /ORDER BY\s+(?:m\.)?moderated_at/i.test(sql)) {
            return { results: moderationListRows };
          }
          if (sql.includes('FROM ai_detection_events') && sql.includes("event_type = 'policy_decision'")) {
            return { results: aiDetectionPolicyRows };
          }
          if (sql.includes('FROM ai_detection_events') && sql.includes('GROUP BY policy_reason')) {
            return { results: aiDetectionReviewRows };
          }
          if (sql.includes('FROM ai_detection_events') && sql.includes('ORDER BY created_at DESC')) {
            return { results: aiDetectionRecentRows };
          }
          return { results: [] };
        }
      };
    },
    async batch() {
      return [];
    }
  };
}

function createEnv(overrides = {}) {
  return {
    ALLOW_DEV_ACCESS: 'false',
    SERVICE_API_TOKEN: 'test-service-token',
    BLOSSOM_DB: createDbMock(),
    MODERATION_KV: {
      async get() { return null; },
      async put() {},
      async delete() {},
      async list() { return { keys: [], list_complete: true, cursor: null }; }
    },
    MODERATION_QUEUE: {
      async send() {}
    },
    REPORT_POLLING_ENABLED: 'false',
    CDN_DOMAIN: 'media.divine.video',
    ...overrides
  };
}

describe('HTTP hostname routing', () => {
  it('returns 404 for workers.dev requests', async () => {
    const response = await worker.fetch(
      new Request(`https://divine-moderation-service.protestnet.workers.dev/check-result/${SHA256}`),
      createEnv()
    );

    expect(response.status).toBe(404);
  });

  it('serves public moderation status on moderation-api host', async () => {
    const env = createEnv({
      BLOSSOM_DB: createDbMock({
        moderationResults: new Map([[SHA256, {
          sha256: SHA256,
          action: 'SAFE',
          provider: 'hiveai',
          scores: JSON.stringify({ nudity: 0.01 }),
          categories: JSON.stringify(['safe']),
          moderated_at: '2026-03-07T00:00:00.000Z',
          reviewed_by: null,
          reviewed_at: null
        }]])
      })
    });

    const response = await worker.fetch(
      new Request(`https://moderation-api.divine.video/check-result/${SHA256}`),
      env
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    await expect(response.json()).resolves.toMatchObject({
      sha256: SHA256,
      moderated: true,
      action: 'SAFE',
      status: 'safe'
    });
  });

  it('returns current bulk moderation decisions in one D1 query per request', async () => {
    const hashA = '1'.repeat(64);
    const hashB = '2'.repeat(64);
    const hashUnknown = '3'.repeat(64);
    const preparedSql = [];
    const moderationResults = new Map([
      [hashA, {
        sha256: hashA,
        action: 'SAFE',
        provider: 'hiveai',
        scores: JSON.stringify({ nudity: 0.01 }),
        categories: JSON.stringify(['safe']),
        moderated_at: '2026-03-07T00:00:00.000Z',
        reviewed_by: null,
        reviewed_at: null
      }],
      [hashB, {
        sha256: hashB,
        action: 'AGE_RESTRICTED',
        provider: 'manual',
        scores: null,
        categories: JSON.stringify(['nsfw']),
        moderated_at: '2026-03-07T00:00:00.000Z',
        reviewed_by: 'admin',
        reviewed_at: '2026-03-08T00:00:00.000Z'
      }]
    ]);
    const env = createEnv({
      BLOSSOM_DB: createDbMock({
        moderationResults,
        onPrepare(sql) {
          preparedSql.push(sql);
        }
      })
    });

    const waitUntilPromises = [];
    const ctx = { waitUntil(promise) { waitUntilPromises.push(promise); } };

    // GET normalizes and deduplicates mixed-case hashes in one D1 query.
    const getResponse = await worker.fetch(
      new Request(`https://moderation-api.divine.video/check-results?sha256=${hashB.toUpperCase()},${hashA},${hashB}`),
      env,
      ctx
    );
    await Promise.all(waitUntilPromises.splice(0));

    expect(getResponse.status).toBe(200);
    expect(preparedSql).toHaveLength(1);
    await expect(getResponse.json()).resolves.toMatchObject({
      results: {
        [hashA]: { sha256: hashA, moderated: true, action: 'SAFE', blocked: false, age_restricted: false },
        [hashB]: { sha256: hashB, moderated: true, action: 'AGE_RESTRICTED', blocked: false, age_restricted: true }
      }
    });

    moderationResults.get(hashA).action = 'PERMANENT_BAN';
    const nextGet = await worker.fetch(
      new Request(`https://moderation-api.divine.video/check-results?sha256=${hashA},${hashB}`),
      env,
      ctx
    );
    expect(nextGet.status).toBe(200);
    await expect(nextGet.json()).resolves.toMatchObject({
      results: { [hashA]: { action: 'PERMANENT_BAN', blocked: true } }
    });
    expect(nextGet.headers.get('Cache-Control')).toBe('no-store');
    expect(preparedSql).toHaveLength(2);

    const unknownGet = await worker.fetch(
      new Request(`https://moderation-api.divine.video/check-results?sha256=${hashA},${hashUnknown}`),
      env
    );
    expect(unknownGet.status).toBe(200);
    expect(unknownGet.headers.get('Cache-Control')).toBe('no-store');
    await expect(unknownGet.json()).resolves.toMatchObject({
      results: {
        [hashA]: { moderated: true, action: 'PERMANENT_BAN', blocked: true },
        [hashUnknown]: { sha256: hashUnknown, status: 'unknown', moderated: false, blocked: false, age_restricted: false }
      }
    });

    // POST returns no-store and supports JSON body lookup.
    const postResponse = await worker.fetch(
      new Request('https://moderation-api.divine.video/check-results', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sha256s: [hashA, hashUnknown] })
      }),
      env
    );
    expect(postResponse.status).toBe(200);
    expect(postResponse.headers.get('Cache-Control')).toBe('no-store');
    await expect(postResponse.json()).resolves.toMatchObject({
      results: {
        [hashA]: { action: 'PERMANENT_BAN', blocked: true },
        [hashUnknown]: { status: 'unknown', moderated: false }
      }
    });

    // Rejects invalid, empty, >50 hashes, and wrong host without touching D1.
    const beforeErrors = preparedSql.length;
    const badHash = await worker.fetch(new Request('https://moderation-api.divine.video/check-results?sha256=not-a-hash'), env);
    const emptyList = await worker.fetch(new Request('https://moderation-api.divine.video/check-results'), env);
    const tooMany = Array.from({ length: 51 }, (_, i) => i.toString(16).padStart(64, '0'));
    const overflow = await worker.fetch(
      new Request('https://moderation-api.divine.video/check-results', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sha256s: tooMany })
      }),
      env
    );
    const adminHost = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/check-results?sha256=${hashA}`),
      env
    );
    expect(badHash.status).toBe(400);
    expect(emptyList.status).toBe(400);
    expect(overflow.status).toBe(400);
    expect(adminHost.status).toBe(404);
    expect(preparedSql).toHaveLength(beforeErrors);
  });

  it('keeps the moderator identity a Cloudflare Access quarantine records out of the public check-result endpoints', async () => {
    const hash = '5'.repeat(64);
    const moderationResults = new Map([[hash, {
      sha256: hash,
      action: 'REVIEW',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.2 }),
      categories: JSON.stringify([]),
      moderated_at: '2026-03-07T00:00:00.000Z',
      reviewed_by: null,
      reviewed_at: null
    }]]);
    // The shared mock ignores UPDATEs; apply the quarantine write to the row
    // so the public reads below see what the moderator action stored.
    const baseDb = createDbMock({ moderationResults });
    const db = {
      ...baseDb,
      prepare(sql) {
        const statement = baseDb.prepare(sql);
        if (!/UPDATE moderation_results\s+SET action = \?, review_notes = \?, reviewed_by = \?, reviewed_at = \?/.test(sql)) {
          return statement;
        }
        let bindings = [];
        return {
          ...statement,
          bind(...args) {
            bindings = args;
            return this;
          },
          async run() {
            const [action, review_notes, reviewed_by, reviewed_at, sha256] = bindings;
            Object.assign(moderationResults.get(sha256), { action, review_notes, reviewed_by, reviewed_at });
            return { success: true };
          }
        };
      }
    };
    const env = createEnv({ BLOSSOM_DB: db });
    const moderatorHeaders = { 'cf-access-jwt-assertion': 'test-access-token' };

    const quarantine = await worker.fetch(
      new Request(`https://moderation-api.divine.video/api/v1/quarantine/${hash}`, {
        method: 'POST',
        headers: { ...moderatorHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ quarantine: true, reason: 'test quarantine' })
      }),
      env
    );
    expect(quarantine.status).toBe(200);
    expect(moderationResults.get(hash).reviewed_by).toBe('user:verified-mod@divine.video');

    const single = await worker.fetch(
      new Request(`https://moderation-api.divine.video/check-result/${hash}`),
      env
    );
    expect(single.status).toBe(200);
    const singleText = await single.text();
    expect(singleText).not.toContain('verified-mod@divine.video');
    const singleBody = JSON.parse(singleText);
    expect(singleBody).not.toHaveProperty('reviewed_by');
    expect(singleBody).toMatchObject({ action: 'QUARANTINE', quarantined: true });
    expect(singleBody.reviewed_at).toBe(moderationResults.get(hash).reviewed_at);

    const bulk = await worker.fetch(
      new Request(`https://moderation-api.divine.video/check-results?sha256=${hash}`),
      env
    );
    expect(bulk.status).toBe(200);
    const bulkText = await bulk.text();
    expect(bulkText).not.toContain('verified-mod@divine.video');
    const bulkResult = JSON.parse(bulkText).results[hash];
    expect(bulkResult).not.toHaveProperty('reviewed_by');
    expect(bulkResult).toMatchObject({ action: 'QUARANTINE', quarantined: true });

    // The authenticated decision lookup keeps the reviewer for moderators.
    const decision = await worker.fetch(
      new Request(`https://moderation-api.divine.video/api/v1/decisions/${hash}`, { headers: moderatorHeaders }),
      env
    );
    expect(decision.status).toBe(200);
    await expect(decision.json()).resolves.toMatchObject({ reviewed_by: 'user:verified-mod@divine.video' });
  });

  it('reads the latest decision for a single hash after a moderation change', async () => {
    const hash = '4'.repeat(64);
    const row = { sha256: hash, action: 'SAFE' };
    const env = createEnv({
      BLOSSOM_DB: createDbMock({ moderationResults: new Map([[hash, row]]) })
    });
    const cacheWrites = [];
    const ctx = { waitUntil(promise) { cacheWrites.push(promise); } };
    const url = `https://moderation-api.divine.video/check-result/${hash}`;

    const first = await worker.fetch(new Request(url), env, ctx);
    await Promise.all(cacheWrites);
    await expect(first.json()).resolves.toMatchObject({ action: 'SAFE', blocked: false });

    row.action = 'PERMANENT_BAN';
    const second = await worker.fetch(new Request(url), env, ctx);
    await expect(second.json()).resolves.toMatchObject({ action: 'PERMANENT_BAN', blocked: true });
    expect(second.headers.get('Cache-Control')).toBe('no-store');
  });

  it('serves public moderation status without schema initialization', async () => {
    const preparedSql = [];
    const env = createEnv({
      BLOSSOM_DB: createDbMock({
        moderationResults: new Map([[SHA256, {
          sha256: SHA256,
          action: 'SAFE',
          provider: 'hiveai',
          scores: JSON.stringify({ nudity: 0.01 }),
          categories: JSON.stringify(['safe']),
          moderated_at: '2026-03-07T00:00:00.000Z',
          reviewed_by: null,
          reviewed_at: null
        }]]),
        onPrepare(sql) {
          preparedSql.push(sql);
        }
      })
    });

    const response = await worker.fetch(
      new Request(`https://moderation-api.divine.video/check-result/${SHA256}`),
      env
    );

    expect(response.status).toBe(200);
    expect(preparedSql.some((sql) => /CREATE\s+(?:TABLE|INDEX)/i.test(sql))).toBe(false);
    expect(preparedSql).toHaveLength(1);
  });

  it('normalizes mixed-case public moderation status hashes', async () => {
    const env = createEnv({
      BLOSSOM_DB: createDbMock({
        moderationResults: new Map([[SHA256, {
          sha256: SHA256,
          action: 'SAFE',
          provider: 'hiveai',
          scores: JSON.stringify({ nudity: 0.01 }),
          categories: JSON.stringify(['safe']),
          moderated_at: '2026-03-07T00:00:00.000Z',
          reviewed_by: null,
          reviewed_at: null
        }]])
      })
    });

    const response = await worker.fetch(
      new Request(`https://moderation-api.divine.video/check-result/${SHA256.toUpperCase()}`),
      env
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    await expect(response.json()).resolves.toMatchObject({
      sha256: SHA256,
      moderated: true,
      action: 'SAFE',
      status: 'safe'
    });
  });

  it('rejects malformed public moderation status hashes without database access', async () => {
    const preparedSql = [];
    const env = createEnv({
      BLOSSOM_DB: createDbMock({
        onPrepare(sql) {
          preparedSql.push(sql);
        }
      })
    });

    const response = await worker.fetch(
      new Request('https://moderation-api.divine.video/check-result/not-a-sha'),
      env
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid sha256' });
    expect(preparedSql).toHaveLength(0);
  });

  it('serves public moderation preflight without database access', async () => {
    const preparedSql = [];
    const env = createEnv({
      BLOSSOM_DB: createDbMock({
        onPrepare(sql) {
          preparedSql.push(sql);
        }
      })
    });

    const response = await worker.fetch(
      new Request(`https://moderation-api.divine.video/check-result/${SHA256}`, {
        method: 'OPTIONS'
      }),
      env
    );

    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(preparedSql).toHaveLength(0);
  });

  it('rejects admin routes on moderation-api host', async () => {
    const response = await worker.fetch(
      new Request('https://moderation-api.divine.video/admin'),
      createEnv()
    );

    expect(response.status).toBe(404);
  });

  it('rejects public status routes on moderation.admin host', async () => {
    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/check-result/${SHA256}`),
      createEnv()
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: `Not found on moderation.admin.divine.video. Use https://moderation-api.divine.video/check-result/${SHA256}`
    });
  });

  it('requires auth for test-moderate on moderation-api host', async () => {
    const response = await worker.fetch(
      new Request('https://moderation-api.divine.video/test-moderate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sha256: SHA256 })
      }),
      createEnv()
    );

    expect(response.status).toBe(401);
  });

  it('returns legacy health payload on moderation-api host', async () => {
    const response = await worker.fetch(
      new Request('https://moderation-api.divine.video/health'),
      createEnv()
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    await expect(response.json()).resolves.toMatchObject({
      status: 'ok',
      service: 'divine-moderation-api',
      hostname: 'moderation-api.divine.video'
    });
  });

  it('does NOT queue legacy /api/v1/scan requests in reactive moderation mode', async () => {
    const queued = [];
    const env = createEnv({
      MODERATION_API_KEY: 'legacy-token',
      MODERATION_QUEUE: {
        async send(message) {
          queued.push(message);
        }
      }
    });

    const response = await worker.fetch(
      new Request('https://moderation-api.divine.video/api/v1/scan', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer legacy-token'
        },
        body: JSON.stringify({ sha256: SHA256, source: 'blossom' })
      }),
      env
    );

    expect(response.status).toBe(202);
    expect(queued).toHaveLength(0);
    await expect(response.json()).resolves.toMatchObject({
      sha256: SHA256,
      queued: false,
      reason: 'reactive_moderation'
    });
  });

  it('writes a REVIEW row and records AI telemetry when users report AI-generated content', async () => {
    const queued = [];
    const aiDetectionEvents = [];
    const moderationWrites = [];
    const reporterPubkey = 'b'.repeat(64);
    const env = createEnv({
      BLOSSOM_DB: createDbMock({ aiDetectionEvents, moderationWrites }),
      MODERATION_QUEUE: {
        async send(message) {
          queued.push(message);
        }
      }
    });

    const response = await worker.fetch(
      new Request('https://moderation-api.divine.video/api/v1/report', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer test-service-token'
        },
        body: JSON.stringify({
          sha256: SHA256,
          reporter_pubkey: reporterPubkey,
          report_type: 'ai_generated',
          reason: 'looks synthetic'
        })
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(queued).toHaveLength(0);
    expect(moderationWrites).toHaveLength(1);
    expect(moderationWrites[0].bindings[0]).toBe(SHA256);
    expect(moderationWrites[0].bindings[1]).toBe('REVIEW');
    expect(moderationWrites[0].bindings[2]).toBe('user-report');
    // The response reports the action that was recorded, not a second guess.
    const reportBody = await response.json();
    expect(reportBody).toMatchObject({ success: true, escalate: 'REVIEW', distinctReporterCount: 1 });
    expect(reportBody.escalate).toBe(moderationWrites[0].bindings[1]);
    expect(aiDetectionEvents).toHaveLength(1);
    expect(aiDetectionEvents[0]).toMatchObject({
      sha256: SHA256,
      event_type: 'user_report',
      policy_reason: 'report_forced_ai_detection',
      ai_detection_forced: 1,
      report_type: 'ai_generated',
    });
  });

  it('writes an AGE_RESTRICTED moderation row when a 2nd distinct reporter flags NSFW content', async () => {
    const queued = [];
    const moderationWrites = [];
    const reporterPubkey = 'b'.repeat(64);
    const env = createEnv({
      // Simulate the mock D1 returning count=2 (this report makes it the 2nd distinct reporter).
      BLOSSOM_DB: createDbMock({ moderationWrites, reporterCount: 2 }),
      MODERATION_QUEUE: {
        async send(message) {
          queued.push(message);
        }
      }
    });

    const response = await worker.fetch(
      new Request('https://moderation-api.divine.video/api/v1/report', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer test-service-token'
        },
        body: JSON.stringify({
          sha256: SHA256,
          reporter_pubkey: reporterPubkey,
          report_type: 'nudity',
          reason: 'explicit content'
        })
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(queued).toHaveLength(0);
    expect(moderationWrites).toHaveLength(1);
    const [bound] = moderationWrites;
    expect(bound.bindings[0]).toBe(SHA256);
    expect(bound.bindings[1]).toBe('AGE_RESTRICTED');
    expect(bound.bindings[2]).toBe('user-report');
    const body = await response.json();
    expect(body).toMatchObject({ success: true, escalate: 'AGE_RESTRICTED', distinctReporterCount: 2 });
    expect(body.escalate).toBe(bound.bindings[1]);
  });

  // The response used to carry addReport's own count-based verdict, which ran
  // on different inputs and different thresholds than the enforcement gate.
  // Five reporters on a report type that never auto age-restricts is where the
  // two disagreed outright: the row said REVIEW, the client was told
  // AGE_RESTRICTED.
  it('does not report an escalation the moderation row contradicts', async () => {
    const moderationWrites = [];
    const env = createEnv({
      BLOSSOM_DB: createDbMock({ moderationWrites, reporterCount: 5 }),
    });

    const response = await worker.fetch(
      new Request('https://moderation-api.divine.video/api/v1/report', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer test-service-token'
        },
        body: JSON.stringify({
          sha256: SHA256,
          reporter_pubkey: 'b'.repeat(64),
          report_type: 'spam',
          reason: 'flooding the feed'
        })
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(moderationWrites).toHaveLength(1);
    expect(moderationWrites[0].bindings[1]).toBe('REVIEW');

    const body = await response.json();
    expect(body.escalate).toBe('REVIEW');
    expect(body.escalate).not.toBe('AGE_RESTRICTED');
    expect(body.distinctReporterCount).toBe(5);
  });

  it('rejects /api/v1/report with malformed sha256', async () => {
    const env = createEnv();
    const response = await worker.fetch(
      new Request('https://moderation-api.divine.video/api/v1/report', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer test-service-token'
        },
        body: JSON.stringify({
          sha256: 'not-a-real-hash',
          reporter_pubkey: 'a'.repeat(64),
          report_type: 'nudity'
        })
      }),
      env
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringMatching(/sha256/i) });
  });

  it('rejects /api/v1/report with malformed reporter_pubkey', async () => {
    const env = createEnv();
    const response = await worker.fetch(
      new Request('https://moderation-api.divine.video/api/v1/report', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer test-service-token'
        },
        body: JSON.stringify({
          sha256: SHA256,
          reporter_pubkey: 'not-a-pubkey',
          report_type: 'nudity'
        })
      }),
      env
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringMatching(/reporter_pubkey/i) });
  });

  it('first NSFW report from a single reporter writes REVIEW (not yet AGE_RESTRICTED)', async () => {
    const moderationWrites = [];
    const env = createEnv({
      BLOSSOM_DB: createDbMock({ moderationWrites })
    });

    const response = await worker.fetch(
      new Request('https://moderation-api.divine.video/api/v1/report', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer test-service-token'
        },
        body: JSON.stringify({
          sha256: SHA256,
          reporter_pubkey: 'a'.repeat(64),
          report_type: 'nudity'
        })
      }),
      env
    );
    expect(response.status).toBe(200);
    expect(moderationWrites).toHaveLength(1);
    // First reporter alone → REVIEW (anti-grief floor); only second distinct reporter promotes to AGE_RESTRICTED.
    expect(moderationWrites[0].bindings[1]).toBe('REVIEW');
  });

  it('writes a REVIEW moderation row when a report flags non-NSFW content', async () => {
    const queued = [];
    const moderationWrites = [];
    const env = createEnv({
      BLOSSOM_DB: createDbMock({ moderationWrites }),
      MODERATION_QUEUE: {
        async send(message) {
          queued.push(message);
        }
      }
    });

    const response = await worker.fetch(
      new Request('https://moderation-api.divine.video/api/v1/report', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer test-service-token'
        },
        body: JSON.stringify({
          sha256: SHA256,
          reporter_pubkey: 'c'.repeat(64),
          report_type: 'violence',
          reason: 'graphic violence'
        })
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(queued).toHaveLength(0);
    expect(moderationWrites).toHaveLength(1);
    const [bound] = moderationWrites;
    expect(bound.bindings[0]).toBe(SHA256);
    expect(bound.bindings[1]).toBe('REVIEW');
    expect(bound.bindings[2]).toBe('user-report');
  });

  it('requires admin auth for AI detection stats', async () => {
    const response = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/ai-detection/stats'),
      createEnv({ ALLOW_DEV_ACCESS: 'false' })
    );

    expect(response.status).toBe(401);
  });

  it('returns AI detection stats for authenticated admins', async () => {
    const env = createEnv({
      BLOSSOM_DB: createDbMock({
        aiDetectionStatsRow: {
          ai_detection_runs: 1,
          ai_detection_skips: 2,
          proofmode_skips: 2,
          signed_ai_skips: 0,
          original_vine_skips: 0,
          report_forced_checks: 1,
          open_review_items: 1,
        },
        aiDetectionPolicyRows: [
          { policy_reason: 'valid_proofmode_skip', count: 2 },
          { policy_reason: 'no_proof_ai_detection', count: 1 },
        ],
        aiDetectionReviewRows: [
          { policy_reason: 'proofmode_ai_downgrade', count: 1 },
        ],
        aiDetectionRecentRows: [
          {
            sha256: SHA256,
            action: 'REVIEW',
            c2pa_state: 'valid_proofmode',
            ai_score: 0.97,
            policy_reason: 'proofmode_ai_downgrade',
            created_at: '2026-05-03T00:00:00.000Z',
          },
        ],
      }),
      HIVE_AI_DETECTION_ESTIMATED_COST_CENTS: '65',
    });

    const response = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/ai-detection/stats?window=24h', {
        headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' },
      }),
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      window: '24h',
      totals: {
        aiDetectionRuns: 1,
        aiDetectionSkips: 2,
        proofModeSkips: 2,
        reportForcedChecks: 1,
        openReviewItems: 1,
      },
      estimatedSpendAvoidedCents: 130,
      recentReviewItems: [{ sha256: SHA256, action: 'REVIEW' }],
    });
  });

  it('returns legacy 401 shape for unauthenticated /api/v1/scan', async () => {
    const response = await worker.fetch(
      new Request('https://moderation-api.divine.video/api/v1/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sha256: SHA256 })
      }),
      createEnv()
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    await expect(response.json()).resolves.toEqual({
      error: 'Missing Authorization: Bearer <token>'
    });
  });

  it('returns legacy 403 shape for invalid /api/v1/status token', async () => {
    const response = await worker.fetch(
      new Request(`https://moderation-api.divine.video/api/v1/status/${SHA256}`, {
        headers: { 'Authorization': 'Bearer wrong-token' }
      }),
      createEnv()
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    await expect(response.json()).resolves.toEqual({
      error: 'Invalid token'
    });
  });

  it('returns legacy /api/v1/status payloads', async () => {
    const env = createEnv({
      MODERATION_API_KEY: 'legacy-token',
      BLOSSOM_DB: createDbMock({
        moderationResults: new Map([[SHA256, {
          sha256: SHA256,
          action: 'PERMANENT_BAN',
          provider: 'hiveai',
          scores: JSON.stringify({ nudity: 0.99 }),
          categories: JSON.stringify(['nudity']),
          moderated_at: '2026-03-07T00:00:00.000Z',
          reviewed_by: 'user:test',
          reviewed_at: '2026-03-07T00:01:00.000Z'
        }]])
      })
    });

    const response = await worker.fetch(
      new Request(`https://moderation-api.divine.video/api/v1/status/${SHA256}`, {
        headers: { 'Authorization': 'Bearer legacy-token' }
      }),
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      sha256: SHA256,
      moderated: true,
      action: 'PERMANENT_BAN',
      blocked: true
    });
  });
});

describe('scheduled private report delivery', () => {
  function createCronEnv(overrides = {}) {
    return createEnv({ RELAY_POLLING_ENABLED: 'false', ...overrides });
  }

  async function runFiveMinuteCron(env) {
    await worker.scheduled(
      { cron: '*/5 * * * *', scheduledTime: Date.now() },
      env,
      { waitUntil: () => {} }
    );
  }

  it('hands pending private reports to relay-manager on the five-minute cron', async () => {
    privateReportMocks.deliverPendingPrivateReports.mockClear();
    const env = createCronEnv();

    await runFiveMinuteCron(env);

    expect(privateReportMocks.deliverPendingPrivateReports).toHaveBeenCalledTimes(1);
    expect(privateReportMocks.deliverPendingPrivateReports).toHaveBeenCalledWith(env);
  });

  it('does not deliver from the every-minute cron', async () => {
    privateReportMocks.deliverPendingPrivateReports.mockClear();

    await worker.scheduled(
      { cron: '* * * * *', scheduledTime: Date.now() },
      createCronEnv(),
      { waitUntil: () => {} }
    );

    expect(privateReportMocks.deliverPendingPrivateReports).not.toHaveBeenCalled();
  });

  it('keeps going when delivery throws, so the steps after it still run', async () => {
    privateReportMocks.deliverPendingPrivateReports.mockClear();
    privateReportMocks.deliverPendingPrivateReports.mockRejectedValueOnce(new Error('relay-manager down'));
    publisherMocks.publishDmInboxRelayList.mockReset();
    publisherMocks.publishDmInboxRelayList.mockResolvedValue({
      published: true, homeRelayPublished: true, relays: ['wss://relay.divine.video'], failed: []
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(runFiveMinuteCron(createCronEnv({ DM_INBOX_PUBLISH_ENABLED: 'true' }))).resolves.toBeUndefined();

      expect(publisherMocks.publishDmInboxRelayList).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('[PRIVATE-REPORTS]'),
        expect.any(Error)
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('prunes settled intake rows in the gated dm_log retention sweep', async () => {
    privateReportMocks.prunePrivateReportIntake.mockClear();
    const db = {
      ...createDbMock(),
      async batch() {
        return [{ meta: { changes: 0 } }, { meta: { changes: 0 } }, { meta: { changes: 0 } }];
      }
    };

    await runFiveMinuteCron(createCronEnv({ DM_LOG_RETENTION_ENABLED: 'true', BLOSSOM_DB: db }));

    expect(privateReportMocks.prunePrivateReportIntake).toHaveBeenCalledWith(db);
  });

  it('still records the retention sweep when the intake prune fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    privateReportMocks.prunePrivateReportIntake.mockRejectedValueOnce(new Error('D1_ERROR: prune failed'));
    const kvPuts = [];
    const db = {
      ...createDbMock(),
      async batch() {
        return [{ meta: { changes: 0 } }, { meta: { changes: 0 } }, { meta: { changes: 0 } }];
      }
    };

    try {
      await runFiveMinuteCron(createCronEnv({
        DM_LOG_RETENTION_ENABLED: 'true',
        BLOSSOM_DB: db,
        MODERATION_KV: {
          ...createEnv().MODERATION_KV,
          async put(key, value) { kvPuts.push([key, value]); },
        },
      }));

      expect(errorSpy).toHaveBeenCalledWith('[DM-RETENTION] private_report_intake prune failed:', expect.any(Error));
      expect(kvPuts.map(([key]) => key)).toContain('dm-log-retention:last-pruned');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('does not prune intake rows while dm_log retention is off', async () => {
    privateReportMocks.prunePrivateReportIntake.mockClear();

    await runFiveMinuteCron(createCronEnv({ DM_LOG_RETENTION_ENABLED: 'false' }));

    expect(privateReportMocks.prunePrivateReportIntake).not.toHaveBeenCalled();
  });
});

describe('scheduled DM inbox relay list publish', () => {
  function createDmInboxCronEnv({ flag = 'true', lastPublished = null } = {}) {
    const kvStore = new Map();
    if (lastPublished !== null) {
      kvStore.set('dm-inbox-relay-list:last-published', lastPublished);
    }
    const puts = [];
    const env = createEnv({
      DM_INBOX_PUBLISH_ENABLED: flag,
      RELAY_POLLING_ENABLED: 'false',
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) {
          puts.push({ key, value });
          kvStore.set(key, value);
        },
        async delete(key) { kvStore.delete(key); },
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      }
    });
    return { env, kvStore, puts };
  }

  it('does not publish when the feature flag is off', async () => {
    publisherMocks.publishDmInboxRelayList.mockReset();
    const { env, puts } = createDmInboxCronEnv({ flag: 'false' });

    await worker.scheduled(
      { cron: '*/5 * * * *', scheduledTime: Date.now() },
      env,
      { waitUntil: () => {} }
    );

    expect(publisherMocks.publishDmInboxRelayList).not.toHaveBeenCalled();
    expect(puts).toHaveLength(0);
  });

  it('advances the throttle when the home relay accepts', async () => {
    publisherMocks.publishDmInboxRelayList.mockReset();
    publisherMocks.publishDmInboxRelayList.mockResolvedValue({
      published: true,
      homeRelayPublished: true,
      relays: ['wss://relay.divine.video'],
      failed: []
    });
    const { env, kvStore } = createDmInboxCronEnv();

    await worker.scheduled(
      { cron: '*/5 * * * *', scheduledTime: Date.now() },
      env,
      { waitUntil: () => {} }
    );

    expect(publisherMocks.publishDmInboxRelayList).toHaveBeenCalledWith(env);
    expect(Number(kvStore.get('dm-inbox-relay-list:last-published'))).toBeGreaterThan(0);
  });

  it('does not publish again before the daily throttle expires', async () => {
    publisherMocks.publishDmInboxRelayList.mockReset();
    const { env, kvStore } = createDmInboxCronEnv({ lastPublished: String(Date.now()) });

    await worker.scheduled(
      { cron: '*/5 * * * *', scheduledTime: Date.now() },
      env,
      { waitUntil: () => {} }
    );

    expect(publisherMocks.publishDmInboxRelayList).not.toHaveBeenCalled();
    expect(kvStore.get('dm-inbox-relay-list:last-published')).toEqual(expect.any(String));
  });

  it('does not advance the throttle when only discovery relays accept', async () => {
    publisherMocks.publishDmInboxRelayList.mockReset();
    publisherMocks.publishDmInboxRelayList.mockResolvedValue({
      published: true,
      homeRelayPublished: false,
      relays: ['wss://purplepag.es'],
      failed: [{ relay: 'wss://relay.divine.video', reason: 'kind 10050 not in allowed_kinds' }]
    });
    const { env, kvStore } = createDmInboxCronEnv();

    await worker.scheduled(
      { cron: '*/5 * * * *', scheduledTime: Date.now() },
      env,
      { waitUntil: () => {} }
    );

    expect(publisherMocks.publishDmInboxRelayList).toHaveBeenCalledWith(env);
    expect(kvStore.has('dm-inbox-relay-list:last-published')).toBe(false);
  });

  it('treats a corrupt throttle timestamp as due instead of getting stuck', async () => {
    publisherMocks.publishDmInboxRelayList.mockReset();
    publisherMocks.publishDmInboxRelayList.mockResolvedValue({
      published: true,
      homeRelayPublished: true,
      relays: ['wss://relay.divine.video'],
      failed: []
    });
    const { env, kvStore } = createDmInboxCronEnv({ lastPublished: 'not-a-number' });

    await worker.scheduled(
      { cron: '*/5 * * * *', scheduledTime: Date.now() },
      env,
      { waitUntil: () => {} }
    );

    expect(publisherMocks.publishDmInboxRelayList).toHaveBeenCalledWith(env);
    expect(Number(kvStore.get('dm-inbox-relay-list:last-published'))).toBeGreaterThan(0);
  });
});

describe('Admin video lookup', () => {
  it('returns a moderated video and merges KV override fields', async () => {
    const env = createEnv({
      BLOSSOM_DB: createDbMock({
        moderationResults: new Map([[SHA256, {
          sha256: SHA256,
          action: 'REVIEW',
          provider: 'hiveai',
          scores: JSON.stringify({ nudity: 0.4 }),
          categories: JSON.stringify(['nudity']),
          moderated_at: '2026-03-07T00:00:00.000Z',
          reviewed_by: 'admin',
          reviewed_at: '2026-03-07T01:00:00.000Z',
          review_notes: 'legacy note',
          uploaded_by: 'npub123'
        }]])
      }),
      MODERATION_KV: {
        async get(key) {
          if (key === `moderation:${SHA256}`) {
            return JSON.stringify({
              action: 'AGE_RESTRICTED',
              cdnUrl: `https://blossom.primal.net/${SHA256}.mp4`,
              scores: { nudity: 0.91, ai_generated: 0.2 },
              manualOverride: true,
              previousAction: 'REVIEW',
              overriddenAt: 1741305600000,
              reason: 'Manual override'
            });
          }
          return null;
        },
        async put() {},
        async delete() {},
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      }
    });

    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/video/${SHA256}`, {
        headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      video: {
        sha256: SHA256,
        action: 'AGE_RESTRICTED',
        cdnUrl: `https://blossom.primal.net/${SHA256}.mp4`,
        manualOverride: true,
        previousAction: 'REVIEW',
        reason: 'Manual override',
        scores: {
          nudity: 0.91
        }
      }
    });
  });

  it('returns stored moderation metadata when relay context is unavailable', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const env = createEnv({
        BLOSSOM_DB: createDbMock({
          moderationResults: new Map([[SHA256, {
            sha256: SHA256,
            action: 'REVIEW',
            provider: 'hiveai',
            scores: JSON.stringify({ nudity: 0.4 }),
            categories: JSON.stringify(['nudity']),
            moderated_at: '2026-03-07T00:00:00.000Z',
            reviewed_by: null,
            reviewed_at: null,
            uploaded_by: 'b'.repeat(64),
            title: 'Stored title',
            author: 'Stored author',
            event_id: 'c'.repeat(64),
            content_url: 'https://media.divine.video/content.mp4',
            published_at: '1389756506'
          }]])
        })
      });

      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/video/${SHA256}`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        env
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        video: {
          sha256: SHA256,
          uploaded_by: 'b'.repeat(64),
          eventId: 'c'.repeat(64),
          divineUrl: `https://divine.video/video/${'c'.repeat(64)}`,
          nostrContext: {
            title: 'Stored title',
            author: 'Stored author',
            url: 'https://media.divine.video/content.mp4',
            publishedAt: 1389756506,
            eventId: 'c'.repeat(64),
            pubkey: 'b'.repeat(64)
          }
        }
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('returns persisted videoseal metadata from D1', async () => {
    const videoseal = {
      signal: 'videoseal',
      detected: true,
      source: 'divine',
      isAI: false,
      payload: `01${'e'.repeat(62)}`,
      confidence: 0.9
    };

    const env = createEnv({
      BLOSSOM_DB: createDbMock({
        moderationResults: new Map([[SHA256, {
          sha256: SHA256,
          action: 'SAFE',
          provider: 'hiveai',
          scores: JSON.stringify({ nudity: 0.01 }),
          categories: JSON.stringify(['safe']),
          moderated_at: '2026-03-07T00:00:00.000Z',
          reviewed_by: null,
          reviewed_at: null,
          videoseal: JSON.stringify(videoseal)
        }]])
      })
    });

    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/video/${SHA256}`, {
        headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      video: {
        sha256: SHA256,
        videoseal
      }
    });
  });

  it('uses FunnelCake REST instead of WebSocket when moderated metadata is missing', async () => {
    const originalFetch = globalThis.fetch;
    const originalWebSocket = globalThis.WebSocket;
    const restCalls = [];

    globalThis.WebSocket = class {
      constructor() {
        throw new Error('WebSocket should not be used for admin lookup metadata');
      }
    };

    globalThis.fetch = async (url) => {
      restCalls.push(String(url));
      if (String(url) === `https://api.divine.video/api/videos/${SHA256}`) {
        return new Response(JSON.stringify({
          event: {
            id: 'd'.repeat(64),
            pubkey: 'b'.repeat(64),
            created_at: 1700000000,
            kind: 34236,
            tags: [
              ['d', SHA256],
              ['title', 'REST title'],
              ['published_at', '1389756506'],
              ['imeta', 'url https://media.divine.video/rest-content.mp4', `x ${SHA256}`]
            ],
            content: 'REST description',
            sig: 'e'.repeat(128)
          },
          stats: {
            author_name: 'REST author'
          }
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/video/${SHA256}`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        createEnv({
          BLOSSOM_DB: createDbMock({
            moderationResults: new Map([[SHA256, {
              sha256: SHA256,
              action: 'REVIEW',
              provider: 'hiveai',
              scores: JSON.stringify({ nudity: 0.4 }),
              categories: JSON.stringify(['nudity']),
              moderated_at: '2026-03-07T00:00:00.000Z',
              reviewed_by: null,
              reviewed_at: null,
              uploaded_by: 'b'.repeat(64)
            }]])
          })
        })
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        video: {
          sha256: SHA256,
          eventId: 'd'.repeat(64),
          divineUrl: `https://divine.video/video/${SHA256}`,
          nostrContext: {
            title: 'REST title',
            author: 'REST author',
            url: 'https://media.divine.video/rest-content.mp4',
            publishedAt: 1389756506,
            content: 'REST description',
            eventId: 'd'.repeat(64)
          }
        }
      });
      expect(restCalls).toEqual([`https://api.divine.video/api/videos/${SHA256}`]);
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.WebSocket = originalWebSocket;
    }
  });

  it('caches the per-card funnelcake lookup so a repeat view skips the REST call', async () => {
    const originalFetch = globalThis.fetch;
    const originalWebSocket = globalThis.WebSocket;
    const restCalls = [];

    globalThis.WebSocket = class {
      constructor() {
        throw new Error('WebSocket should not be used for admin lookup metadata');
      }
    };

    globalThis.fetch = async (url) => {
      restCalls.push(String(url));
      if (String(url) === `https://api.divine.video/api/videos/${SHA256}`) {
        return new Response(JSON.stringify({
          event: {
            id: 'd'.repeat(64),
            pubkey: 'b'.repeat(64),
            created_at: 1700000000,
            kind: 34236,
            tags: [
              ['d', SHA256],
              ['title', 'REST title'],
              ['imeta', 'url https://media.divine.video/rest-content.mp4', `x ${SHA256}`]
            ],
            content: 'REST description',
            sig: 'e'.repeat(128)
          },
          stats: { author_name: 'REST author' }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    // Map-backed KV so the first request's cache write is visible to the second.
    const kvStore = new Map();
    const kv = {
      async get(key) { return kvStore.has(key) ? kvStore.get(key) : null; },
      async put(key, value) { kvStore.set(key, value); },
      async delete(key) { kvStore.delete(key); },
      async list() { return { keys: [], list_complete: true, cursor: null }; }
    };

    const makeEnv = () => createEnv({
      MODERATION_KV: kv,
      BLOSSOM_DB: createDbMock({
        moderationResults: new Map([[SHA256, {
          sha256: SHA256,
          action: 'REVIEW',
          provider: 'hiveai',
          scores: JSON.stringify({ nudity: 0.4 }),
          categories: JSON.stringify(['nudity']),
          moderated_at: '2026-03-07T00:00:00.000Z',
          reviewed_by: null,
          reviewed_at: null,
          uploaded_by: 'b'.repeat(64)
        }]])
      })
    });

    try {
      const first = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/video/${SHA256}`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        makeEnv()
      );
      expect(first.status).toBe(200);
      await expect(first.json()).resolves.toMatchObject({
        video: { sha256: SHA256, nostrContext: { title: 'REST title', author: 'REST author' } }
      });

      const second = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/video/${SHA256}`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        makeEnv()
      );
      expect(second.status).toBe(200);
      // Same enriched context on the cached read...
      await expect(second.json()).resolves.toMatchObject({
        video: { sha256: SHA256, nostrContext: { title: 'REST title', author: 'REST author' } }
      });

      // ...and the funnelcake REST endpoint was hit exactly once across both views.
      const lookupCalls = restCalls.filter((u) => u === `https://api.divine.video/api/videos/${SHA256}`);
      expect(lookupCalls).toEqual([`https://api.divine.video/api/videos/${SHA256}`]);
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.WebSocket = originalWebSocket;
    }
  });

  it('still returns live funnelcake context when the per-card KV cache write is unavailable', async () => {
    const originalFetch = globalThis.fetch;
    const originalWebSocket = globalThis.WebSocket;
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const restCalls = [];

    globalThis.WebSocket = class {
      constructor() {
        throw new Error('WebSocket should not be used for admin lookup metadata');
      }
    };

    globalThis.fetch = async (url) => {
      restCalls.push(String(url));
      if (String(url) === `https://api.divine.video/api/videos/${SHA256}`) {
        return new Response(JSON.stringify({
          event: {
            id: 'd'.repeat(64),
            pubkey: 'b'.repeat(64),
            created_at: 1700000000,
            kind: 34236,
            tags: [
              ['d', SHA256],
              ['title', 'REST title'],
              ['imeta', 'url https://media.divine.video/rest-content.mp4', `x ${SHA256}`]
            ],
            content: 'REST description',
            sig: 'e'.repeat(128)
          },
          stats: { author_name: 'REST author' }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/video/${SHA256}`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        createEnv({
          MODERATION_KV: {
            async get() { return null; },
            async delete() {},
            async list() { return { keys: [], list_complete: true, cursor: null }; }
          },
          BLOSSOM_DB: createDbMock({
            moderationResults: new Map([[SHA256, {
              sha256: SHA256,
              action: 'REVIEW',
              provider: 'hiveai',
              scores: JSON.stringify({ nudity: 0.4 }),
              categories: JSON.stringify(['nudity']),
              moderated_at: '2026-03-07T00:00:00.000Z',
              reviewed_by: null,
              reviewed_at: null,
              uploaded_by: 'b'.repeat(64)
            }]])
          })
        })
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        video: { sha256: SHA256, nostrContext: { title: 'REST title', author: 'REST author' } }
      });
      expect(restCalls).toEqual([`https://api.divine.video/api/videos/${SHA256}`]);
      expect(consoleError).toHaveBeenCalledWith(
        `[ADMIN] Failed to cache relay context for ${SHA256}:`,
        expect.any(String)
      );
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.WebSocket = originalWebSocket;
      consoleError.mockRestore();
    }
  });

  it('returns stored relay context fields in the admin video list without per-row fan-out', async () => {
    // Contract change (perf/dashboard-speedup):
    //   /admin/api/videos used to fire one funnelcake REST call per row
    //   to fill eventId/title/author/etc on every page render. The
    //   columns were stored in moderation_results all along — we just
    //   weren't selecting them. Now the handler reads those columns
    //   directly and never calls funnelcake on the list endpoint.
    //   Detail view (/admin/api/video/:id) keeps the on-demand
    //   funnelcake fetch so client/content fields still render when a
    //   moderator opens a card.
    const originalFetch = globalThis.fetch;
    const originalWebSocket = globalThis.WebSocket;
    const restCalls = [];

    globalThis.WebSocket = class {
      constructor() {
        throw new Error('WebSocket should not be used for dashboard list metadata');
      }
    };

    globalThis.fetch = async (url) => {
      restCalls.push(String(url));
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      // Row with metadata columns populated — dashboard reads these
      // directly, no funnelcake fetch needed.
      const moderationRow = {
        sha256: SHA256,
        action: 'REVIEW',
        provider: 'hiveai',
        scores: JSON.stringify({ nudity: 0.4 }),
        categories: JSON.stringify(['nudity']),
        moderated_at: '2026-03-07T00:00:00.000Z',
        reviewed_by: null,
        reviewed_at: null,
        uploaded_by: 'b'.repeat(64),
        event_id: 'd'.repeat(64),
        title: 'REST title',
        author: 'REST author',
        content_url: 'https://media.divine.video/rest-content.mp4',
        published_at: '1389756506',
        thumbnail_url: 'https://media.divine.video/thumb.jpg'
      };

      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/videos', {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        createEnv({
          BLOSSOM_DB: createDbMock({
            moderationResults: new Map([[SHA256, moderationRow]]),
            moderationListRows: [moderationRow]
          })
        })
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        videos: [{
          sha256: SHA256,
          uploaded_by: 'b'.repeat(64),
          thumbnailUrl: 'https://media.divine.video/thumb.jpg',
          eventId: 'd'.repeat(64),
          divineUrl: `https://divine.video/video/${'d'.repeat(64)}`,
          nostrContext: {
            title: 'REST title',
            author: 'REST author',
            url: 'https://media.divine.video/rest-content.mp4',
            publishedAt: 1389756506,
            // client/content are not stored. List view leaves them null;
            // detail view fills them via on-demand funnelcake.
            client: null,
            content: null,
            eventId: 'd'.repeat(64)
          }
        }]
      });
      // Regression gate: if anyone reintroduces the per-row fan-out,
      // restCalls will not be empty.
      expect(restCalls).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.WebSocket = originalWebSocket;
    }
  });

  it('returns an untriaged video by sha lookup', async () => {
    const env = createEnv({
      CDN_DOMAIN: 'media.divine.video',
      BLOSSOM_DB: createDbMock({
        webhookEvents: new Map([[SHA256, {
          sha256: SHA256,
          video_guid: 'video-guid-1',
          hls_url: 'https://example.com/video.m3u8',
          mp4_url: 'https://example.com/video.mp4',
          thumbnail_url: 'https://example.com/thumb.jpg',
          received_at: '2026-03-08T00:00:00.000Z',
          status_name: 'finished'
        }]])
      })
    });

    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/video/${SHA256}`, {
        headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      video: {
        sha256: SHA256,
        status: 'UNTRIAGED',
        videoGuid: 'video-guid-1',
        cdnUrl: `https://media.divine.video/${SHA256}`
      }
    });
  });

  it('falls back to funnelcake lookup for imported videos', async () => {
    const mediaSha = 'b'.repeat(64);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url) === `https://api.divine.video/api/videos/${SHA256}`) {
        return new Response(JSON.stringify({
          event: {
            id: SHA256,
            pubkey: 'c'.repeat(64),
            created_at: 1773503656,
            kind: 34235,
            tags: [
              ['d', 'video-imported-stable-id'],
              ['title', 'Imported archive video'],
              ['client', 'Plebs'],
              ['imeta', `url https://blossom.primal.net/${mediaSha}.mp4`, `x ${mediaSha}`, 'image https://blossom.primal.net/thumb.png']
            ],
            content: 'archive description',
            sig: 'd'.repeat(128)
          },
          stats: {
            author_name: 'Archive User'
          }
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/video/${SHA256}`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        createEnv()
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        video: {
          sha256: mediaSha,
          status: 'UNTRIAGED',
          cdnUrl: `https://blossom.primal.net/${mediaSha}.mp4`,
          thumbnailUrl: 'https://blossom.primal.net/thumb.png',
          uploaded_by: 'c'.repeat(64),
          divineUrl: 'https://divine.video/video/video-imported-stable-id',
          lookupId: SHA256
        }
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('preserves imported source URLs when a stable-id lookup resolves to an already moderated media hash', async () => {
    const mediaSha = 'b'.repeat(64);
    const stableId = 'video-imported-stable-id';
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url) === `https://api.divine.video/api/videos/${stableId}`) {
        return new Response(JSON.stringify({
          event: {
            id: SHA256,
            pubkey: 'c'.repeat(64),
            created_at: 1773503656,
            kind: 34235,
            tags: [
              ['d', stableId],
              ['title', 'Imported archive video'],
              ['client', 'Plebs'],
              ['imeta', `url https://blossom.primal.net/${mediaSha}.mp4`, `x ${mediaSha}`, 'image https://blossom.primal.net/thumb.png']
            ],
            content: 'archive description',
            sig: 'd'.repeat(128)
          },
          stats: {
            author_name: 'Archive User'
          }
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/video/${stableId}`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        createEnv({
          BLOSSOM_DB: createDbMock({
            moderationResults: new Map([[mediaSha, {
              sha256: mediaSha,
              action: 'PERMANENT_BAN',
              provider: 'manual',
              scores: JSON.stringify({ ai_generated: 0.92 }),
              categories: JSON.stringify(['ai_generated']),
              moderated_at: '2026-03-17T00:00:00.000Z',
              reviewed_by: 'admin',
              reviewed_at: '2026-03-17T00:10:00.000Z',
              review_notes: 'Imported moderation',
              uploaded_by: 'c'.repeat(64)
            }]])
          })
        })
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        video: {
          sha256: mediaSha,
          action: 'PERMANENT_BAN',
          cdnUrl: `https://blossom.primal.net/${mediaSha}.mp4`,
          thumbnailUrl: 'https://blossom.primal.net/thumb.png',
          divineUrl: `https://divine.video/video/${stableId}`,
          lookupId: stableId
        }
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects oversized admin lookup identifiers', async () => {
    const identifier = 'x'.repeat(256);
    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/video/${identifier}`, {
        headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv()
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'Invalid video lookup identifier'
    });
  });

  it('returns 404 when the lookup identifier is unknown', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('not found', { status: 404 });

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/video/${SHA256}`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        createEnv()
      );

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toEqual({
        error: 'Video not found',
        identifier: SHA256
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('Admin nostr context lookup', () => {
  it('returns stored moderation metadata when relay context is unavailable', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/nostr-context/${SHA256}`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        createEnv({
          BLOSSOM_DB: createDbMock({
            moderationResults: new Map([[SHA256, {
              sha256: SHA256,
              action: 'REVIEW',
              provider: 'hiveai',
              scores: JSON.stringify({ nudity: 0.4 }),
              categories: JSON.stringify(['nudity']),
              moderated_at: '2026-03-07T00:00:00.000Z',
              reviewed_by: null,
              reviewed_at: null,
              uploaded_by: 'b'.repeat(64),
              title: 'Stored title',
              author: 'Stored author',
              event_id: 'c'.repeat(64),
              content_url: 'https://media.divine.video/content.mp4',
              published_at: '1389756506'
            }]])
          })
        })
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        found: true,
        metadata: {
          title: 'Stored title',
          author: 'Stored author',
          platform: null,
          client: null,
          loops: null,
          likes: null,
          comments: null,
          url: 'https://media.divine.video/content.mp4',
          sourceUrl: null,
          publishedAt: 1389756506,
          archivedAt: null,
          importedAt: null,
          vineHashId: null,
          vineUserId: null,
          content: null,
          pubkey: 'b'.repeat(64),
          eventId: 'c'.repeat(64),
          createdAt: null
        }
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('uses FunnelCake REST instead of WebSocket when stored metadata is unavailable', async () => {
    const originalFetch = globalThis.fetch;
    const originalWebSocket = globalThis.WebSocket;
    const restCalls = [];

    globalThis.WebSocket = class {
      constructor() {
        throw new Error('WebSocket should not be used for admin nostr context');
      }
    };

    globalThis.fetch = async (url) => {
      restCalls.push(String(url));
      if (String(url) === `https://api.divine.video/api/videos/${SHA256}`) {
        return new Response(JSON.stringify({
          event: {
            id: 'd'.repeat(64),
            pubkey: 'b'.repeat(64),
            created_at: 1700000000,
            kind: 34236,
            tags: [
              ['d', SHA256],
              ['title', 'REST title'],
              ['published_at', '1389756506'],
              ['imeta', 'url https://media.divine.video/rest-content.mp4', `x ${SHA256}`]
            ],
            content: 'REST description',
            sig: 'e'.repeat(128)
          },
          stats: {
            author_name: 'REST author'
          }
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/nostr-context/${SHA256}`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        createEnv()
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        found: true,
        metadata: {
          title: 'REST title',
          author: 'REST author',
          platform: null,
          client: null,
          loops: null,
          likes: null,
          comments: null,
          url: 'https://media.divine.video/rest-content.mp4',
          sourceUrl: null,
          publishedAt: 1389756506,
          archivedAt: null,
          importedAt: null,
          vineHashId: null,
          vineUserId: null,
          content: 'REST description',
          pubkey: 'b'.repeat(64),
          eventId: 'd'.repeat(64),
          createdAt: 1700000000
        }
      });
      expect(restCalls).toEqual([`https://api.divine.video/api/videos/${SHA256}`]);
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.WebSocket = originalWebSocket;
    }
  });
});

describe('Admin transcript access', () => {
  it('returns parsed transcript text for admin transcript lookup', async () => {
    const vttText = `WEBVTT

00:00:00.000 --> 00:00:02.000
Hello world

00:00:02.000 --> 00:00:04.000
This is a test`;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url) === `https://media.divine.video/${SHA256}.vtt`) {
        return new Response(vttText, {
          status: 200,
          headers: { 'Content-Type': 'text/vtt' }
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/transcript/${SHA256}`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        createEnv()
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        sha256: SHA256,
        found: true,
        subtitleUrl: `/admin/transcript/${SHA256}.vtt`,
        sourceUrl: `https://media.divine.video/${SHA256}.vtt`,
        transcriptText: 'Hello world This is a test'
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('returns pending transcript state when Blossom is still generating VTT', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url) === `https://media.divine.video/${SHA256}.vtt`) {
        return new Response(JSON.stringify({
          status: 'processing',
          message: 'Transcript generation started, please retry soon'
        }), {
          status: 202,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': '10'
          }
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/transcript/${SHA256}`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        createEnv()
      );

      expect(response.status).toBe(202);
      expect(response.headers.get('Retry-After')).toBe('10');
      await expect(response.json()).resolves.toEqual({
        sha256: SHA256,
        found: false,
        pending: true,
        subtitleUrl: `/admin/transcript/${SHA256}.vtt`,
        sourceUrl: `https://media.divine.video/${SHA256}.vtt`,
        retryAfterSeconds: 10,
        status: 'processing',
        message: 'Transcript generation started, please retry soon'
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('proxies raw VTT content through the admin transcript route', async () => {
    const vttText = `WEBVTT

00:00:00.000 --> 00:00:02.000
Hello world`;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url) === `https://media.divine.video/${SHA256}.vtt`) {
        return new Response(vttText, {
          status: 200,
          headers: { 'Content-Type': 'text/vtt' }
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/transcript/${SHA256}.vtt`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        createEnv()
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('text/vtt; charset=utf-8');
      await expect(response.text()).resolves.toBe(vttText);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('does not proxy pending transcript JSON as a fake VTT file', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url) === `https://media.divine.video/${SHA256}.vtt`) {
        return new Response(JSON.stringify({
          status: 'cooling_down',
          message: 'Transcript generation cooling down before retry'
        }), {
          status: 202,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': '30'
          }
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/transcript/${SHA256}.vtt`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        createEnv()
      );

      expect(response.status).toBe(202);
      expect(response.headers.get('Content-Type')).toBe('application/json');
      expect(response.headers.get('Retry-After')).toBe('30');
      await expect(response.json()).resolves.toEqual({
        sha256: SHA256,
        found: false,
        pending: true,
        subtitleUrl: `/admin/transcript/${SHA256}.vtt`,
        sourceUrl: `https://media.divine.video/${SHA256}.vtt`,
        retryAfterSeconds: 30,
        status: 'cooling_down',
        message: 'Transcript generation cooling down before retry'
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('admin video proxy format fallback', () => {
  it('serves video directly when CDN returns browser-playable format', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url) === `https://media.divine.video/${SHA256}`) {
        return new Response('mp4-bytes', {
          status: 200,
          headers: { 'Content-Type': 'video/mp4' }
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/video/${SHA256}.mp4`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        createEnv()
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('video/mp4');
      expect(response.headers.get('X-Admin-Proxy')).toBe('cdn');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('preserves byte-range streaming headers for browser playback', async () => {
    const originalFetch = globalThis.fetch;
    let receivedRange = null;

    globalThis.fetch = async (url, init = {}) => {
      if (String(url) === `https://media.divine.video/${SHA256}`) {
        receivedRange = init.headers?.get?.('Range') || init.headers?.Range || null;
        return new Response('partial-mp4-bytes', {
          status: 206,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Range': 'bytes 0-1023/4096',
            'Accept-Ranges': 'bytes',
            'Content-Length': '1024'
          }
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/video/${SHA256}.mp4`, {
          headers: {
            'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token',
            'Range': 'bytes=0-1023'
          }
        }),
        createEnv()
      );

      expect(receivedRange).toBe('bytes=0-1023');
      expect(response.status).toBe(206);
      expect(response.headers.get('Content-Type')).toBe('video/mp4');
      expect(response.headers.get('Content-Range')).toBe('bytes 0-1023/4096');
      expect(response.headers.get('Accept-Ranges')).toBe('bytes');
      expect(response.headers.get('Content-Length')).toBe('1024');
      expect(response.headers.get('X-Admin-Proxy')).toBe('cdn');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('falls back to transcoded 720p MP4 when CDN returns video/3gpp', async () => {
    const originalFetch = globalThis.fetch;
    const fetchedUrls = [];
    globalThis.fetch = async (url, init) => {
      fetchedUrls.push(String(url));
      if (String(url) === `https://media.divine.video/${SHA256}`) {
        return new Response('3gpp-bytes', {
          status: 200,
          headers: { 'Content-Type': 'video/3gpp' }
        });
      }
      if (String(url) === `https://media.divine.video/${SHA256}/720p.mp4`) {
        return new Response('transcoded-mp4-bytes', {
          status: 200,
          headers: { 'Content-Type': 'video/mp4' }
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/video/${SHA256}.mp4`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        createEnv()
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('video/mp4');
      expect(response.headers.get('X-Admin-Proxy')).toBe('cdn-transcode');
      expect(fetchedUrls).toContain(`https://media.divine.video/${SHA256}/720p.mp4`);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('falls back to admin bypass when transcode also unavailable', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url) === `https://media.divine.video/${SHA256}`) {
        return new Response('3gpp-bytes', {
          status: 200,
          headers: { 'Content-Type': 'video/3gpp' }
        });
      }
      if (String(url) === `https://media.divine.video/${SHA256}/720p.mp4`) {
        return new Response('not found', { status: 404 });
      }
      if (String(url) === `https://media.divine.video/admin/api/blob/${SHA256}/content`) {
        return new Response('bypass-bytes', {
          status: 200,
          headers: { 'Content-Type': 'video/mp4' }
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/video/${SHA256}.mp4`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        createEnv({ BLOSSOM_WEBHOOK_SECRET: 'test-secret' })
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('X-Admin-Proxy')).toBe('blossom-admin');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('falls back to stored moderation content URL when CDN fetch fails and admin bypass is unavailable', async () => {
    const originalFetch = globalThis.fetch;
    const fetchCalls = [];

    globalThis.fetch = async (url) => {
      fetchCalls.push(String(url));
      if (String(url) === `https://media.divine.video/${SHA256}`) {
        return new Response('not found', { status: 404 });
      }
      if (String(url) === 'https://archive.example.com/original-vine.mp4') {
        return new Response('archive-bytes', {
          status: 200,
          headers: { 'Content-Type': 'video/mp4' }
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/video/${SHA256}.mp4`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        createEnv({
          BLOSSOM_DB: createDbMock({
            moderationResults: new Map([[SHA256, {
              sha256: SHA256,
              action: 'REVIEW',
              provider: 'hiveai',
              scores: JSON.stringify({ nudity: 0.92 }),
              categories: JSON.stringify(['nudity']),
              moderated_at: '2026-03-07T00:00:00.000Z',
              content_url: 'https://archive.example.com/original-vine.mp4'
            }]])
          })
        })
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('video/mp4');
      expect(response.headers.get('X-Admin-Proxy')).toBe('stored-content-url');
      expect(fetchCalls).toEqual([
        `https://media.divine.video/${SHA256}`,
        'https://archive.example.com/original-vine.mp4'
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('falls back to transcoded MP4 for video/x-matroska (MKV)', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url) === `https://media.divine.video/${SHA256}`) {
        return new Response('mkv-bytes', {
          status: 200,
          headers: { 'Content-Type': 'video/x-matroska' }
        });
      }
      if (String(url) === `https://media.divine.video/${SHA256}/720p.mp4`) {
        return new Response('transcoded-mp4-bytes', {
          status: 200,
          headers: { 'Content-Type': 'video/mp4' }
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/video/${SHA256}.mp4`, {
          headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
        }),
        createEnv()
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('video/mp4');
      expect(response.headers.get('X-Admin-Proxy')).toBe('cdn-transcode');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('notifyBlossom integration via admin moderate endpoint', () => {
  // Exercises the real notifyBlossom() code path through the admin API.
  // A mock fetch interceptor captures the webhook payload Blossom would receive.

  function createBlossomCapture() {
    const captured = [];
    return {
      captured,
      webhookUrl: 'https://mock-blossom.test/admin/moderate',
      webhookSecret: 'test-webhook-secret',
    };
  }

  function createIntegrationEnv(blossom, overrides = {}) {
    const kvStore = new Map();
    return {
      ALLOW_DEV_ACCESS: 'true',
      SERVICE_API_TOKEN: 'test-service-token',
      BLOSSOM_WEBHOOK_URL: blossom.webhookUrl,
      BLOSSOM_WEBHOOK_SECRET: blossom.webhookSecret,
      BLOSSOM_DB: createDbMock({
        moderationResults: new Map([[SHA256, {
          sha256: SHA256,
          action: 'REVIEW',
          provider: 'hiveai',
          scores: JSON.stringify({ ai_generated: 0.95 }),
          categories: JSON.stringify(['ai_generated']),
          moderated_at: '2026-03-12T00:00:00.000Z',
          reviewed_by: null,
          reviewed_at: null
        }]])
      }),
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} },
      // Intercept fetch to capture Blossom webhook payloads
      __fetchInterceptor: (url, init) => {
        if (url === blossom.webhookUrl) {
          blossom.captured.push({
            url,
            method: init.method,
            headers: init.headers,
            body: JSON.parse(init.body),
          });
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        return null; // not intercepted
      },
      ...overrides
    };
  }

  it('sends action RESTRICT to Blossom when moderating as QUARANTINE', async () => {
    const blossom = createBlossomCapture();
    const env = createIntegrationEnv(blossom);

    // Patch global fetch to intercept Blossom webhook calls
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const intercepted = env.__fetchInterceptor(url, init);
      if (intercepted) return intercepted;
      return origFetch(url, init);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/moderate/${SHA256}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
          body: JSON.stringify({ action: 'QUARANTINE', reason: 'test' })
        }),
        env
      );

      expect(response.status).toBe(200);
      expect(blossom.captured).toHaveLength(1);
      expect(blossom.captured[0].body.action).toBe('RESTRICT');
      expect(blossom.captured[0].body.sha256).toBe(SHA256);
      expect(blossom.captured[0].headers['Authorization']).toBe('Bearer test-webhook-secret');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('sends action PERMANENT_BAN unchanged to Blossom', async () => {
    const blossom = createBlossomCapture();
    const env = createIntegrationEnv(blossom);

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const intercepted = env.__fetchInterceptor(url, init);
      if (intercepted) return intercepted;
      return origFetch(url, init);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/moderate/${SHA256}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
          body: JSON.stringify({ action: 'PERMANENT_BAN', reason: 'test' })
        }),
        env
      );

      expect(response.status).toBe(200);
      expect(blossom.captured).toHaveLength(1);
      expect(blossom.captured[0].body.action).toBe('PERMANENT_BAN');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('does not send webhook to Blossom for REVIEW', async () => {
    const blossom = createBlossomCapture();
    const env = createIntegrationEnv(blossom);

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const intercepted = env.__fetchInterceptor(url, init);
      if (intercepted) return intercepted;
      return origFetch(url, init);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/moderate/${SHA256}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
          body: JSON.stringify({ action: 'REVIEW', reason: 'test' })
        }),
        env
      );

      expect(response.status).toBe(200);
      expect(blossom.captured).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('returns 502 when Blossom webhook fails for /api/v1/moderate', async () => {
    const kvStore = new Map();
    const env = {
      ALLOW_DEV_ACCESS: 'true',
      SERVICE_API_TOKEN: 'test-service-token',
      BLOSSOM_WEBHOOK_URL: 'https://mock-blossom.test/admin/moderate',
      BLOSSOM_WEBHOOK_SECRET: 'test-webhook-secret',
      BLOSSOM_DB: createDbMock({ moderationResults: new Map() }),
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} },
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (url === 'https://mock-blossom.test/admin/moderate') {
        return new Response('Service Unavailable', { status: 503 });
      }
      return origFetch(url, init);
    };

    try {
      const response = await worker.fetch(
        new Request('https://moderation-api.divine.video/api/v1/moderate', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer test-service-token',
          },
          body: JSON.stringify({
            sha256: 'abc123',
            action: 'AGE_RESTRICTED',
            reason: 'test age restrict',
            source: 'relay-manager',
          }),
        }),
        env
      );

      expect(response.status).toBe(502);
      const data = await response.json();
      expect(data.success).toBe(false);
      expect(data.blossom_notified).toBe(false);
      expect(data.action).toBe('AGE_RESTRICTED');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('returns 200 when Blossom webhook succeeds for /api/v1/moderate', async () => {
    const kvStore = new Map();
    const env = {
      ALLOW_DEV_ACCESS: 'true',
      SERVICE_API_TOKEN: 'test-service-token',
      BLOSSOM_WEBHOOK_URL: 'https://mock-blossom.test/admin/moderate',
      BLOSSOM_WEBHOOK_SECRET: 'test-webhook-secret',
      BLOSSOM_DB: createDbMock({ moderationResults: new Map() }),
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} },
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (url === 'https://mock-blossom.test/admin/moderate') {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return origFetch(url, init);
    };

    try {
      const response = await worker.fetch(
        new Request('https://moderation-api.divine.video/api/v1/moderate', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer test-service-token',
          },
          body: JSON.stringify({
            sha256: 'abc123',
            action: 'AGE_RESTRICTED',
            reason: 'test',
            source: 'relay-manager',
          }),
        }),
        env
      );

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.blossom_notified).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('accepts DELETE for /api/v1/moderate and skips relay-side enforcement', async () => {
    const sha256 = 'd'.repeat(64);
    const kvStore = new Map();
    const moderationWrites = [];
    let relayFetchCalled = false;
    const env = {
      ALLOW_DEV_ACCESS: 'true',
      SERVICE_API_TOKEN: 'test-service-token',
      BLOSSOM_WEBHOOK_URL: 'https://mock-blossom.test/admin/moderate',
      BLOSSOM_WEBHOOK_SECRET: 'test-webhook-secret',
      FUNNELCAKE_ADMIN_URL: 'https://mock-relay.test',
      BLOSSOM_DB: createDbMock({
        moderationResults: new Map([[sha256, {
          sha256,
          action: 'REVIEW',
          provider: 'hiveai',
          scores: JSON.stringify({}),
          categories: JSON.stringify([]),
          moderated_at: '2026-03-12T00:00:00.000Z',
          reviewed_by: null,
          reviewed_at: null,
          event_id: 'e'.repeat(64)
        }]]),
        moderationWrites
      }),
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} },
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (url === 'https://mock-blossom.test/admin/moderate') {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (typeof url === 'string' && url.startsWith('https://mock-relay.test/')) {
        relayFetchCalled = true;
        throw new Error('relay should not be called for DELETE');
      }
      return origFetch(url, init);
    };

    try {
      const response = await worker.fetch(
        new Request('https://moderation-api.divine.video/api/v1/moderate', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer test-service-token',
          },
          body: JSON.stringify({
            sha256,
            action: 'DELETE',
            reason: 'creator deleted via kind-5',
            source: 'relay-manager',
          }),
        }),
        env
      );

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.success).toBe(true);
      expect(data.action).toBe('DELETE');
      expect(data.blossom_notified).toBe(true);
      expect(data.relay_notified).toBe(false);
      expect(relayFetchCalled).toBe(false);
      expect(moderationWrites).toHaveLength(1);
      expect(moderationWrites[0].bindings[1]).toBe('DELETE');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('returns 502 when Blossom webhook fails for /admin/api/moderate', async () => {
    const sha256 = 'b'.repeat(64);
    const kvStore = new Map();
    const env = {
      ALLOW_DEV_ACCESS: 'true',
      BLOSSOM_WEBHOOK_URL: 'https://mock-blossom.test/admin/moderate',
      BLOSSOM_WEBHOOK_SECRET: 'test-webhook-secret',
      BLOSSOM_DB: createDbMock({
        moderationResults: new Map([[sha256, {
          sha256,
          action: 'REVIEW',
          provider: 'hiveai',
          scores: JSON.stringify({}),
          categories: JSON.stringify([]),
          moderated_at: '2026-03-12T00:00:00.000Z',
          reviewed_by: null,
          reviewed_at: null
        }]])
      }),
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} },
      ...ALLOW_MEDIA_LIFTS,
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (url === 'https://mock-blossom.test/admin/moderate') {
        return new Response('Service Unavailable', { status: 503 });
      }
      return origFetch(url, init);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/moderate/${sha256}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
          body: JSON.stringify({ action: 'AGE_RESTRICTED', reason: 'test age restrict' })
        }),
        env
      );

      expect(response.status).toBe(502);
      const data = await response.json();
      expect(data.success).toBe(false);
      expect(data.blossom_notified).toBe(false);
      expect(data.action).toBe('AGE_RESTRICTED');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('does not delete relay events when Blossom webhook fails for /admin/api/moderate', async () => {
    const sha256 = 'c'.repeat(64);
    const kvStore = new Map();
    let relayAdminCalls = 0;
    let relaySocketConstructed = 0;
    const env = {
      ALLOW_DEV_ACCESS: 'true',
      BLOSSOM_WEBHOOK_URL: 'https://mock-blossom.test/admin/moderate',
      BLOSSOM_WEBHOOK_SECRET: 'test-webhook-secret',
      RELAY_ADMIN_URL: 'https://relay-admin.test',
      BLOSSOM_DB: createDbMock({
        moderationResults: new Map([[sha256, {
          sha256,
          action: 'REVIEW',
          provider: 'hiveai',
          scores: JSON.stringify({}),
          categories: JSON.stringify([]),
          moderated_at: '2026-03-12T00:00:00.000Z',
          reviewed_by: null,
          reviewed_at: null
        }]])
      }),
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} },
    };

    const origFetch = globalThis.fetch;
    const OrigWebSocket = globalThis.WebSocket;
    globalThis.fetch = async (url, init) => {
      if (url === 'https://mock-blossom.test/admin/moderate') {
        return new Response('Service Unavailable', { status: 503 });
      }
      if (typeof url === 'string' && url.startsWith('https://relay-admin.test')) {
        relayAdminCalls += 1;
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return origFetch(url, init);
    };
    globalThis.WebSocket = class {
      constructor() {
        relaySocketConstructed += 1;
      }
      addEventListener() {}
      close() {}
      send() {}
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/moderate/${sha256}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
          body: JSON.stringify({ action: 'PERMANENT_BAN', reason: 'test ban' })
        }),
        env
      );

      expect(response.status).toBe(502);
      expect(relayAdminCalls).toBe(0);
      expect(relaySocketConstructed).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
      globalThis.WebSocket = OrigWebSocket;
    }
  });

  it('warns and surfaces a CF-Access-specific error when relay-admin returns a CF Access 302', async () => {
    const sha256 = 'e'.repeat(64);
    const eventId = 'f'.repeat(64);
    const env = {
      ALLOW_DEV_ACCESS: 'true',
      RELAY_ADMIN_URL: 'https://relay-admin.test',
      // CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET intentionally absent
      BLOSSOM_DB: createDbMock(),
      MODERATION_KV: {
        async get() { return null; },
        async put() {},
        async delete() {},
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} },
    };

    const origFetch = globalThis.fetch;
    const OrigWebSocket = globalThis.WebSocket;
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => { warnings.push(args.join(' ')); };
    globalThis.fetch = async (url) => {
      if (typeof url === 'string' && url.startsWith('https://relay-admin.test')) {
        return new Response('', {
          status: 302,
          headers: {
            location: 'https://divinevideo.cloudflareaccess.com/cdn-cgi/access/login/relay.admin.divine.video?...'
          }
        });
      }
      // Disable Nostr relay lookups
      throw new Error(`unexpected fetch: ${url}`);
    };
    globalThis.WebSocket = class {
      constructor() {}
      addEventListener(event, handler) {
        if (event === 'close') queueMicrotask(handler);
      }
      close() {}
      send() {}
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/event/${eventId}/delete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
          // Omit sha256 to force the direct deleteRelayEventIds([eventId]) path
          // (no Nostr lookup short-circuit). This exercises callRelayAdminAction.
          body: JSON.stringify({ reason: 'test' })
        }),
        env
      );

      expect(response.status).toBe(502);
      const body = await response.json();
      const errStr = String(body.error || '') + ' ' + JSON.stringify(body.relayResult || {});
      expect(errStr).toMatch(/cloudflare access|cloudflareaccess|service token|CF_ACCESS/i);
      // Defensive warning fires whenever secrets are missing at request time
      expect(warnings.some(w => /CF_ACCESS_CLIENT_ID|service token|relay\.admin/i.test(w))).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      globalThis.WebSocket = OrigWebSocket;
      console.warn = origWarn;
    }
  });

  it('returns 502 when Blossom webhook fails for /api/v1/quarantine', async () => {
    const sha256 = 'd'.repeat(64);
    const kvStore = new Map();
    const env = {
      ALLOW_DEV_ACCESS: 'true',
      SERVICE_API_TOKEN: 'test-service-token',
      BLOSSOM_WEBHOOK_URL: 'https://mock-blossom.test/admin/moderate',
      BLOSSOM_WEBHOOK_SECRET: 'test-webhook-secret',
      BLOSSOM_DB: createDbMock({
        moderationResults: new Map([[sha256, {
          sha256,
          action: 'REVIEW',
          provider: 'hiveai',
          scores: JSON.stringify({}),
          categories: JSON.stringify([]),
          moderated_at: '2026-03-12T00:00:00.000Z',
          reviewed_by: null,
          reviewed_at: null
        }]])
      }),
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} },
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (url === 'https://mock-blossom.test/admin/moderate') {
        return new Response('Service Unavailable', { status: 503 });
      }
      return origFetch(url, init);
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation-api.divine.video/api/v1/quarantine/${sha256}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer test-service-token',
          },
          body: JSON.stringify({
            quarantine: true,
            reason: 'test quarantine',
          }),
        }),
        env
      );

      expect(response.status).toBe(502);
      const data = await response.json();
      expect(data.success).toBe(false);
      expect(data.blossom_notified).toBe(false);
      expect(data.action).toBe('QUARANTINE');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('classic vine rollback admin endpoint', () => {
  function createRollbackDb(rowBySha = new Map(), writes = []) {
    return {
      prepare(sql) {
        let bindings = [];

        return {
          bind(...args) {
            bindings = args;
            return this;
          },
          async run() {
            writes.push({ sql, bindings });
            return { success: true };
          },
          async first() {
            if (sql.includes('FROM moderation_results') && sql.includes('WHERE sha256 = ?')) {
              return rowBySha.get(bindings[0]) ?? null;
            }
            return null;
          },
          async all() {
            return { results: [] };
          }
        };
      },
      async batch() {
        return [];
      }
    };
  }

  function createRollbackEnv({ rows = new Map(), kvStore = new Map(), blossomPayloads = [], dbWrites = [] } = {}) {
    return {
      ...ALLOW_MEDIA_LIFTS,
      ALLOW_DEV_ACCESS: 'true',
      SERVICE_API_TOKEN: 'test-service-token',
      BLOSSOM_WEBHOOK_URL: 'https://mock-blossom.test/classic-vines/rollback',
      BLOSSOM_WEBHOOK_SECRET: 'test-webhook-secret',
      BLOSSOM_DB: createRollbackDb(rows, dbWrites),
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} },
      __fetchInterceptor: (url, init) => {
        if (url === 'https://mock-blossom.test/classic-vines/rollback') {
          blossomPayloads.push(JSON.parse(init.body));
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        return null;
      }
    };
  }

  it('previews classic vine rollback candidates without mutating enforcement state', async () => {
    const env = createRollbackEnv({
      rows: new Map([[SHA256, {
        sha256: SHA256,
        action: 'PERMANENT_BAN',
        provider: 'hiveai',
        scores: JSON.stringify({ ai_generated: 0.97 }),
        categories: JSON.stringify(['ai_generated']),
        moderated_at: '2026-03-12T00:00:00.000Z'
      }]])
    });

    const response = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/classic-vines/rollback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
        body: JSON.stringify({
          mode: 'preview',
          source: 'sha-list',
          videos: [{
            sha256: SHA256,
            nostrContext: {
              platform: 'vine',
              sourceUrl: 'https://vine.co/v/abc123',
              publishedAt: 1389756506
            }
          }]
        })
      }),
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      mode: 'preview',
      processed: 1,
      restored: 0,
      skipped: 0,
      failed: 0,
      candidates: [{
        sha256: SHA256,
        would_restore: true,
        reason: 'confirmed-classic-vine'
      }]
    });
  });

  it('restores enforcement for confirmed classic vines without calling moderation providers', async () => {
    const kvStore = new Map([
      [`review:${SHA256}`, JSON.stringify({ action: 'REVIEW' })],
      [`quarantine:${SHA256}`, JSON.stringify({ action: 'QUARANTINE' })],
      [`age-restricted:${SHA256}`, JSON.stringify({ action: 'AGE_RESTRICTED' })],
      [`permanent-ban:${SHA256}`, JSON.stringify({ action: 'PERMANENT_BAN' })],
    ]);
    const blossomPayloads = [];
    const providerRequests = [];
    const env = createRollbackEnv({
      rows: new Map([[SHA256, {
        sha256: SHA256,
        action: 'PERMANENT_BAN',
        provider: 'hiveai',
        scores: JSON.stringify({ ai_generated: 0.97 }),
        categories: JSON.stringify(['ai_generated']),
        moderated_at: '2026-03-12T00:00:00.000Z'
      }]]),
      kvStore,
      blossomPayloads
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const intercepted = env.__fetchInterceptor(url, init);
      if (intercepted) return intercepted;
      providerRequests.push(String(url));
      return new Response('{}', { status: 404 });
    };

    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/classic-vines/rollback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
          body: JSON.stringify({
            mode: 'execute',
            source: 'sha-list',
            videos: [{
              sha256: SHA256,
              nostrContext: {
                platform: 'vine',
                sourceUrl: 'https://vine.co/v/abc123',
                publishedAt: 1389756506
              }
            }]
          })
        }),
        env
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        mode: 'execute',
        processed: 1,
        restored: 1,
        skipped: 0,
        failed: 0,
        candidates: [{
          sha256: SHA256,
          restored: true,
          reason: 'confirmed-classic-vine'
        }]
      });
      expect(blossomPayloads).toHaveLength(1);
      expect(blossomPayloads[0].action).toBe('SAFE');
      expect(providerRequests).toEqual([]);
      expect(kvStore.has(`review:${SHA256}`)).toBe(false);
      expect(kvStore.has(`quarantine:${SHA256}`)).toBe(false);
      expect(kvStore.has(`age-restricted:${SHA256}`)).toBe(false);
      expect(kvStore.has(`permanent-ban:${SHA256}`)).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('returns a cursor for unfinished classic vine rollback batches', async () => {
    const blossomPayloads = [];
    const env = createRollbackEnv({
      rows: new Map([
        [SHA256, {
          sha256: SHA256,
          action: 'PERMANENT_BAN',
          provider: 'hiveai',
          scores: JSON.stringify({ ai_generated: 0.97 }),
          categories: JSON.stringify(['ai_generated']),
          moderated_at: '2026-03-12T00:00:00.000Z'
        }],
        ['b'.repeat(64), {
          sha256: 'b'.repeat(64),
          action: 'PERMANENT_BAN',
          provider: 'hiveai',
          scores: JSON.stringify({ ai_generated: 0.96 }),
          categories: JSON.stringify(['ai_generated']),
          moderated_at: '2026-03-12T00:00:00.000Z'
        }]
      ]),
      blossomPayloads
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const intercepted = env.__fetchInterceptor(url, init);
      if (intercepted) return intercepted;
      return new Response('{}', { status: 404 });
    };

    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/classic-vines/rollback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
          body: JSON.stringify({
            mode: 'execute',
            source: 'sha-list',
            limit: 1,
            videos: [
              {
                sha256: SHA256,
                nostrContext: {
                  platform: 'vine',
                  sourceUrl: 'https://vine.co/v/abc123',
                  publishedAt: 1389756506
                }
              },
              {
                sha256: 'b'.repeat(64),
                nostrContext: {
                  vineHashId: 'second-vine',
                  publishedAt: 1390000000
                }
              }
            ]
          })
        }),
        env
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        mode: 'execute',
        processed: 1,
        restored: 1,
        next_cursor: '1'
      });
      expect(blossomPayloads).toHaveLength(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('treats already-SAFE rows as skipped without rewriting D1', async () => {
    const dbWrites = [];
    const blossomPayloads = [];
    const env = createRollbackEnv({
      rows: new Map([[SHA256, {
        sha256: SHA256,
        action: 'SAFE',
        provider: 'classic-vine-rollback',
        scores: JSON.stringify({}),
        categories: JSON.stringify([]),
        moderated_at: '2026-03-12T00:00:00.000Z'
      }]]),
      blossomPayloads,
      dbWrites
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const intercepted = env.__fetchInterceptor(url, init);
      if (intercepted) return intercepted;
      return new Response('{}', { status: 404 });
    };

    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/classic-vines/rollback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
          body: JSON.stringify({
            mode: 'execute',
            source: 'sha-list',
            videos: [{
              sha256: SHA256,
              nostrContext: {
                platform: 'vine',
                sourceUrl: 'https://vine.co/v/abc123',
                publishedAt: 1389756506
              }
            }]
          })
        }),
        env
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        mode: 'execute',
        processed: 1,
        restored: 0,
        skipped: 1,
        failed: 0,
        candidates: [{
          sha256: SHA256,
          reason: 'already-safe',
          already_safe: true,
          restored: false
        }]
      });
      expect(dbWrites.filter(({ sql }) => sql.includes('INSERT INTO moderation_results'))).toHaveLength(0);
      expect(blossomPayloads).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('reports Blossom failures instead of claiming rollback success', async () => {
    const kvStore = new Map([
      [`permanent-ban:${SHA256}`, JSON.stringify({ action: 'PERMANENT_BAN' })],
    ]);
    const dbWrites = [];
    const env = createRollbackEnv({
      rows: new Map([[SHA256, {
        sha256: SHA256,
        action: 'PERMANENT_BAN',
        provider: 'hiveai',
        scores: JSON.stringify({ ai_generated: 0.97 }),
        categories: JSON.stringify(['ai_generated']),
        moderated_at: '2026-03-12T00:00:00.000Z'
      }]]),
      kvStore,
      dbWrites
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (url === 'https://mock-blossom.test/classic-vines/rollback') {
        return new Response('Service Unavailable', { status: 503 });
      }
      return new Response('{}', { status: 404 });
    };

    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/classic-vines/rollback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
          body: JSON.stringify({
            mode: 'execute',
            source: 'sha-list',
            videos: [{
              sha256: SHA256,
              nostrContext: {
                platform: 'vine',
                sourceUrl: 'https://vine.co/v/abc123',
                publishedAt: 1389756506
              }
            }]
          })
        }),
        env
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        mode: 'execute',
        processed: 1,
        restored: 0,
        skipped: 0,
        failed: 1,
        candidates: [{
          sha256: SHA256,
          reason: 'blossom-notification-failed',
          blossom_notified: false,
          restored: false
        }]
      });
      expect(dbWrites.filter(({ sql }) => sql.includes('INSERT INTO moderation_results'))).toHaveLength(1);
      expect(kvStore.has(`permanent-ban:${SHA256}`)).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('DM exclusion for QUARANTINE via admin moderate', () => {
  it('does not send DM when action is QUARANTINE even with NOSTR_PRIVATE_KEY set', async () => {
    let dmAttempted = false;
    const kvStore = new Map();

    const env = {
      ALLOW_DEV_ACCESS: 'true',
      SERVICE_API_TOKEN: 'test-service-token',
      NOSTR_PRIVATE_KEY: 'deadbeef'.repeat(8),
      BLOSSOM_DB: createDbMock({
        moderationResults: new Map([[SHA256, {
          sha256: SHA256,
          action: 'REVIEW',
          provider: 'hiveai',
          scores: JSON.stringify({ ai_generated: 0.95 }),
          categories: JSON.stringify(['ai_generated']),
          moderated_at: '2026-03-12T00:00:00.000Z',
          reviewed_by: null,
          reviewed_at: null,
          uploaded_by: 'a]'.repeat(32)
        }]])
      }),
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} },
    };

    // Patch sendModerationDM to detect if it's called
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.includes('mock-blossom')) {
        return new Response('{}', { status: 200 });
      }
      // DM sending would attempt relay connections — detect that
      if (typeof url === 'string' && url.startsWith('wss:')) {
        dmAttempted = true;
      }
      return new Response('{}', { status: 200 });
    };

    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/moderate/${SHA256}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
          body: JSON.stringify({ action: 'QUARANTINE', reason: 'test DM exclusion' })
        }),
        env
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.dm_sent).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('attempts DM when action is PERMANENT_BAN with NOSTR_PRIVATE_KEY set', async () => {
    const uploaderPubkey = 'ab'.repeat(32);
    const kvStore = new Map();

    const env = {
      ALLOW_DEV_ACCESS: 'true',
      SERVICE_API_TOKEN: 'test-service-token',
      NOSTR_PRIVATE_KEY: 'deadbeef'.repeat(8),
      DM_RELAY_URLS: LOCAL_DM_RELAY,
      BLOSSOM_DB: createDbMock({
        moderationResults: new Map([[SHA256, {
          sha256: SHA256,
          action: 'REVIEW',
          provider: 'hiveai',
          scores: JSON.stringify({ ai_generated: 0.95 }),
          categories: JSON.stringify(['ai_generated']),
          moderated_at: '2026-03-12T00:00:00.000Z',
          reviewed_by: null,
          reviewed_at: null,
          uploaded_by: uploaderPubkey
        }]])
      }),
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} },
    };

    const origFetch = globalThis.fetch;
    let relay;

    try {
      globalThis.fetch = async () => new Response('{}', { status: 200 });
      // The DM is real (built, gift-wrapped, published), but only to the fake
      // loopback relay: never to a public one.
      relay = installFakeRelay();
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/moderate/${SHA256}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
          body: JSON.stringify({ action: 'PERMANENT_BAN', reason: 'test DM inclusion' })
        }),
        env
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      // The key contrast: QUARANTINE above → dm_sent:false,
      // PERMANENT_BAN here → the DM was sent (to the fake relay).
      expect(body.dm_sent).toBe(true);
      expect(relay.published.map(p => [p.url, p.kind])).toEqual([[LOCAL_DM_RELAY, 1059]]);
    } finally {
      relay?.restore();
      globalThis.fetch = origFetch;
    }
  });
});

describe('RD auto-escalation cron integration', () => {
  // Exercises the real scheduled handler with mocked KV containing
  // a pending RD result and quarantined content. Verifies the full
  // escalation path: KV update, D1 update, Blossom notification.

  it('auto-escalates quarantined content when RD returns likely_ai', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];
    const d1Updates = [];

    // Seed KV: pending RD job + quarantined moderation record
    // pollRealityDefender reads `requestId` from KV (not `jobId`)
    kvStore.set(`rd:${SHA256}`, JSON.stringify({ status: 'pending', requestId: 'rd-req-123' }));
    kvStore.set(`moderation:${SHA256}`, JSON.stringify({
      action: 'QUARANTINE',
      category: 'ai_generated',
      uploadedBy: 'ab'.repeat(32),
    }));
    kvStore.set(`quarantine:${SHA256}`, JSON.stringify({ category: 'ai_generated' }));

    const env = {
      REALITY_DEFENDER_API_KEY: 'fake-rd-key',
      RELAY_POLLING_ENABLED: 'false',
      REPORT_POLLING_ENABLED: 'false',
      BLOSSOM_WEBHOOK_URL: 'https://mock-blossom.test/admin/moderate',
      BLOSSOM_WEBHOOK_SECRET: 'test-secret',
      BLOSSOM_DB: {
        prepare(sql) {
          return {
            bind(...args) {
              if (sql.includes('UPDATE moderation_results')) {
                d1Updates.push({ sql, args });
              }
              return this;
            },
            async run() { return { success: true }; },
            async first() { return null; },
            async all() { return { results: [] }; }
          };
        },
        async batch() { return []; }
      },
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list({ prefix } = {}) {
          const keys = [...kvStore.keys()]
            .filter(k => !prefix || k.startsWith(prefix))
            .map(name => ({ name }));
          return { keys, list_complete: true, cursor: null };
        }
      },
      MODERATION_QUEUE: { async send() {} },
    };

    // Mock fetch: intercept RD API poll and Blossom webhook
    // pollRealityDefender calls: https://api.prd.realitydefender.xyz/api/media/users/{requestId}
    // It maps resultsSummary.status FAKE → verdict 'likely_ai', finalScore (0-100) → score (0-1)
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.includes('realitydefender')) {
        return new Response(JSON.stringify({
          resultsSummary: {
            status: 'FAKE',
            metadata: { finalScore: 92 },
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      // Swallow relay/DM fetch attempts
      return new Response('{}', { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );

      // Verify KV was updated to PERMANENT_BAN
      const moderation = JSON.parse(kvStore.get(`moderation:${SHA256}`));
      expect(moderation.action).toBe('PERMANENT_BAN');
      expect(moderation.reviewedBy).toBe('reality-defender-auto');
      expect(moderation.reason).toContain('Reality Defender confirmed AI-generated');

      // Verify quarantine key deleted, permanent-ban key created
      expect(kvStore.has(`quarantine:${SHA256}`)).toBe(false);
      expect(kvStore.has(`permanent-ban:${SHA256}`)).toBe(true);
      const banData = JSON.parse(kvStore.get(`permanent-ban:${SHA256}`));
      expect(banData.autoEscalated).toBe(true);

      // Verify D1 was updated
      expect(d1Updates).toHaveLength(1);
      expect(d1Updates[0].args[0]).toBe('PERMANENT_BAN');
      expect(d1Updates[0].args[2]).toBe('reality-defender-auto');

      // Verify Blossom was notified with PERMANENT_BAN
      expect(blossomPayloads).toHaveLength(1);
      expect(blossomPayloads[0].action).toBe('PERMANENT_BAN');
      expect(blossomPayloads[0].sha256).toBe(SHA256);

      // Verify rd: entry marked as escalated (prevents retry)
      const rdAfter = JSON.parse(kvStore.get(`rd:${SHA256}`));
      expect(rdAfter.escalated).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('retries escalation when rd: is complete but escalation previously failed', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];

    // Simulate a previous run where RD completed but escalation failed:
    // rd: is complete+likely_ai but NOT escalated, content still quarantined
    kvStore.set(`rd:${SHA256}`, JSON.stringify({
      status: 'complete', verdict: 'likely_ai', score: 0.92, requestId: 'rd-req-retry'
    }));
    kvStore.set(`moderation:${SHA256}`, JSON.stringify({
      action: 'QUARANTINE',
      category: 'ai_generated',
      uploadedBy: 'ab'.repeat(32),
    }));
    kvStore.set(`quarantine:${SHA256}`, JSON.stringify({ category: 'ai_generated' }));

    const env = {
      REALITY_DEFENDER_API_KEY: 'fake-rd-key',
      RELAY_POLLING_ENABLED: 'false',
      REPORT_POLLING_ENABLED: 'false',
      BLOSSOM_WEBHOOK_URL: 'https://mock-blossom.test/admin/moderate',
      BLOSSOM_WEBHOOK_SECRET: 'test-secret',
      BLOSSOM_DB: {
        prepare(sql) {
          return {
            bind(...args) { return this; },
            async run() { return { success: true }; },
            async first() { return null; },
            async all() { return { results: [] }; }
          };
        },
        async batch() { return []; }
      },
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list({ prefix } = {}) {
          const keys = [...kvStore.keys()]
            .filter(k => !prefix || k.startsWith(prefix))
            .map(name => ({ name }));
          return { keys, list_complete: true, cursor: null };
        }
      },
      MODERATION_QUEUE: { async send() {} },
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );

      // Verify escalation happened on retry
      const moderation = JSON.parse(kvStore.get(`moderation:${SHA256}`));
      expect(moderation.action).toBe('PERMANENT_BAN');

      // Verify Blossom was notified
      expect(blossomPayloads).toHaveLength(1);
      expect(blossomPayloads[0].action).toBe('PERMANENT_BAN');

      // Verify rd: now marked as escalated
      const rdAfter = JSON.parse(kvStore.get(`rd:${SHA256}`));
      expect(rdAfter.escalated).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('skips auto-escalation when moderator already changed action from QUARANTINE', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];

    // Seed KV: pending RD job, but moderation already changed to SAFE by moderator
    kvStore.set(`rd:${SHA256}`, JSON.stringify({ status: 'pending', requestId: 'rd-req-456' }));
    kvStore.set(`moderation:${SHA256}`, JSON.stringify({
      action: 'SAFE',
      category: 'ai_generated',
      reviewedBy: 'admin',
    }));

    const env = {
      REALITY_DEFENDER_API_KEY: 'fake-rd-key',
      RELAY_POLLING_ENABLED: 'false',
      REPORT_POLLING_ENABLED: 'false',
      BLOSSOM_WEBHOOK_URL: 'https://mock-blossom.test/admin/moderate',
      BLOSSOM_DB: {
        prepare() {
          return {
            bind() { return this; },
            async run() { return { success: true }; },
            async first() { return null; },
            async all() { return { results: [] }; }
          };
        },
        async batch() { return []; }
      },
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list({ prefix } = {}) {
          const keys = [...kvStore.keys()]
            .filter(k => !prefix || k.startsWith(prefix))
            .map(name => ({ name }));
          return { keys, list_complete: true, cursor: null };
        }
      },
      MODERATION_QUEUE: { async send() {} },
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.includes('realitydefender')) {
        return new Response(JSON.stringify({
          resultsSummary: {
            status: 'FAKE',
            metadata: { finalScore: 95 },
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (typeof url === 'string' && url.includes('mock-blossom')) {
        blossomPayloads.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );

      // Moderation should still be SAFE — human decision preserved
      const moderation = JSON.parse(kvStore.get(`moderation:${SHA256}`));
      expect(moderation.action).toBe('SAFE');

      // Blossom should NOT have been notified (no escalation)
      expect(blossomPayloads).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('does not auto-escalate when RD verdict is authentic', async () => {
    const kvStore = new Map();

    kvStore.set(`rd:${SHA256}`, JSON.stringify({ status: 'pending', requestId: 'rd-req-789' }));
    kvStore.set(`moderation:${SHA256}`, JSON.stringify({
      action: 'QUARANTINE',
      category: 'ai_generated',
    }));

    const env = {
      REALITY_DEFENDER_API_KEY: 'fake-rd-key',
      RELAY_POLLING_ENABLED: 'false',
      REPORT_POLLING_ENABLED: 'false',
      BLOSSOM_DB: {
        prepare() {
          return {
            bind() { return this; },
            async run() { return { success: true }; },
            async first() { return null; },
            async all() { return { results: [] }; }
          };
        },
        async batch() { return []; }
      },
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list({ prefix } = {}) {
          const keys = [...kvStore.keys()]
            .filter(k => !prefix || k.startsWith(prefix))
            .map(name => ({ name }));
          return { keys, list_complete: true, cursor: null };
        }
      },
      MODERATION_QUEUE: { async send() {} },
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (typeof url === 'string' && url.includes('realitydefender')) {
        return new Response(JSON.stringify({
          resultsSummary: {
            status: 'AUTHENTIC',
            metadata: { finalScore: 15 },
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );

      // Should remain QUARANTINE — authentic verdict does not auto-resolve
      const moderation = JSON.parse(kvStore.get(`moderation:${SHA256}`));
      expect(moderation.action).toBe('QUARANTINE');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('Report polling cron integration', () => {
  // A real signed kind-34236 video event. fetchNostrEventById verifies the
  // canonical id + signature (like a real relay target), so the fixture is
  // signed with the uploader's key rather than hand-stamped with a fake id —
  // its .id is the real hash and its pubkey is the uploader.
  function buildSignedTarget(sha256) {
    const uploaderSk = generateSecretKey();
    const uploaderPubkey = getPublicKey(uploaderSk);
    const targetEvent = finalizeEvent({
      kind: 34236,
      created_at: 1778692000,
      tags: [['d', sha256], ['imeta', `x ${sha256}`, 'm video/mp4']],
      content: '',
    }, uploaderSk);
    return { targetEvent, targetEventId: targetEvent.id, uploaderPubkey };
  }

  it('allows admins to read report polling status', async () => {
    const env = createEnv({
      ALLOW_DEV_ACCESS: 'true',
      REPORT_POLLING_ENABLED: 'true',
      MODERATION_KV: {
        async get(key) {
          if (key === 'report-poller:last-poll') {
            return JSON.stringify({
              timestamp: 1778692782,
              lastPollAt: '2026-05-13T17:20:00.000Z',
              totalReports: 3,
              recorded: 2,
              errors: 1,
            });
          }
          if (key === 'report-poller:last-run') {
            return JSON.stringify({
              timestamp: '2026-05-13T17:25:00.000Z',
              totalReports: 3,
              recorded: 2,
              saturated: true,
              safeCheckpoint: null,
            });
          }
          return null;
        },
        async put() {},
        async delete() {},
        async list() { return { keys: [], list_complete: true, cursor: null }; },
      },
    });

    const response = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/report-polling/status', {
        headers: { 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      env,
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      enabled: true,
      timestamp: 1778692782,
      lastPollAt: '2026-05-13T17:20:00.000Z',
      totalReports: 3,
      recorded: 2,
      errors: 1,
      lastRun: {
        timestamp: '2026-05-13T17:25:00.000Z',
        totalReports: 3,
        recorded: 2,
        saturated: true,
        safeCheckpoint: null,
      },
    });
  });

  it('returns method not allowed for POST report polling status requests', async () => {
    const env = createEnv({
      ALLOW_DEV_ACCESS: 'true',
      REPORT_POLLING_ENABLED: 'true',
      MODERATION_KV: {
        async get(key) {
          if (key === 'report-poller:last-poll') {
            return JSON.stringify({
              timestamp: 1778692782,
              lastPollAt: '2026-05-13T17:20:00.000Z',
              totalReports: 3,
              recorded: 2,
              errors: 1,
            });
          }
          return null;
        },
        async put() {},
        async delete() {},
        async list() { return { keys: [], list_complete: true, cursor: null }; },
      },
    });

    const response = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/report-polling/status', {
        method: 'POST',
        headers: { 'cf-access-jwt-assertion': 'test-access-token' },
      }),
      env,
    );

    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET');
    expect(response.headers.get('Content-Type') || '').toContain('application/json');
    await expect(response.json()).resolves.toEqual({
      error: 'Method not allowed',
      allowedMethods: ['GET'],
    });
  });

  it('runs inbound report polling and records kind 1984 reports for review', async () => {
    const reportEventId = '2'.repeat(64);
    const reporterPubkey = '3'.repeat(64);
    const sha256 = '5'.repeat(64);
    const { targetEvent, targetEventId, uploaderPubkey } = buildSignedTarget(sha256);
    const moderationWrites = [];
    const kvStore = new Map();
    const websocketRequests = [];

    const env = createEnv({
      RELAY_POLLING_ENABLED: 'false',
      REPORT_POLLING_ENABLED: 'true',
      REPORT_POLLING_RELAY_URL: 'wss://reports.example.test',
      REPORT_POLLING_LOOKBACK_HOURS: '24',
      REPORT_POLLING_LIMIT: '100',
      TRUSTED_REPORT_CLIENTS: 'diVine,divine-web,divine-mobile',
      BLOSSOM_DB: createDbMock({ moderationWrites }),
      MODERATION_KV: {
        async get(key) {
          return kvStore.get(key) ?? null;
        },
        async put(key, value, options) {
          kvStore.set(key, JSON.stringify({ value, options }));
        },
        async delete(key) {
          kvStore.delete(key);
        },
        async list() {
          return { keys: [], list_complete: true, cursor: null };
        },
      },
    });

    const originalFetch = globalThis.fetch;
    const OriginalWebSocket = globalThis.WebSocket;

    globalThis.fetch = async (url) => {
      if (url === `https://reports.example.test/api/event/${targetEventId}`) {
        return new Response(JSON.stringify(targetEvent), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    };

    globalThis.WebSocket = class {
      constructor(url) {
        this.url = url;
        this.listeners = {};
        setTimeout(() => this.listeners.open?.({}), 0);
      }

      addEventListener(type, listener) {
        this.listeners[type] = listener;
      }

      send(payload) {
        const message = JSON.parse(payload);
        if (message[0] !== 'REQ') {
          return;
        }

        websocketRequests.push({ url: this.url, message });
        const subscriptionId = message[1];
        setTimeout(() => {
          this.listeners.message?.({
            data: JSON.stringify(['EVENT', subscriptionId, {
              id: reportEventId,
              kind: 1984,
              pubkey: reporterPubkey,
              created_at: 1778692782,
              tags: [
                ['e', targetEventId, 'other'],
                ['client', 'diVine'],
                ['l', 'NS-aiGenerated', 'social.nos.ontology'],
              ],
              content: 'Reason: aiGenerated',
              sig: '7'.repeat(128),
            }]),
          });
          this.listeners.message?.({ data: JSON.stringify(['EOSE', subscriptionId]) });
        }, 0);
      }

      close() {
        this.listeners.close?.({});
      }
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} },
      );
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.WebSocket = OriginalWebSocket;
    }

    expect(websocketRequests).toHaveLength(1);
    expect(websocketRequests[0].url).toBe('wss://reports.example.test');
    expect(websocketRequests[0].message[2]).toMatchObject({
      kinds: [1984],
      limit: 100,
    });

    expect(moderationWrites).toHaveLength(1);
    expect(moderationWrites[0].bindings[0]).toBe(sha256);
    expect(moderationWrites[0].bindings[1]).toBe('REVIEW');
    expect(moderationWrites[0].bindings[2]).toBe('user-report');
    expect(moderationWrites[0].bindings[10]).toBe(uploaderPubkey);
    expect(JSON.parse(moderationWrites[0].bindings[5])).toMatchObject({
      source: 'relay-report',
      reportType: 'ai_generated',
      reportEventId,
      targetEventId,
    });

    expect(kvStore.has('report-poller:last-poll')).toBe(true);
    const checkpoint = JSON.parse(JSON.parse(kvStore.get('report-poller:last-poll')).value);
    expect(checkpoint).toMatchObject({
      totalReports: 1,
      recorded: 1,
      alreadyProcessed: 0,
      skipped: 0,
      targetUnavailable: 0,
      errors: 0,
      trigger: 'cron',
    });
    expect(kvStore.has(`report-poller:processed:${reportEventId}`)).toBe(true);
  });

  it('does not advance report checkpoint to now when a target is unavailable', async () => {
    const targetEventId = '1'.repeat(64);
    const reportEventId = '2'.repeat(64);
    const reporterPubkey = '3'.repeat(64);
    const previousCheckpoint = 1778600000;
    const reportCreatedAt = 1778692782;
    const nowSeconds = 1778729000;
    const kvStore = new Map([[
      'report-poller:last-poll',
      JSON.stringify({ timestamp: previousCheckpoint, lastPollAt: '2026-05-12T00:00:00.000Z' }),
    ]]);
    const checkpointWrites = [];

    const env = createEnv({
      RELAY_POLLING_ENABLED: 'false',
      REPORT_POLLING_ENABLED: 'true',
      REPORT_POLLING_RELAY_URL: 'wss://reports.example.test',
      BLOSSOM_DB: createDbMock(),
      MODERATION_KV: {
        async get(key) {
          return kvStore.get(key) ?? null;
        },
        async put(key, value, options) {
          if (key === 'report-poller:last-poll') {
            checkpointWrites.push(JSON.parse(value));
          }
          kvStore.set(key, value);
        },
        async delete(key) {
          kvStore.delete(key);
        },
        async list() {
          return { keys: [], list_complete: true, cursor: null };
        },
      },
    });

    const originalFetch = globalThis.fetch;
    const OriginalWebSocket = globalThis.WebSocket;

    globalThis.fetch = async (url) => {
      if (url === `https://reports.example.test/api/event/${targetEventId}`) {
        return new Response('not found', { status: 404 });
      }
      return new Response('{}', { status: 404 });
    };

    globalThis.WebSocket = class {
      constructor(url) {
        this.url = url;
        this.listeners = {};
        queueMicrotask(() => this.listeners.open?.({}));
      }

      addEventListener(type, listener) {
        this.listeners[type] = listener;
      }

      send(payload) {
        const message = JSON.parse(payload);
        if (message[0] !== 'REQ') {
          return;
        }
        const subscriptionId = message[1];
        queueMicrotask(() => {
          this.listeners.message?.({
            data: JSON.stringify(['EVENT', subscriptionId, {
              id: reportEventId,
              kind: 1984,
              pubkey: reporterPubkey,
              created_at: reportCreatedAt,
              tags: [['e', targetEventId, 'other'], ['client', 'diVine']],
              content: 'Reason: spam',
              sig: '7'.repeat(128),
            }]),
          });
          this.listeners.message?.({ data: JSON.stringify(['EOSE', subscriptionId]) });
        });
      }

      close() {
        this.listeners.close?.({});
      }
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: nowSeconds * 1000 },
        env,
        { waitUntil: () => {} },
      );
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.WebSocket = OriginalWebSocket;
    }

    expect(checkpointWrites).toHaveLength(0);
    expect(JSON.parse(kvStore.get('report-poller:last-poll')).timestamp).toBe(previousCheckpoint);
    expect(kvStore.has(`report-poller:processed:${reportEventId}`)).toBe(false);
  });

  it('advances report checkpoint to terminal report timestamp instead of Date.now', async () => {
    const reportEventId = '2'.repeat(64);
    const reporterPubkey = '3'.repeat(64);
    const sha256 = '5'.repeat(64);
    const { targetEvent, targetEventId, uploaderPubkey } = buildSignedTarget(sha256);
    const reportCreatedAt = 1778692782;
    const nowSeconds = 1778729000;
    const kvStore = new Map();
    const checkpointWrites = [];

    const env = createEnv({
      RELAY_POLLING_ENABLED: 'false',
      REPORT_POLLING_ENABLED: 'true',
      REPORT_POLLING_RELAY_URL: 'wss://reports.example.test',
      BLOSSOM_DB: createDbMock(),
      MODERATION_KV: {
        async get(key) {
          return kvStore.get(key) ?? null;
        },
        async put(key, value, options) {
          if (key === 'report-poller:last-poll') {
            checkpointWrites.push(JSON.parse(value));
          }
          kvStore.set(key, value);
        },
        async delete(key) {
          kvStore.delete(key);
        },
        async list() {
          return { keys: [], list_complete: true, cursor: null };
        },
      },
    });

    const originalFetch = globalThis.fetch;
    const OriginalWebSocket = globalThis.WebSocket;

    globalThis.fetch = async (url) => {
      if (url === `https://reports.example.test/api/event/${targetEventId}`) {
        return new Response(JSON.stringify(targetEvent), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    };

    globalThis.WebSocket = class {
      constructor(url) {
        this.url = url;
        this.listeners = {};
        queueMicrotask(() => this.listeners.open?.({}));
      }

      addEventListener(type, listener) {
        this.listeners[type] = listener;
      }

      send(payload) {
        const message = JSON.parse(payload);
        if (message[0] !== 'REQ') {
          return;
        }
        const subscriptionId = message[1];
        queueMicrotask(() => {
          this.listeners.message?.({
            data: JSON.stringify(['EVENT', subscriptionId, {
              id: reportEventId,
              kind: 1984,
              pubkey: reporterPubkey,
              created_at: reportCreatedAt,
              tags: [
                ['e', targetEventId, 'other'],
                ['client', 'diVine'],
                ['l', 'NS-aiGenerated', 'social.nos.ontology'],
              ],
              content: 'Reason: aiGenerated',
              sig: '7'.repeat(128),
            }]),
          });
          this.listeners.message?.({ data: JSON.stringify(['EOSE', subscriptionId]) });
        });
      }

      close() {
        this.listeners.close?.({});
      }
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: nowSeconds * 1000 },
        env,
        { waitUntil: () => {} },
      );
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.WebSocket = OriginalWebSocket;
    }

    expect(checkpointWrites).toHaveLength(1);
    expect(checkpointWrites[0]).toMatchObject({
      timestamp: reportCreatedAt,
      safeCheckpoint: reportCreatedAt,
      totalReports: 1,
      recorded: 1,
      errors: 0,
      trigger: 'cron',
    });
    expect(checkpointWrites[0].timestamp).not.toBe(nowSeconds);
  });

  it('does not advance report checkpoint when the report page is saturated', async () => {
    const reportEventId = '2'.repeat(64);
    const reporterPubkey = '3'.repeat(64);
    const sha256 = '5'.repeat(64);
    const { targetEvent, targetEventId, uploaderPubkey } = buildSignedTarget(sha256);
    const reportCreatedAt = 1778692782;
    const previousCheckpoint = 1778600000;
    const kvStore = new Map([[
      'report-poller:last-poll',
      JSON.stringify({ timestamp: previousCheckpoint, lastPollAt: '2026-05-12T00:00:00.000Z' }),
    ]]);
    const checkpointWrites = [];
    const lastRunWrites = [];

    const env = createEnv({
      RELAY_POLLING_ENABLED: 'false',
      REPORT_POLLING_ENABLED: 'true',
      REPORT_POLLING_RELAY_URL: 'wss://reports.example.test',
      REPORT_POLLING_LIMIT: '1',
      BLOSSOM_DB: createDbMock(),
      MODERATION_KV: {
        async get(key) {
          return kvStore.get(key) ?? null;
        },
        async put(key, value, options) {
          if (key === 'report-poller:last-poll') {
            checkpointWrites.push(JSON.parse(value));
          }
          if (key === 'report-poller:last-run') {
            lastRunWrites.push(JSON.parse(value));
          }
          kvStore.set(key, value);
        },
        async delete(key) {
          kvStore.delete(key);
        },
        async list() {
          return { keys: [], list_complete: true, cursor: null };
        },
      },
    });

    const originalFetch = globalThis.fetch;
    const OriginalWebSocket = globalThis.WebSocket;

    globalThis.fetch = async (url) => {
      if (url === `https://reports.example.test/api/event/${targetEventId}`) {
        return new Response(JSON.stringify(targetEvent), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    };

    globalThis.WebSocket = class {
      constructor(url) {
        this.url = url;
        this.listeners = {};
        queueMicrotask(() => this.listeners.open?.({}));
      }

      addEventListener(type, listener) {
        this.listeners[type] = listener;
      }

      send(payload) {
        const message = JSON.parse(payload);
        if (message[0] !== 'REQ') {
          return;
        }
        const subscriptionId = message[1];
        queueMicrotask(() => {
          this.listeners.message?.({
            data: JSON.stringify(['EVENT', subscriptionId, {
              id: reportEventId,
              kind: 1984,
              pubkey: reporterPubkey,
              created_at: reportCreatedAt,
              tags: [
                ['e', targetEventId, 'other'],
                ['client', 'diVine'],
                ['l', 'NS-aiGenerated', 'social.nos.ontology'],
              ],
              content: 'Reason: aiGenerated',
              sig: '7'.repeat(128),
            }]),
          });
          this.listeners.message?.({ data: JSON.stringify(['EOSE', subscriptionId]) });
        });
      }

      close() {
        this.listeners.close?.({});
      }
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} },
      );
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.WebSocket = OriginalWebSocket;
    }

    expect(checkpointWrites).toHaveLength(0);
    expect(JSON.parse(kvStore.get('report-poller:last-poll')).timestamp).toBe(previousCheckpoint);
    expect(lastRunWrites).toHaveLength(1);
    expect(lastRunWrites[0]).toMatchObject({
      totalReports: 1,
      recorded: 1,
      saturated: true,
      safeCheckpoint: null,
      trigger: 'cron',
    });
  });

  it('continues report polling from a saturated resume boundary', async () => {
    const previousCheckpoint = 1778600000;
    const resumeUntil = 1778692781;
    const kvStore = new Map([
      ['report-poller:last-poll', JSON.stringify({ timestamp: previousCheckpoint, lastPollAt: '2026-05-12T00:00:00.000Z' })],
      ['report-poller:last-run', JSON.stringify({ saturated: true, safeCheckpoint: null, resumeUntil })],
    ]);
    const websocketRequests = [];

    const env = createEnv({
      RELAY_POLLING_ENABLED: 'false',
      REPORT_POLLING_ENABLED: 'true',
      REPORT_POLLING_RELAY_URL: 'wss://reports.example.test',
      REPORT_POLLING_LIMIT: '50',
      BLOSSOM_DB: createDbMock(),
      MODERATION_KV: {
        async get(key) {
          return kvStore.get(key) ?? null;
        },
        async put(key, value) {
          kvStore.set(key, value);
        },
        async delete(key) {
          kvStore.delete(key);
        },
        async list() {
          return { keys: [], list_complete: true, cursor: null };
        },
      },
    });

    const OriginalWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = class {
      constructor() {
        this.listeners = {};
        queueMicrotask(() => this.listeners.open?.({}));
      }

      addEventListener(type, listener) {
        this.listeners[type] = listener;
      }

      send(payload) {
        const message = JSON.parse(payload);
        if (message[0] !== 'REQ') {
          return;
        }
        websocketRequests.push(message);
        const subscriptionId = message[1];
        queueMicrotask(() => {
          this.listeners.message?.({ data: JSON.stringify(['EOSE', subscriptionId]) });
        });
      }

      close() {
        this.listeners.close?.({});
      }
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} },
      );
    } finally {
      globalThis.WebSocket = OriginalWebSocket;
    }

    expect(websocketRequests).toHaveLength(1);
    expect(websocketRequests[0][2]).toEqual({
      kinds: [1984],
      since: previousCheckpoint,
      until: resumeUntil,
      limit: 50,
    });
  });

  it('clears stale saturated resume boundaries after a successful resume checkpoint', async () => {
    const previousCheckpoint = 1778600000;
    const resumeUntil = 1778692781;
    const reportEventId = '2'.repeat(64);
    const reporterPubkey = '3'.repeat(64);
    const sha256 = '5'.repeat(64);
    const { targetEvent, targetEventId, uploaderPubkey } = buildSignedTarget(sha256);
    const kvStore = new Map([
      ['report-poller:last-poll', JSON.stringify({ timestamp: previousCheckpoint, lastPollAt: '2026-05-12T00:00:00.000Z' })],
      ['report-poller:last-run', JSON.stringify({ saturated: true, safeCheckpoint: null, resumeUntil })],
    ]);
    const lastRunWrites = [];

    const env = createEnv({
      RELAY_POLLING_ENABLED: 'false',
      REPORT_POLLING_ENABLED: 'true',
      REPORT_POLLING_RELAY_URL: 'wss://reports.example.test',
      REPORT_POLLING_LIMIT: '50',
      BLOSSOM_DB: createDbMock(),
      MODERATION_KV: {
        async get(key) {
          return kvStore.get(key) ?? null;
        },
        async put(key, value) {
          if (key === 'report-poller:last-run') {
            lastRunWrites.push(JSON.parse(value));
          }
          kvStore.set(key, value);
        },
        async delete(key) {
          kvStore.delete(key);
        },
        async list() {
          return { keys: [], list_complete: true, cursor: null };
        },
      },
    });

    const originalFetch = globalThis.fetch;
    const OriginalWebSocket = globalThis.WebSocket;

    globalThis.fetch = async (url) => {
      if (url === `https://reports.example.test/api/event/${targetEventId}`) {
        return new Response(JSON.stringify(targetEvent), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    };

    globalThis.WebSocket = class {
      constructor() {
        this.listeners = {};
        queueMicrotask(() => this.listeners.open?.({}));
      }

      addEventListener(type, listener) {
        this.listeners[type] = listener;
      }

      send(payload) {
        const message = JSON.parse(payload);
        if (message[0] !== 'REQ') {
          return;
        }
        const subscriptionId = message[1];
        queueMicrotask(() => {
          this.listeners.message?.({
            data: JSON.stringify(['EVENT', subscriptionId, {
              id: reportEventId,
              kind: 1984,
              pubkey: reporterPubkey,
              created_at: 1778692780,
              tags: [['e', targetEventId, 'nudity'], ['client', 'diVine']],
              content: '',
              sig: '7'.repeat(128),
            }]),
          });
          this.listeners.message?.({ data: JSON.stringify(['EOSE', subscriptionId]) });
        });
      }

      close() {
        this.listeners.close?.({});
      }
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} },
      );
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.WebSocket = OriginalWebSocket;
    }

    expect(JSON.parse(kvStore.get('report-poller:last-poll'))).toMatchObject({
      timestamp: 1778692780,
      saturated: false,
      resumeUntil: null,
    });
    expect(lastRunWrites).toHaveLength(1);
    expect(lastRunWrites[0]).toMatchObject({
      safeCheckpoint: 1778692780,
      saturated: false,
      resumeUntil: null,
    });
  });

  it('advances report checkpoint when bounded drain resolves saturation', async () => {
    const reporterPubkey = '3'.repeat(64);
    const sha256 = '5'.repeat(64);
    const { targetEvent, targetEventId, uploaderPubkey } = buildSignedTarget(sha256);
    const kvStore = new Map();
    const checkpointWrites = [];
    const websocketRequests = [];

    const env = createEnv({
      RELAY_POLLING_ENABLED: 'false',
      REPORT_POLLING_ENABLED: 'true',
      REPORT_POLLING_RELAY_URL: 'wss://reports.example.test',
      REPORT_POLLING_LIMIT: '3',
      REPORT_POLLING_MAX_PAGES: '5',
      BLOSSOM_DB: createDbMock(),
      MODERATION_KV: {
        async get(key) {
          return kvStore.get(key) ?? null;
        },
        async put(key, value, options) {
          if (key === 'report-poller:last-poll') {
            checkpointWrites.push(JSON.parse(value));
          }
          kvStore.set(key, value);
        },
        async delete(key) {
          kvStore.delete(key);
        },
        async list() {
          return { keys: [], list_complete: true, cursor: null };
        },
      },
    });

    const originalFetch = globalThis.fetch;
    const OriginalWebSocket = globalThis.WebSocket;

    globalThis.fetch = async (url) => {
      if (url === `https://reports.example.test/api/event/${targetEventId}`) {
        return new Response(JSON.stringify(targetEvent), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    };

    globalThis.WebSocket = class {
      constructor(url) {
        this.url = url;
        this.listeners = {};
        queueMicrotask(() => this.listeners.open?.({}));
      }

      addEventListener(type, listener) {
        this.listeners[type] = listener;
      }

      send(payload) {
        const message = JSON.parse(payload);
        if (message[0] !== 'REQ') {
          return;
        }

        const filter = message[2];
        websocketRequests.push({ url: this.url, filter });
        const subscriptionId = message[1];
        const reports = filter.until === 1778692783
          ? [
            {
              id: 'c'.repeat(64),
              kind: 1984,
              pubkey: reporterPubkey,
              created_at: 1778692783,
              tags: [['e', targetEventId, 'other'], ['client', 'diVine']],
              content: 'Reason: spam',
              sig: '7'.repeat(128),
            },
            {
              id: 'd'.repeat(64),
              kind: 1984,
              pubkey: reporterPubkey,
              created_at: 1778692783,
              tags: [['e', targetEventId, 'other'], ['client', 'diVine']],
              content: 'Reason: spam',
              sig: '7'.repeat(128),
            },
          ]
          : [
            {
              id: 'a'.repeat(64),
              kind: 1984,
              pubkey: reporterPubkey,
              created_at: 1778692785,
              tags: [['e', targetEventId, 'other'], ['client', 'diVine']],
              content: 'Reason: spam',
              sig: '7'.repeat(128),
            },
            {
              id: 'b'.repeat(64),
              kind: 1984,
              pubkey: reporterPubkey,
              created_at: 1778692783,
              tags: [['e', targetEventId, 'other'], ['client', 'diVine']],
              content: 'Reason: spam',
              sig: '7'.repeat(128),
            },
            {
              id: 'c'.repeat(64),
              kind: 1984,
              pubkey: reporterPubkey,
              created_at: 1778692783,
              tags: [['e', targetEventId, 'other'], ['client', 'diVine']],
              content: 'Reason: spam',
              sig: '7'.repeat(128),
            },
          ];

        queueMicrotask(() => {
          for (const report of reports) {
            this.listeners.message?.({
              data: JSON.stringify(['EVENT', subscriptionId, report]),
            });
          }
          this.listeners.message?.({ data: JSON.stringify(['EOSE', subscriptionId]) });
        });
      }

      close() {
        this.listeners.close?.({});
      }
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} },
      );
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.WebSocket = OriginalWebSocket;
    }

    expect(websocketRequests).toEqual([
      {
        url: 'wss://reports.example.test',
        filter: expect.objectContaining({ kinds: [1984], limit: 3 }),
      },
      {
        url: 'wss://reports.example.test',
        filter: expect.objectContaining({ kinds: [1984], limit: 3, until: 1778692783 }),
      },
    ]);
    expect(checkpointWrites).toHaveLength(1);
    expect(checkpointWrites[0]).toMatchObject({
      timestamp: 1778692785,
      totalReports: 4,
      recorded: 4,
      saturated: false,
      safeCheckpoint: 1778692785,
      trigger: 'cron',
    });
  });
});

describe('Transcript reprocess cron integration', () => {
  function createTranscriptReprocessEnv({ moderationRow, kvStore, blossomPayloads, envOverrides = {} }) {
    return {
      CDN_DOMAIN: 'media.divine.video',
      BLOSSOM_WEBHOOK_URL: 'https://mock-blossom.test/admin/moderate',
      TRANSCRIPT_REPROCESS_MAX_AGE_DAYS: '7',
      RELAY_POLLING_ENABLED: 'false',
      REPORT_POLLING_ENABLED: 'false',
      BLOSSOM_DB: {
        prepare(sql) {
          let bindings = [];
          return {
            bind(...args) {
              bindings = args;
              return this;
            },
            async run() {
              const manualReviewLocked = sql.includes('reviewed_by IS NULL') && moderationRow.reviewed_by;
              if (manualReviewLocked) {
                return { success: true, meta: { changes: 0 } };
              }

              if (sql.includes('SET transcript_last_checked_at = ?') && !sql.includes('SET action = ?')) {
                moderationRow.transcript_last_checked_at = bindings[0];
                return { success: true, meta: { changes: 1 } };
              }

              if (sql.includes('transcript_pending = 0') && sql.includes('SET action = ?')) {
                moderationRow.action = bindings[0];
                moderationRow.scores = bindings[1];
                moderationRow.categories = bindings[2];
                moderationRow.transcript_pending = 0;
                moderationRow.transcript_last_checked_at = bindings[3];
                moderationRow.transcript_resolved_at = bindings[4];
                return { success: true, meta: { changes: 1 } };
              }

              if (sql.includes('transcript_pending = 0')) {
                moderationRow.transcript_pending = 0;
                moderationRow.transcript_last_checked_at = bindings[0];
                moderationRow.transcript_resolved_at = bindings[1];
                return { success: true, meta: { changes: 1 } };
              }

              return { success: true, meta: { changes: 1 } };
            },
            async first() {
              return null;
            },
            async all() {
              if (sql.includes('WHERE transcript_pending = 1')) {
                return { results: moderationRow.transcript_pending === 1 ? [{ ...moderationRow }] : [] };
              }
              return { results: [] };
            }
          };
        },
        async batch() {
          return [];
        }
      },
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list({ prefix } = {}) {
          const keys = [...kvStore.keys()]
            .filter((key) => !prefix || key.startsWith(prefix))
            .map((name) => ({ name }));
          return { keys, list_complete: true, cursor: null };
        }
      },
      MODERATION_QUEUE: { async send() {} },
      __blossomPayloads: blossomPayloads,
      ...envOverrides
    };
  }

  function isoDaysAgo(days) {
    return new Date(Date.now() - (days * 24 * 60 * 60 * 1000)).toISOString();
  }

  it('abandons stale transcript pending rows after configured max age', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];
    const moderationRow = {
      sha256: SHA256,
      action: 'SAFE',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.05, violence: 0.01, ai_generated: 0.01 }),
      categories: JSON.stringify([]),
      raw_response: JSON.stringify({}),
      moderated_at: isoDaysAgo(10),
      transcript_pending_since: isoDaysAgo(10),
      uploaded_by: null,
      title: null,
      published_at: null,
      content_url: `https://media.divine.video/${SHA256}`,
      transcript_pending: 1,
      transcript_last_checked_at: null,
      transcript_resolved_at: null
    };
    kvStore.set(`moderation:${SHA256}`, JSON.stringify({ sha256: SHA256, action: 'SAFE', reason: null }));
    const env = createTranscriptReprocessEnv({
      moderationRow,
      kvStore,
      blossomPayloads,
      envOverrides: { TRANSCRIPT_REPROCESS_MAX_AGE_DAYS: '5' }
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.endsWith(`/${SHA256}.vtt`)) {
        return {
          ok: true,
          status: 202,
          headers: { get(name) { return name === 'Retry-After' ? '30' : null; } },
          json: async () => ({ status: 'processing' })
        };
      }
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );

      expect(moderationRow.transcript_pending).toBe(0);
      expect(moderationRow.action).toBe('SAFE');
      expect(moderationRow.transcript_resolved_at).toBeTruthy();
      expect(blossomPayloads).toHaveLength(0);

      const moderationPayload = JSON.parse(kvStore.get(`moderation:${SHA256}`));
      expect(moderationPayload.transcriptPending).toBe(false);
      expect(moderationPayload.transcriptResolvedAt).toBeTruthy();
      expect(moderationPayload.transcriptResolutionReason).toBe('max_age_abandoned');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('keeps transcript pending rows pending while VTT is still 202', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];
    const moderationRow = {
      sha256: SHA256,
      action: 'SAFE',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.05, violence: 0.01, ai_generated: 0.01 }),
      categories: JSON.stringify([]),
      raw_response: JSON.stringify({}),
      moderated_at: isoDaysAgo(2),
      transcript_pending_since: isoDaysAgo(2),
      uploaded_by: null,
      title: null,
      published_at: null,
      content_url: `https://media.divine.video/${SHA256}`,
      transcript_pending: 1,
      transcript_last_checked_at: null,
      transcript_resolved_at: null
    };
    const env = createTranscriptReprocessEnv({ moderationRow, kvStore, blossomPayloads });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.endsWith(`/${SHA256}.vtt`)) {
        return {
          ok: true,
          status: 202,
          headers: { get(name) { return name === 'Retry-After' ? '30' : null; } },
          json: async () => ({ status: 'processing' })
        };
      }
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );

      expect(moderationRow.transcript_pending).toBe(1);
      expect(moderationRow.transcript_last_checked_at).toBeTruthy();
      expect(moderationRow.transcript_resolved_at).toBeNull();
      expect(blossomPayloads).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('uses default 7-day max age when env var is not set', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];
    const moderationRow = {
      sha256: SHA256,
      action: 'SAFE',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.05, violence: 0.01, ai_generated: 0.01 }),
      categories: JSON.stringify([]),
      raw_response: JSON.stringify({}),
      moderated_at: isoDaysAgo(8),
      transcript_pending_since: isoDaysAgo(8),
      uploaded_by: null,
      title: null,
      published_at: null,
      content_url: `https://media.divine.video/${SHA256}`,
      transcript_pending: 1,
      transcript_last_checked_at: null,
      transcript_resolved_at: null
    };
    kvStore.set(`moderation:${SHA256}`, JSON.stringify({ sha256: SHA256, action: 'SAFE' }));
    const env = createTranscriptReprocessEnv({
      moderationRow,
      kvStore,
      blossomPayloads,
      envOverrides: { TRANSCRIPT_REPROCESS_MAX_AGE_DAYS: undefined }
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.endsWith(`/${SHA256}.vtt`)) {
        return {
          ok: true,
          status: 202,
          headers: { get(name) { return name === 'Retry-After' ? '30' : null; } },
          json: async () => ({ status: 'processing' })
        };
      }
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );
      expect(moderationRow.transcript_pending).toBe(0);
      expect(moderationRow.transcript_resolved_at).toBeTruthy();
      expect(blossomPayloads).toHaveLength(0);
      const moderationPayload = JSON.parse(kvStore.get(`moderation:${SHA256}`));
      expect(moderationPayload.transcriptResolutionReason).toBe('max_age_abandoned');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('falls back to moderated_at when transcript_pending_since is missing', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];
    const moderationRow = {
      sha256: SHA256,
      action: 'SAFE',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.05, violence: 0.01, ai_generated: 0.01 }),
      categories: JSON.stringify([]),
      raw_response: JSON.stringify({}),
      moderated_at: isoDaysAgo(9),
      transcript_pending_since: null,
      uploaded_by: null,
      title: null,
      published_at: null,
      content_url: `https://media.divine.video/${SHA256}`,
      transcript_pending: 1,
      transcript_last_checked_at: null,
      transcript_resolved_at: null
    };
    kvStore.set(`moderation:${SHA256}`, JSON.stringify({ sha256: SHA256, action: 'SAFE' }));
    const env = createTranscriptReprocessEnv({ moderationRow, kvStore, blossomPayloads });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.endsWith(`/${SHA256}.vtt`)) {
        return {
          ok: true,
          status: 202,
          headers: { get(name) { return name === 'Retry-After' ? '30' : null; } },
          json: async () => ({ status: 'processing' })
        };
      }
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );

      expect(moderationRow.transcript_pending).toBe(0);
      expect(moderationRow.transcript_resolved_at).toBeTruthy();
      const moderationPayload = JSON.parse(kvStore.get(`moderation:${SHA256}`));
      expect(moderationPayload.transcriptResolutionReason).toBe('max_age_abandoned');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('keeps transcript pending rows pending when transcript fetch returns 500', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];
    const moderationRow = {
      sha256: SHA256,
      action: 'SAFE',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.05, violence: 0.01, ai_generated: 0.01 }),
      categories: JSON.stringify([]),
      raw_response: JSON.stringify({}),
      uploaded_by: null,
      title: null,
      published_at: null,
      content_url: `https://media.divine.video/${SHA256}`,
      transcript_pending: 1,
      transcript_last_checked_at: null,
      transcript_resolved_at: null
    };
    const env = createTranscriptReprocessEnv({ moderationRow, kvStore, blossomPayloads });

    const origFetch = globalThis.fetch;
    let transcriptFetchCount = 0;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.endsWith(`/${SHA256}.vtt`)) {
        transcriptFetchCount++;
        return new Response('upstream error', { status: 500 });
      }
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() + 5 * 60 * 1000 },
        env,
        { waitUntil: () => {} }
      );

      expect(transcriptFetchCount).toBe(2);
      expect(moderationRow.transcript_pending).toBe(1);
      expect(moderationRow.transcript_last_checked_at).toBeNull();
      expect(moderationRow.transcript_resolved_at).toBeNull();
      expect(blossomPayloads).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('keeps transcript pending rows pending when transcript fetch throws', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];
    const moderationRow = {
      sha256: SHA256,
      action: 'SAFE',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.05, violence: 0.01, ai_generated: 0.01 }),
      categories: JSON.stringify([]),
      raw_response: JSON.stringify({}),
      uploaded_by: null,
      title: null,
      published_at: null,
      content_url: `https://media.divine.video/${SHA256}`,
      transcript_pending: 1,
      transcript_last_checked_at: null,
      transcript_resolved_at: null
    };
    const env = createTranscriptReprocessEnv({ moderationRow, kvStore, blossomPayloads });

    const origFetch = globalThis.fetch;
    let transcriptFetchCount = 0;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.endsWith(`/${SHA256}.vtt`)) {
        transcriptFetchCount++;
        throw new Error('network timeout');
      }
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() + 5 * 60 * 1000 },
        env,
        { waitUntil: () => {} }
      );

      expect(transcriptFetchCount).toBe(2);
      expect(moderationRow.transcript_pending).toBe(1);
      expect(moderationRow.transcript_last_checked_at).toBeNull();
      expect(moderationRow.transcript_resolved_at).toBeNull();
      expect(blossomPayloads).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('resolves pending transcript rows without notifications when action stays unchanged', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];
    const moderationRow = {
      sha256: SHA256,
      action: 'SAFE',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.05, violence: 0.01, ai_generated: 0.01 }),
      categories: JSON.stringify([]),
      raw_response: JSON.stringify({}),
      uploaded_by: null,
      title: null,
      published_at: null,
      content_url: `https://media.divine.video/${SHA256}`,
      transcript_pending: 1,
      transcript_last_checked_at: null,
      transcript_resolved_at: null
    };
    const env = createTranscriptReprocessEnv({ moderationRow, kvStore, blossomPayloads });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.endsWith(`/${SHA256}.vtt`)) {
        return new Response(
          'WEBVTT\n\n00:00.000 --> 00:01.000\nhello friends and welcome',
          { status: 200, headers: { 'Content-Type': 'text/vtt' } }
        );
      }
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );

      expect(moderationRow.transcript_pending).toBe(0);
      expect(moderationRow.action).toBe('SAFE');
      expect(moderationRow.transcript_resolved_at).toBeTruthy();
      expect(blossomPayloads).toHaveLength(0);

      const classifierData = JSON.parse(kvStore.get(`classifier:${SHA256}`));
      expect(classifierData.text_scores).toBeTruthy();
      expect(classifierData.topicProfile).toBeTruthy();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('notifies downstream when transcript reprocess changes action', async () => {
    const kvStore = new Map();
    const persistedFlaggedFrames = [
      {
        position: 3,
        timestamp: 1.5,
        scores: { violence: 0.84 },
        source: 'moderation'
      }
    ];
    kvStore.set(`classifier:${SHA256}`, JSON.stringify({
      sha256: SHA256,
      provider: 'hiveai',
      moderatedAt: '2026-04-20T00:00:00.000Z',
      rawClassifierData: null,
      sceneClassification: null,
      flaggedFrames: persistedFlaggedFrames
    }));
    kvStore.set(`moderation:${SHA256}`, JSON.stringify({
      sha256: SHA256,
      flaggedFrames: persistedFlaggedFrames
    }));
    const blossomPayloads = [];
    const moderationRow = {
      sha256: SHA256,
      action: 'SAFE',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.05, violence: 0.01, ai_generated: 0.01 }),
      categories: JSON.stringify([]),
      raw_response: JSON.stringify({}),
      uploaded_by: null,
      title: null,
      published_at: null,
      content_url: `https://media.divine.video/${SHA256}`,
      transcript_pending: 1,
      transcript_last_checked_at: null,
      transcript_resolved_at: null
    };
    const env = createTranscriptReprocessEnv({ moderationRow, kvStore, blossomPayloads });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.endsWith(`/${SHA256}.vtt`)) {
        return new Response(
          'WEBVTT\n\n00:00.000 --> 00:01.000\ni will kill you now',
          { status: 200, headers: { 'Content-Type': 'text/vtt' } }
        );
      }
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );

      expect(moderationRow.transcript_pending).toBe(0);
      expect(moderationRow.action).toBe('PERMANENT_BAN');
      expect(JSON.parse(moderationRow.categories)).toEqual(['threats']);
      expect(blossomPayloads).toHaveLength(1);
      expect(blossomPayloads[0]).toMatchObject({
        sha256: SHA256,
        action: 'PERMANENT_BAN'
      });
      expect(kvStore.has(`permanent-ban:${SHA256}`)).toBe(true);
      const classifierData = JSON.parse(kvStore.get(`classifier:${SHA256}`));
      expect(classifierData.flaggedFrames).toEqual(persistedFlaggedFrames);
      expect(classifierData.flaggedFrames).not.toEqual([]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('replaces stale stored categories with transcript classification categories', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];
    const moderationRow = {
      sha256: SHA256,
      action: 'SAFE',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.05, violence: 0.01, ai_generated: 0.01 }),
      categories: JSON.stringify(['nudity']),
      raw_response: JSON.stringify({}),
      uploaded_by: null,
      title: null,
      published_at: null,
      content_url: `https://media.divine.video/${SHA256}`,
      transcript_pending: 1,
      transcript_last_checked_at: null,
      transcript_resolved_at: null
    };
    const env = createTranscriptReprocessEnv({ moderationRow, kvStore, blossomPayloads });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.endsWith(`/${SHA256}.vtt`)) {
        return new Response(
          'WEBVTT\n\n00:00.000 --> 00:01.000\ni will kill you now',
          { status: 200, headers: { 'Content-Type': 'text/vtt' } }
        );
      }
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );

      expect(moderationRow.action).toBe('PERMANENT_BAN');
      expect(JSON.parse(moderationRow.categories)).toEqual(['threats']);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('skips duplicate downstream notification when transition was already notified', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];
    const moderationRow = {
      sha256: SHA256,
      action: 'SAFE',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.05, violence: 0.01, ai_generated: 0.01 }),
      categories: JSON.stringify([]),
      raw_response: JSON.stringify({}),
      uploaded_by: null,
      title: null,
      published_at: null,
      content_url: `https://media.divine.video/${SHA256}`,
      transcript_pending: 1,
      transcript_last_checked_at: null,
      transcript_resolved_at: null
    };
    kvStore.set(`transcript-reprocess-notified:${SHA256}:SAFE:PERMANENT_BAN`, '2026-04-23T00:00:00.000Z');
    const env = createTranscriptReprocessEnv({ moderationRow, kvStore, blossomPayloads });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.endsWith(`/${SHA256}.vtt`)) {
        return new Response(
          'WEBVTT\n\n00:00.000 --> 00:01.000\ni will kill you now',
          { status: 200, headers: { 'Content-Type': 'text/vtt' } }
        );
      }
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );

      expect(moderationRow.transcript_pending).toBe(0);
      expect(moderationRow.action).toBe('PERMANENT_BAN');
      expect(blossomPayloads).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('still reprocesses transcripts when relay polling is disabled', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];
    const moderationRow = {
      sha256: SHA256,
      action: 'SAFE',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.05, violence: 0.01, ai_generated: 0.01 }),
      categories: JSON.stringify([]),
      raw_response: JSON.stringify({}),
      uploaded_by: null,
      title: null,
      published_at: null,
      content_url: `https://media.divine.video/${SHA256}`,
      transcript_pending: 1,
      transcript_last_checked_at: null,
      transcript_resolved_at: null
    };
    const env = createTranscriptReprocessEnv({ moderationRow, kvStore, blossomPayloads });
    env.RELAY_POLLING_ENABLED = 'false';

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.endsWith(`/${SHA256}.vtt`)) {
        return new Response(
          'WEBVTT\n\n00:00.000 --> 00:01.000\ni will kill you now',
          { status: 200, headers: { 'Content-Type': 'text/vtt' } }
        );
      }
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );

      expect(moderationRow.transcript_pending).toBe(0);
      expect(moderationRow.action).toBe('PERMANENT_BAN');
      expect(blossomPayloads).toHaveLength(1);
      expect(blossomPayloads[0]).toMatchObject({
        sha256: SHA256,
        action: 'PERMANENT_BAN'
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('does not re-notify after a transcript row is already resolved', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];
    const moderationRow = {
      sha256: SHA256,
      action: 'SAFE',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.05, violence: 0.01, ai_generated: 0.01 }),
      categories: JSON.stringify([]),
      raw_response: JSON.stringify({}),
      uploaded_by: null,
      title: null,
      published_at: null,
      content_url: `https://media.divine.video/${SHA256}`,
      transcript_pending: 1,
      transcript_last_checked_at: null,
      transcript_resolved_at: null
    };
    const env = createTranscriptReprocessEnv({ moderationRow, kvStore, blossomPayloads });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.endsWith(`/${SHA256}.vtt`)) {
        return new Response(
          'WEBVTT\n\n00:00.000 --> 00:01.000\ni will kill you now',
          { status: 200, headers: { 'Content-Type': 'text/vtt' } }
        );
      }
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );

      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() + 5 * 60 * 1000 },
        env,
        { waitUntil: () => {} }
      );

      expect(moderationRow.transcript_pending).toBe(0);
      expect(blossomPayloads).toHaveLength(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('does not override rows already manually reviewed', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];
    const moderationRow = {
      sha256: SHA256,
      action: 'QUARANTINE',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.05, violence: 0.01, ai_generated: 0.01 }),
      categories: JSON.stringify([]),
      raw_response: JSON.stringify({}),
      uploaded_by: null,
      title: null,
      published_at: null,
      content_url: `https://media.divine.video/${SHA256}`,
      reviewed_by: 'admin',
      reviewed_at: '2026-04-22T10:00:00.000Z',
      transcript_pending: 1,
      transcript_last_checked_at: null,
      transcript_resolved_at: null
    };
    const env = createTranscriptReprocessEnv({ moderationRow, kvStore, blossomPayloads });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.endsWith(`/${SHA256}.vtt`)) {
        return new Response(
          'WEBVTT\n\n00:00.000 --> 00:01.000\ni will kill you now',
          { status: 200, headers: { 'Content-Type': 'text/vtt' } }
        );
      }
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );

      expect(moderationRow.action).toBe('QUARANTINE');
      expect(moderationRow.transcript_pending).toBe(1);
      expect(moderationRow.transcript_resolved_at).toBeNull();
      expect(blossomPayloads).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('keeps stale pending row untouched when manually reviewed', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];
    const moderationRow = {
      sha256: SHA256,
      action: 'QUARANTINE',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.05, violence: 0.01, ai_generated: 0.01 }),
      categories: JSON.stringify([]),
      raw_response: JSON.stringify({}),
      moderated_at: isoDaysAgo(10),
      transcript_pending_since: isoDaysAgo(10),
      uploaded_by: null,
      title: null,
      published_at: null,
      content_url: `https://media.divine.video/${SHA256}`,
      reviewed_by: 'admin',
      reviewed_at: '2026-04-22T10:00:00.000Z',
      transcript_pending: 1,
      transcript_last_checked_at: null,
      transcript_resolved_at: null
    };
    kvStore.set(`moderation:${SHA256}`, JSON.stringify({ sha256: SHA256, action: 'QUARANTINE' }));
    const env = createTranscriptReprocessEnv({
      moderationRow,
      kvStore,
      blossomPayloads,
      envOverrides: { TRANSCRIPT_REPROCESS_MAX_AGE_DAYS: '5' }
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.endsWith(`/${SHA256}.vtt`)) {
        return {
          ok: true,
          status: 202,
          headers: { get(name) { return name === 'Retry-After' ? '30' : null; } },
          json: async () => ({ status: 'processing' })
        };
      }
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );

      expect(moderationRow.action).toBe('QUARANTINE');
      expect(moderationRow.transcript_pending).toBe(1);
      expect(moderationRow.transcript_resolved_at).toBeNull();
      const moderationPayload = JSON.parse(kvStore.get(`moderation:${SHA256}`));
      expect(moderationPayload.transcriptResolutionReason).toBeUndefined();
      expect(blossomPayloads).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('warns when stored action is invalid and normalized to SAFE', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];
    const moderationRow = {
      sha256: SHA256,
      action: 'UNKNOWN_ACTION',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.05, violence: 0.01, ai_generated: 0.01 }),
      categories: JSON.stringify([]),
      raw_response: JSON.stringify({}),
      uploaded_by: null,
      title: null,
      published_at: null,
      content_url: `https://media.divine.video/${SHA256}`,
      transcript_pending: 1,
      transcript_last_checked_at: null,
      transcript_resolved_at: null
    };
    const env = createTranscriptReprocessEnv({ moderationRow, kvStore, blossomPayloads });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.endsWith(`/${SHA256}.vtt`)) {
        return new Response(
          'WEBVTT\n\n00:00.000 --> 00:01.000\nhello friends and welcome',
          { status: 200, headers: { 'Content-Type': 'text/vtt' } }
        );
      }
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );

      expect(moderationRow.transcript_pending).toBe(0);
      expect(moderationRow.action).toBe('SAFE');

      const normalizedWarnings = warnSpy.mock.calls
        .map(([message]) => message)
        .filter((message) => typeof message === 'string' && message.includes('normalized unknown moderation action to SAFE'));
      expect(normalizedWarnings).toHaveLength(1);
      expect(normalizedWarnings[0]).toContain(SHA256);
      expect(normalizedWarnings[0]).toContain('UNKNOWN_ACTION');
    } finally {
      globalThis.fetch = origFetch;
      warnSpy.mockRestore();
    }
  });

  it('does not warn for valid stored transcript reprocess actions', async () => {
    const kvStore = new Map();
    const blossomPayloads = [];
    const moderationRow = {
      sha256: SHA256,
      action: 'SAFE',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.05, violence: 0.01, ai_generated: 0.01 }),
      categories: JSON.stringify([]),
      raw_response: JSON.stringify({}),
      uploaded_by: null,
      title: null,
      published_at: null,
      content_url: `https://media.divine.video/${SHA256}`,
      transcript_pending: 1,
      transcript_last_checked_at: null,
      transcript_resolved_at: null
    };
    const env = createTranscriptReprocessEnv({ moderationRow, kvStore, blossomPayloads });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.endsWith(`/${SHA256}.vtt`)) {
        return new Response(
          'WEBVTT\n\n00:00.000 --> 00:01.000\nhello friends and welcome',
          { status: 200, headers: { 'Content-Type': 'text/vtt' } }
        );
      }
      if (url === env.BLOSSOM_WEBHOOK_URL) {
        blossomPayloads.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      await worker.scheduled(
        { cron: '*/5 * * * *', scheduledTime: Date.now() },
        env,
        { waitUntil: () => {} }
      );

      const normalizedWarnings = warnSpy.mock.calls
        .map(([message]) => message)
        .filter((message) => typeof message === 'string' && message.includes('normalized unknown moderation action to SAFE'));
      expect(normalizedWarnings).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
      warnSpy.mockRestore();
    }
  });
});

describe('POST /admin/api/moderate/:sha256', () => {
  it('rejects unauthenticated requests', async () => {
    const sha = 'f'.repeat(64);
    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/moderate/${sha}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'SAFE', reason: 'test' })
      }),
      createEnv({ ALLOW_DEV_ACCESS: 'false' })
    );

    expect(response.status).toBe(401);
  });

  it('rejects invalid action', async () => {
    const sha = 'e'.repeat(64);
    const kvStore = new Map();
    const env = createEnv({
      ALLOW_DEV_ACCESS: 'true',
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      }
    });

    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/moderate/${sha}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
        body: JSON.stringify({ action: 'INVALID_ACTION', reason: 'test' })
      }),
      env
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toContain('Invalid action');
  });

  it('creates manual override for new sha256', async () => {
    const sha = 'd'.repeat(64);
    const kvStore = new Map();
    const env = createEnv({
      ALLOW_DEV_ACCESS: 'true',
      ...ALLOW_MEDIA_LIFTS,
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      }
    });

    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/moderate/${sha}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
        body: JSON.stringify({ action: 'SAFE', reason: 'Looks fine' })
      }),
      env
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.action).toBe('SAFE');
  });

  it('clears transcript pending state on manual override upsert', async () => {
    const sha = 'b'.repeat(64);
    const kvStore = new Map();
    const moderationRow = {
      sha256: sha,
      action: 'REVIEW',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.35 }),
      categories: JSON.stringify(['nudity']),
      moderated_at: '2026-04-22T09:00:00.000Z',
      reviewed_by: null,
      reviewed_at: null,
      transcript_pending: 1,
      transcript_last_checked_at: null,
      transcript_resolved_at: null,
      uploaded_by: null
    };

    const env = createEnv({
      ALLOW_DEV_ACCESS: 'true',
      ...ALLOW_MEDIA_LIFTS,
      BLOSSOM_DB: {
        prepare(sql) {
          let bindings = [];
          return {
            bind(...args) {
              bindings = args;
              return this;
            },
            async run() {
              if (sql.includes('ON CONFLICT(sha256) DO UPDATE SET')) {
                const hasTranscriptReset = sql.includes('transcript_pending = 0')
                  && sql.includes('transcript_last_checked_at = excluded.reviewed_at')
                  && sql.includes('transcript_resolved_at = excluded.reviewed_at');
                if (hasTranscriptReset) {
                  moderationRow.action = bindings[1];
                  moderationRow.reviewed_by = bindings[7];
                  moderationRow.reviewed_at = bindings[8];
                  moderationRow.transcript_pending = 0;
                  moderationRow.transcript_last_checked_at = bindings[8];
                  moderationRow.transcript_resolved_at = bindings[8];
                }
              }
              return { success: true };
            },
            async first() {
              if (sql.includes('FROM moderation_results') && sql.includes('WHERE sha256 = ?')) {
                return moderationRow;
              }
              return null;
            },
            async all() {
              return { results: [] };
            }
          };
        },
        async batch() {
          return [];
        }
      },
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      }
    });

    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/moderate/${sha}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
        body: JSON.stringify({ action: 'SAFE', reason: 'manual clear' })
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(moderationRow.transcript_pending).toBe(0);
    expect(moderationRow.transcript_last_checked_at).toBeTruthy();
    expect(moderationRow.transcript_resolved_at).toBe(moderationRow.reviewed_at);
  });

  it('records previousAction on override', async () => {
    const sha = 'c'.repeat(64);
    const kvStore = new Map();
    const env = createEnv({
      ALLOW_DEV_ACCESS: 'true',
      ...ALLOW_MEDIA_LIFTS,
      BLOSSOM_DB: createDbMock({
        moderationResults: new Map([[sha, {
          sha256: sha,
          action: 'AGE_RESTRICTED',
          provider: 'hiveai',
          scores: JSON.stringify({ nudity: 0.85 }),
          categories: JSON.stringify(['nudity']),
          moderated_at: '2026-03-07T00:00:00.000Z',
          reviewed_by: null,
          reviewed_at: null
        }]])
      }),
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      }
    });

    // First moderate as AGE_RESTRICTED
    await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/moderate/${sha}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
        body: JSON.stringify({ action: 'AGE_RESTRICTED', reason: 'Contains nudity' })
      }),
      env
    );

    // Then override as SAFE
    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/moderate/${sha}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
        body: JSON.stringify({ action: 'SAFE', reason: 'Actually fine' })
      }),
      env
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.previousAction).toBe('AGE_RESTRICTED');
  });
});

describe('POST /admin/api/verify-category/:sha256', () => {
  function createVerifyEnv(sha256, moderationResult, overrides = {}) {
    const kvStore = new Map();
    return {
      ALLOW_DEV_ACCESS: 'true',
      SERVICE_API_TOKEN: 'test-service-token',
      BLOSSOM_DB: createDbMock({
        moderationResults: moderationResult
          ? new Map([[sha256, moderationResult]])
          : new Map()
      }),
      MODERATION_KV: {
        store: kvStore,
        async get(key) { return kvStore.get(key) ?? null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} },
      ...ALLOW_MEDIA_LIFTS,
      ...overrides
    };
  }

  async function seedModeration(sha256, env, action, scores = {}) {
    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/moderate/${sha256}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
        body: JSON.stringify({ action, reason: 'seed for test', scores })
      }),
      env
    );
    expect(response.status).toBe(200);
  }

  it('rejects invalid category', async () => {
    const sha = '1'.repeat(64);
    const env = createVerifyEnv(sha, {
      sha256: sha,
      action: 'REVIEW',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.5 }),
      categories: JSON.stringify(['nudity']),
      moderated_at: '2026-03-07T00:00:00.000Z',
      reviewed_by: null,
      reviewed_at: null
    });

    // First create a moderation result in KV
    await seedModeration(sha, env, 'REVIEW');

    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/verify-category/${sha}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
        body: JSON.stringify({ category: 'INVALID_CAT', status: 'confirmed' })
      }),
      env
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toContain('Invalid category');
  });

  it('rejects invalid status', async () => {
    const sha = '2'.repeat(64);
    const env = createVerifyEnv(sha, {
      sha256: sha,
      action: 'REVIEW',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.5 }),
      categories: JSON.stringify(['nudity']),
      moderated_at: '2026-03-07T00:00:00.000Z',
      reviewed_by: null,
      reviewed_at: null
    });

    await seedModeration(sha, env, 'REVIEW');

    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/verify-category/${sha}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
        body: JSON.stringify({ category: 'nudity', status: 'maybe' })
      }),
      env
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toContain('Status must be');
  });

  it('returns 404 for non-existent sha256', async () => {
    const sha = '3'.repeat(64);
    const env = createVerifyEnv(sha, null);

    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/verify-category/${sha}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
        body: JSON.stringify({ category: 'nudity', status: 'confirmed' })
      }),
      env
    );

    expect(response.status).toBe(404);
    const body = await response.json();
    expect(body.error).toContain('not found');
  });

  it('stores category verification', async () => {
    const sha = '4'.repeat(64);
    const env = createVerifyEnv(sha, {
      sha256: sha,
      action: 'AGE_RESTRICTED',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.9 }),
      categories: JSON.stringify(['nudity']),
      moderated_at: '2026-03-07T00:00:00.000Z',
      reviewed_by: null,
      reviewed_at: null
    });

    // Seed moderation result with scores in KV
    await seedModeration(sha, env, 'AGE_RESTRICTED', { nudity: 0.9 });

    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/verify-category/${sha}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
        body: JSON.stringify({ category: 'nudity', status: 'confirmed' })
      }),
      env
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.categoryVerifications.nudity).toBe('confirmed');
  });

  it('auto-approves when all major flags rejected', async () => {
    const sha = '5'.repeat(64);
    const env = createVerifyEnv(sha, {
      sha256: sha,
      action: 'AGE_RESTRICTED',
      provider: 'hiveai',
      scores: JSON.stringify({ nudity: 0.9 }),
      categories: JSON.stringify(['nudity']),
      moderated_at: '2026-03-07T00:00:00.000Z',
      reviewed_by: null,
      reviewed_at: null
    });

    // Seed moderation result with nudity score in KV
    await seedModeration(sha, env, 'AGE_RESTRICTED', { nudity: 0.9 });

    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/verify-category/${sha}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
        body: JSON.stringify({ category: 'nudity', status: 'rejected' })
      }),
      env
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.autoApproved).toBe(true);
    expect(body.newAction).toBe('SAFE');
  });
});

describe('POST /api/v1/scan (legacy)', () => {
  it('rejects request without bearer token', async () => {
    const response = await worker.fetch(
      new Request('https://moderation-api.divine.video/api/v1/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sha256: SHA256 })
      }),
      createEnv()
    );

    expect(response.status).toBe(401);
  });

  it('rejects invalid sha256', async () => {
    const env = createEnv({
      MODERATION_API_KEY: 'legacy-token'
    });

    const response = await worker.fetch(
      new Request('https://moderation-api.divine.video/api/v1/scan', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer legacy-token'
        },
        body: JSON.stringify({ sha256: 'not-a-hash' })
      }),
      env
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: 'sha256 required (64 hex characters)'
    });
  });
});

describe('POST /api/v1/batch-scan (legacy)', () => {
  it('rejects empty videos array', async () => {
    const env = createEnv({
      MODERATION_API_KEY: 'legacy-token'
    });

    const response = await worker.fetch(
      new Request('https://moderation-api.divine.video/api/v1/batch-scan', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer legacy-token'
        },
        body: JSON.stringify({ videos: [] })
      }),
      env
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: 'videos array required'
    });
  });

  it('rejects batch over 100 videos', async () => {
    const env = createEnv({
      MODERATION_API_KEY: 'legacy-token'
    });

    const videos = Array.from({ length: 101 }, () => ({
      sha256: SHA256
    }));

    const response = await worker.fetch(
      new Request('https://moderation-api.divine.video/api/v1/batch-scan', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer legacy-token'
        },
        body: JSON.stringify({ videos })
      }),
      env
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: 'Maximum 100 videos per batch'
    });
  });
});

describe('POST /api/v1/notify', () => {
  const VALID_PUBKEY = 'ab'.repeat(32);

  it('rejects unauthorized request', async () => {
    const env = createEnv({ ALLOW_DEV_ACCESS: 'false' });

    const response = await worker.fetch(
      new Request('http://localhost/api/v1/notify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipientPubkey: VALID_PUBKEY, action: 'PERMANENT_BAN' })
      }),
      env
    );

    expect(response.status).toBe(401);
  });

  it('rejects invalid pubkey', async () => {
    const env = createEnv({ ALLOW_DEV_ACCESS: 'true' });

    const response = await worker.fetch(
      new Request('http://localhost/api/v1/notify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipientPubkey: 'not-a-valid-hex-pubkey', action: 'PERMANENT_BAN' })
      }),
      env
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toContain('recipientPubkey');
  });

  it('rejects invalid action', async () => {
    const env = createEnv({ ALLOW_DEV_ACCESS: 'true' });

    const response = await worker.fetch(
      new Request('http://localhost/api/v1/notify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipientPubkey: VALID_PUBKEY, action: 'INVALID_ACTION' })
      }),
      env
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toContain('Invalid action');
    expect(body.error).toContain('PERMANENT_BAN');
  });

  it('answers 400, not 500, for a body that is not a JSON object', async () => {
    const env = createEnv({ ALLOW_DEV_ACCESS: 'true' });
    const send = (body) => worker.fetch(
      new Request('http://localhost/api/v1/notify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      }),
      env
    );

    for (const body of ['{bad', '']) {
      const response = await send(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await response.json()).toEqual({ error: 'Invalid JSON body' });
    }

    // JSON null parses but has no fields, so the first field check refuses it.
    const response = await send('null');
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('recipientPubkey');
  });

  it('returns success with dm_sent false when NOSTR_PRIVATE_KEY not configured', async () => {
    const env = createEnv({
      ALLOW_DEV_ACCESS: 'true',
      NOSTR_PRIVATE_KEY: undefined
    });

    const response = await worker.fetch(
      new Request('http://localhost/api/v1/notify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipientPubkey: VALID_PUBKEY, action: 'PERMANENT_BAN' })
      }),
      env
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.dm_sent).toBe(false);
    expect(body.reason).toContain('not configured');
  });

  it('accepts ACCOUNT_BANNED action', async () => {
    const env = createEnv({
      ALLOW_DEV_ACCESS: 'true',
      NOSTR_PRIVATE_KEY: undefined
    });

    const response = await worker.fetch(
      new Request('http://localhost/api/v1/notify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipientPubkey: VALID_PUBKEY, action: 'ACCOUNT_BANNED' })
      }),
      env
    );

    // Not configured -> 200 success path, proving the action passed the allowlist.
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
  });

  it('accepts ACCOUNT_RESTORED action', async () => {
    const env = createEnv({
      ALLOW_DEV_ACCESS: 'true',
      NOSTR_PRIVATE_KEY: undefined
    });

    const response = await worker.fetch(
      new Request('http://localhost/api/v1/notify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipientPubkey: VALID_PUBKEY, action: 'ACCOUNT_RESTORED' })
      }),
      env
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
  });

  describe('suspension end time (endsAt)', () => {
    const END = '2026-11-24T14:00:00.000Z';
    const ENDS_AT_ERROR = 'endsAt must be an ISO-8601 date-time with a zone (Z or an offset like -05:00), e.g. 2026-11-24T14:00:00Z';

    // NOSTR_PRIVATE_KEY is unset, so a request that passes validation ends in
    // the 200 "not configured" response and never reaches the DM sender. A 400
    // here also proves validation runs before that key check.
    async function postNotify(body) {
      const env = createEnv({ ALLOW_DEV_ACCESS: 'true', NOSTR_PRIVATE_KEY: undefined });
      return worker.fetch(
        new Request('http://localhost/api/v1/notify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ recipientPubkey: VALID_PUBKEY, ...body })
        }),
        env
      );
    }

    it('accepts ACCOUNT_SUSPENSION_CHANGED with endsAt', async () => {
      const response = await postNotify({ action: 'ACCOUNT_SUSPENSION_CHANGED', endsAt: END });
      expect(response.status).toBe(200);
      expect((await response.json()).success).toBe(true);
    });

    it('rejects ACCOUNT_SUSPENSION_CHANGED without endsAt', async () => {
      const response = await postNotify({ action: 'ACCOUNT_SUSPENSION_CHANGED' });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'endsAt or endDateWithdrawn required for ACCOUNT_SUSPENSION_CHANGED' });
    });

    it('rejects ACCOUNT_SUSPENSION_CHANGED with a null endsAt', async () => {
      const response = await postNotify({ action: 'ACCOUNT_SUSPENSION_CHANGED', endsAt: null });
      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain('endsAt or endDateWithdrawn required');
    });

    it('accepts ACCOUNT_SUSPENSION_CHANGED with endDateWithdrawn instead of an endsAt', async () => {
      const response = await postNotify({ action: 'ACCOUNT_SUSPENSION_CHANGED', endDateWithdrawn: true });
      expect(response.status).toBe(200);
      expect((await response.json()).success).toBe(true);
    });

    it('accepts a withdrawal that also carries a null endsAt', async () => {
      const response = await postNotify({ action: 'ACCOUNT_SUSPENSION_CHANGED', endsAt: null, endDateWithdrawn: true });
      expect(response.status).toBe(200);
    });

    it('rejects a withdrawal that also names an end date', async () => {
      const response = await postNotify({ action: 'ACCOUNT_SUSPENSION_CHANGED', endsAt: END, endDateWithdrawn: true });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'endDateWithdrawn cannot be combined with endsAt' });
    });

    it('rejects endDateWithdrawn on any other action', async () => {
      for (const action of ['ACCOUNT_SUSPENDED', 'ACCOUNT_RESTORED', 'ACCOUNT_BANNED']) {
        const response = await postNotify({ action, endDateWithdrawn: true });
        expect(response.status, action).toBe(400);
        expect(await response.json()).toEqual({ error: 'endDateWithdrawn is only valid for ACCOUNT_SUSPENSION_CHANGED' });
      }
    });

    it('rejects an endDateWithdrawn that is not a boolean', async () => {
      for (const endDateWithdrawn of ['true', 1, {}, null]) {
        const response = await postNotify({ action: 'ACCOUNT_SUSPENSION_CHANGED', endDateWithdrawn });
        expect(response.status, JSON.stringify(endDateWithdrawn)).toBe(400);
        expect(await response.json()).toEqual({ error: 'endDateWithdrawn must be true or false' });
      }
    });

    it('treats endDateWithdrawn false as absent', async () => {
      const ok = await postNotify({ action: 'ACCOUNT_SUSPENDED', endDateWithdrawn: false });
      expect(ok.status).toBe(200);
      const missing = await postNotify({ action: 'ACCOUNT_SUSPENSION_CHANGED', endDateWithdrawn: false });
      expect(missing.status).toBe(400);
      expect(await missing.json()).toEqual({ error: 'endsAt or endDateWithdrawn required for ACCOUNT_SUSPENSION_CHANGED' });
    });

    it('rejects an unparseable endsAt', async () => {
      for (const endsAt of ['next tuesday', 1732456800000]) {
        const response = await postNotify({ action: 'ACCOUNT_SUSPENDED', endsAt });
        expect(response.status, JSON.stringify(endsAt)).toBe(400);
        expect(await response.json()).toEqual({ error: ENDS_AT_ERROR });
      }
    });

    it('rejects an endsAt that Date.parse accepts but is not an ISO-8601 instant', async () => {
      // V8 reads 'hello 2' as 1 February 2001, and a zone-less ISO string as local time.
      for (const endsAt of ['hello 2', '2026-11-24T14:00:00']) {
        const response = await postNotify({ action: 'ACCOUNT_SUSPENDED', endsAt });
        expect(response.status, endsAt).toBe(400);
        expect((await response.json()).error).toContain('ISO-8601');
      }
    });

    it('rejects an endsAt naming a calendar date that does not exist', async () => {
      // Date.parse would roll these forward (30 February becomes 2 March).
      for (const endsAt of ['2026-02-30T00:00:00Z', '2026-04-31T00:00:00Z', '2027-02-29T00:00:00Z']) {
        const response = await postNotify({ action: 'ACCOUNT_SUSPENDED', endsAt });
        expect(response.status, endsAt).toBe(400);
        expect(await response.json()).toEqual({ error: ENDS_AT_ERROR });
      }
    });

    it('rejects an endsAt whose time or offset is out of range', async () => {
      // The pattern and the calendar check pass these; only Date.parse's NaN
      // stops them, and without it the message would state "NaN" as the end.
      for (const endsAt of ['2026-11-24T25:00:00Z', '2026-11-24T14:60:00Z', '2026-11-24T14:00:00+24:00']) {
        const response = await postNotify({ action: 'ACCOUNT_SUSPENDED', endsAt });
        expect(response.status, endsAt).toBe(400);
        expect(await response.json()).toEqual({ error: ENDS_AT_ERROR });
      }
    });

    it('names the accepted form in the 400, since a date alone is ISO-8601 too', async () => {
      // Each of these is valid ISO-8601 but not an instant this route accepts,
      // so the error has to say what is accepted, not just "ISO-8601".
      for (const endsAt of ['2026-11-24', '20261124T140000Z', '2026-11-24T14Z']) {
        const response = await postNotify({ action: 'ACCOUNT_SUSPENDED', endsAt });
        expect(response.status, endsAt).toBe(400);
        expect(await response.json()).toEqual({ error: ENDS_AT_ERROR });
      }
    });

    it('accepts an endsAt on 29 February in a leap year', async () => {
      const response = await postNotify({ action: 'ACCOUNT_SUSPENSION_CHANGED', endsAt: '2028-02-29T12:00:00Z' });
      expect(response.status).toBe(200);
    });

    it('rejects an unparseable endsAt on a non-suspension action too', async () => {
      const response = await postNotify({ action: 'ACCOUNT_RESTORED', endsAt: 'next tuesday' });
      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain('ISO-8601');
    });

    it('accepts ACCOUNT_SUSPENDED without endsAt', async () => {
      const response = await postNotify({ action: 'ACCOUNT_SUSPENDED' });
      expect(response.status).toBe(200);
      expect((await response.json()).success).toBe(true);
    });

    it('treats a null endsAt as absent on ACCOUNT_SUSPENDED', async () => {
      const response = await postNotify({ action: 'ACCOUNT_SUSPENDED', endsAt: null });
      expect(response.status).toBe(200);
    });

    it('accepts ACCOUNT_SUSPENDED with endsAt', async () => {
      const response = await postNotify({ action: 'ACCOUNT_SUSPENDED', endsAt: END });
      expect(response.status).toBe(200);
    });
  });

  it('sends DM for valid request with NOSTR_PRIVATE_KEY configured', async () => {
    const env = createEnv({
      ALLOW_DEV_ACCESS: 'true',
      NOSTR_PRIVATE_KEY: 'deadbeef'.repeat(8),
      DM_RELAY_URLS: LOCAL_DM_RELAY
    });

    let relay;
    try {
      // The DM is real (built, gift-wrapped, published), but only to the fake
      // loopback relay: never to a public one.
      relay = installFakeRelay();
      const response = await worker.fetch(
        new Request('http://localhost/api/v1/notify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ recipientPubkey: VALID_PUBKEY, action: 'PERMANENT_BAN', reason: 'test' })
        }),
        env
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.success).toBe(true);
      expect(body.dm_sent).toBe(true);
      expect(relay.published.map(p => [p.url, p.kind])).toEqual([[LOCAL_DM_RELAY, 1059]]);
    } finally {
      relay?.restore();
    }
  });
});

// --- Age-Restricted reconcile helper tests (Chunk 1) ---

import {
  listAgeRestrictedCandidates,
  fetchBlossomBlobDetail,
  classifyAgeRestrictedCandidate,
  buildPreviewResponse,
  applyAgeRestrictedRepairs
} from './moderation/age-restricted-reconcile.mjs';

function createCandidateDbMock(rows) {
  const captured = { sql: null, bindings: null };
  return {
    captured,
    prepare(sql) {
      let bindings = [];
      return {
        bind(...args) {
          bindings = args;
          return this;
        },
        async all() {
          captured.sql = sql;
          captured.bindings = bindings;

          // Filter by action and cursor; sort by sha256 asc; respect limit.
          // Bindings order: [cursor?, limit]
          let cursor = null;
          let limit = bindings[bindings.length - 1];
          if (bindings.length === 2) cursor = bindings[0];

          const selected = rows
            .filter((r) => r.action === 'AGE_RESTRICTED')
            .filter((r) => (cursor === null ? true : r.sha256 > cursor))
            .sort((a, b) => (a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0))
            .slice(0, limit);

          return { results: selected };
        }
      };
    }
  };
}

describe('age restricted reconcile candidate paging', () => {
  const shaA = 'a'.repeat(64);
  const shaB = 'b'.repeat(64);
  const shaC = 'c'.repeat(64);
  const shaD = 'd'.repeat(64);
  const shaE = 'e'.repeat(64);

  const baseRows = [
    { sha256: shaC, action: 'AGE_RESTRICTED' },
    { sha256: shaA, action: 'AGE_RESTRICTED' },
    { sha256: shaB, action: 'SAFE' },
    { sha256: shaD, action: 'QUARANTINE' },
    { sha256: shaE, action: 'PERMANENT_BAN' }
  ];

  it('selects only AGE_RESTRICTED rows sorted by sha256 ascending', async () => {
    const db = createCandidateDbMock(baseRows);
    const { rows, nextCursor } = await listAgeRestrictedCandidates(db, { limit: 10 });
    expect(rows.map((r) => r.sha256)).toEqual([shaA, shaC]);
    expect(nextCursor).toBeNull();

    // Verify the SQL restricts on AGE_RESTRICTED
    expect(db.captured.sql).toMatch(/action\s*=\s*'AGE_RESTRICTED'/);
    expect(db.captured.sql).toMatch(/ORDER BY\s+sha256\s+ASC/i);
  });

  it('uses keyset pagination via sha256 > ? when cursor given', async () => {
    const db = createCandidateDbMock(baseRows);
    const { rows, nextCursor } = await listAgeRestrictedCandidates(db, {
      cursorSha: shaA,
      limit: 10
    });
    expect(rows.map((r) => r.sha256)).toEqual([shaC]);
    expect(nextCursor).toBeNull();
    // Bindings should include the cursor value
    expect(db.captured.bindings[0]).toBe(shaA);
    // SQL should contain sha256 > ?
    expect(db.captured.sql).toMatch(/sha256\s*>\s*\?/);
  });

  it('fetches limit+1 rows so nextCursor is exact when more remain', async () => {
    // 4 AGE_RESTRICTED rows, limit = 2
    const many = [
      { sha256: shaA, action: 'AGE_RESTRICTED' },
      { sha256: shaB, action: 'AGE_RESTRICTED' },
      { sha256: shaC, action: 'AGE_RESTRICTED' },
      { sha256: shaD, action: 'AGE_RESTRICTED' }
    ];
    const db = createCandidateDbMock(many);
    const { rows, nextCursor } = await listAgeRestrictedCandidates(db, { limit: 2 });
    // Only 2 rows returned, but cursor points to the last returned sha
    expect(rows.map((r) => r.sha256)).toEqual([shaA, shaB]);
    expect(nextCursor).toBe(shaB);

    // The internal LIMIT should be limit + 1 = 3
    const lastBinding = db.captured.bindings[db.captured.bindings.length - 1];
    expect(lastBinding).toBe(3);
  });

  it('returns null nextCursor when fewer than limit+1 rows are available', async () => {
    const rowsInput = [
      { sha256: shaA, action: 'AGE_RESTRICTED' },
      { sha256: shaB, action: 'AGE_RESTRICTED' }
    ];
    const db = createCandidateDbMock(rowsInput);
    const { rows, nextCursor } = await listAgeRestrictedCandidates(db, { limit: 5 });
    expect(rows.map((r) => r.sha256)).toEqual([shaA, shaB]);
    expect(nextCursor).toBeNull();
  });
});

describe('age restricted reconcile classification', () => {
  const sha = 'f'.repeat(64);

  it('classifies Blossom status age_restricted as aligned', () => {
    const result = classifyAgeRestrictedCandidate({
      sha256: sha,
      blossomDetail: { status: 200, body: { status: 'age_restricted' } },
      blossomError: null
    });
    expect(result).toEqual({
      sha256: sha,
      category: 'aligned',
      blossomStatus: 'age_restricted',
      error: null
    });
  });

  it('classifies Blossom status restricted as repairable_mismatch', () => {
    const result = classifyAgeRestrictedCandidate({
      sha256: sha,
      blossomDetail: { status: 200, body: { status: 'restricted' } },
      blossomError: null
    });
    expect(result.category).toBe('repairable_mismatch');
    expect(result.blossomStatus).toBe('restricted');
    expect(result.error).toBeNull();
  });

  it('classifies Blossom status deleted as skip_deleted', () => {
    const result = classifyAgeRestrictedCandidate({
      sha256: sha,
      blossomDetail: { status: 200, body: { status: 'deleted' } },
      blossomError: null
    });
    expect(result.category).toBe('skip_deleted');
    expect(result.blossomStatus).toBe('deleted');
  });

  it('classifies Blossom 404 (null detail) as skip_missing', () => {
    const result = classifyAgeRestrictedCandidate({
      sha256: sha,
      blossomDetail: null,
      blossomError: null
    });
    expect(result.category).toBe('skip_missing');
    expect(result.blossomStatus).toBeNull();
    expect(result.error).toBeNull();
  });

  it('classifies Blossom status active as unexpected_state', () => {
    const result = classifyAgeRestrictedCandidate({
      sha256: sha,
      blossomDetail: { status: 200, body: { status: 'active' } },
      blossomError: null
    });
    expect(result.category).toBe('unexpected_state');
    expect(result.blossomStatus).toBe('active');
  });

  it('classifies other unexpected statuses (pending, banned) as unexpected_state', () => {
    const pending = classifyAgeRestrictedCandidate({
      sha256: sha,
      blossomDetail: { status: 200, body: { status: 'pending' } },
      blossomError: null
    });
    expect(pending.category).toBe('unexpected_state');

    const banned = classifyAgeRestrictedCandidate({
      sha256: sha,
      blossomDetail: { status: 200, body: { status: 'banned' } },
      blossomError: null
    });
    expect(banned.category).toBe('unexpected_state');
  });

  it('classifies fetch error (thrown) as read_failed', () => {
    const err = new Error('boom');
    const result = classifyAgeRestrictedCandidate({
      sha256: sha,
      blossomDetail: null,
      blossomError: err
    });
    expect(result.category).toBe('read_failed');
    expect(result.error).toBe('boom');
  });

  it('fetchBlossomBlobDetail returns { status, body } for 2xx', async () => {
    const payload = { sha256: sha, status: 'restricted' };
    const fakeFetch = async (url, init) => {
      expect(url).toBe(`https://media.divine.video/admin/api/blob/${sha}`);
      expect(init.headers.Authorization).toBe('Bearer test-secret');
      expect(init.headers.Accept).toBe('application/json');
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };
    const env = { CDN_DOMAIN: 'media.divine.video', BLOSSOM_WEBHOOK_SECRET: 'test-secret' };
    const detail = await fetchBlossomBlobDetail(sha, env, fakeFetch);
    expect(detail.status).toBe(200);
    expect(detail.body).toEqual(payload);
  });

  it('fetchBlossomBlobDetail returns { status: 404 } for 404 with no body', async () => {
    const fakeFetch = async () => new Response('', { status: 404 });
    const env = { BLOSSOM_WEBHOOK_SECRET: 'test-secret' };
    const detail = await fetchBlossomBlobDetail(sha, env, fakeFetch);
    expect(detail.status).toBe(404);
  });

  it('fetchBlossomBlobDetail throws for non-2xx/404', async () => {
    const fakeFetch = async () => new Response('server err', { status: 500 });
    const env = { BLOSSOM_WEBHOOK_SECRET: 'test-secret' };
    await expect(fetchBlossomBlobDetail(sha, env, fakeFetch)).rejects.toThrow();
  });

  it('fetchBlossomBlobDetail throws on network error', async () => {
    const fakeFetch = async () => { throw new Error('net down'); };
    const env = { BLOSSOM_WEBHOOK_SECRET: 'test-secret' };
    await expect(fetchBlossomBlobDetail(sha, env, fakeFetch)).rejects.toThrow(/net down/);
  });
});

describe('age restricted reconcile buildPreviewResponse', () => {
  it('aggregates counts and samples with repairableShas list', () => {
    const rows = [
      { sha256: 'aa' }, { sha256: 'bb' }, { sha256: 'cc' },
      { sha256: 'dd' }, { sha256: 'ee' }
    ];
    const classifications = [
      { sha256: 'aa', category: 'aligned', blossomStatus: 'age_restricted', error: null },
      { sha256: 'bb', category: 'repairable_mismatch', blossomStatus: 'restricted', error: null },
      { sha256: 'cc', category: 'skip_deleted', blossomStatus: 'deleted', error: null },
      { sha256: 'dd', category: 'skip_missing', blossomStatus: null, error: null },
      { sha256: 'ee', category: 'unexpected_state', blossomStatus: 'active', error: null }
    ];
    const resp = buildPreviewResponse({ rows, classifications, limit: 10, nextCursor: 'ee' });
    expect(resp.success).toBe(true);
    expect(resp.limit).toBe(10);
    expect(resp.nextCursor).toBe('ee');
    expect(resp.counts).toEqual({
      aligned: 1,
      repairable_mismatch: 1,
      skip_deleted: 1,
      skip_missing: 1,
      unexpected_state: 1,
      read_failed: 0
    });
    expect(resp.repairableShas).toEqual(['bb']);
    expect(resp.samples.skip_deleted).toEqual([{ sha256: 'cc', blossomStatus: 'deleted', error: null }]);
    expect(resp.samples.skip_missing).toEqual([{ sha256: 'dd', blossomStatus: null, error: null }]);
    expect(resp.samples.unexpected_state).toEqual([{ sha256: 'ee', blossomStatus: 'active', error: null }]);
    expect(resp.samples.read_failed).toEqual([]);
  });

  it('caps samples at 5 per bucket', () => {
    const rows = [];
    const classifications = [];
    for (let i = 0; i < 8; i += 1) {
      const sha = `sha${i}`;
      rows.push({ sha256: sha });
      classifications.push({ sha256: sha, category: 'skip_missing', blossomStatus: null, error: null });
    }
    const resp = buildPreviewResponse({ rows, classifications, limit: 50, nextCursor: null });
    expect(resp.counts.skip_missing).toBe(8);
    expect(resp.samples.skip_missing).toHaveLength(5);
  });
});

describe('age restricted reconcile applyAgeRestrictedRepairs stub', () => {
  it('counts all shas as skip_missing when fetchBlossomBlobDetail returns null', async () => {
    const result = await applyAgeRestrictedRepairs({
      shas: ['aa', 'bb'],
      env: {},
      fetchBlossomBlobDetail: async () => null,
      notifyBlossom: async () => ({ success: true })
    });
    expect(result.success).toBe(true);
    expect(result.attempted).toBe(2);
    expect(result.notified).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.failures).toEqual([]);
    expect(result.skipped).toEqual({
      aligned: 0,
      skip_deleted: 0,
      skip_missing: 2,
      unexpected_state: 0,
      read_failed: 0
    });
  });

  // A replay is a lift (#242). With no lift check to ask, it refuses.
  it('replays nothing when no lift check is wired', async () => {
    const notified = [];
    const result = await applyAgeRestrictedRepairs({
      shas: ['a'.repeat(64)],
      env: {},
      fetchBlossomBlobDetail: async () => ({ status: 200, body: { status: 'restricted' } }),
      notifyBlossom: async (...args) => { notified.push(args); return { success: true }; }
    });

    expect(notified).toEqual([]);
    expect(result.failures).toEqual([
      expect.objectContaining({ sha256: 'a'.repeat(64), stage: 'lift', code: 'lift_check_unavailable' })
    ]);
  });
});

describe('admin age restricted reconcile preview endpoint', () => {
  // Exercises POST /admin/api/reconcile/age-restricted/preview end-to-end:
  // D1 paging (keyset on sha256) + per-SHA Blossom admin detail lookup +
  // classification into aligned / repairable_mismatch / skip_deleted /
  // skip_missing / unexpected_state / read_failed buckets.

  const CDN_DOMAIN = 'media.divine.video';
  const WEBHOOK_SECRET = 'test-webhook-secret';

  function sha(index) {
    return String(index).padStart(64, '0');
  }

  function createReconcileDbMock(ageRestrictedShas) {
    // Seed a mixed-action set so we can prove the query filters to AGE_RESTRICTED only.
    // ageRestrictedShas is an ordered array of hashes we want returned by the paging query.
    return {
      prepare(sql) {
        let bindings = [];
        return {
          bind(...args) {
            bindings = args;
            return this;
          },
          async run() { return { success: true }; },
          async first() { return null; },
          async all() {
            if (
              sql.includes("FROM moderation_results") &&
              sql.includes("action = 'AGE_RESTRICTED'") &&
              sql.includes("ORDER BY sha256 ASC")
            ) {
              const hasCursor = sql.includes('sha256 > ?');
              let cursorSha = null;
              let limit;
              if (hasCursor) {
                [cursorSha, limit] = bindings;
              } else {
                [limit] = bindings;
              }

              const filtered = cursorSha
                ? ageRestrictedShas.filter((s) => s > cursorSha)
                : ageRestrictedShas.slice();
              const sliced = filtered.slice(0, limit);
              return { results: sliced.map((s) => ({ sha256: s, action: 'AGE_RESTRICTED' })) };
            }
            return { results: [] };
          }
        };
      },
      async batch() { return []; }
    };
  }

  function createReconcileEnv({ ageRestrictedShas, blossomStatuses, overrides = {} } = {}) {
    return {
      ALLOW_DEV_ACCESS: 'true',
      CDN_DOMAIN,
      BLOSSOM_WEBHOOK_SECRET: WEBHOOK_SECRET,
      BLOSSOM_DB: createReconcileDbMock(ageRestrictedShas),
      MODERATION_KV: {
        async get() { return null; },
        async put() {},
        async delete() {},
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} },
      __blossomStatuses: blossomStatuses,
      ...overrides
    };
  }

  function installBlossomFetchInterceptor(env) {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (typeof url === 'string' && url.startsWith(`https://${CDN_DOMAIN}/admin/api/blob/`)) {
        const sha256 = url.split('/admin/api/blob/')[1];
        const entry = env.__blossomStatuses[sha256];
        if (!entry) {
          return new Response('not found', { status: 404 });
        }
        if (entry.throw) {
          throw new Error(entry.throw);
        }
        if (entry.status === 404) {
          return new Response('not found', { status: 404 });
        }
        if (entry.status >= 500) {
          return new Response('boom', { status: entry.status });
        }
        return new Response(JSON.stringify({ sha256, status: entry.status }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return origFetch(url, init);
    };
    return () => { globalThis.fetch = origFetch; };
  }

  it('requires admin auth', async () => {
    const env = createReconcileEnv({
      ageRestrictedShas: [],
      blossomStatuses: {},
      overrides: { ALLOW_DEV_ACCESS: 'false' }
    });

    const response = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      }),
      env
    );

    expect(response.status).toBe(401);
  });

  it('returns preview with default limit 50 when limit omitted', async () => {
    const shas = Array.from({ length: 3 }, (_, i) => sha(i + 1));
    const env = createReconcileEnv({
      ageRestrictedShas: shas,
      blossomStatuses: {
        [shas[0]]: { status: 'restricted' },
        [shas[1]]: { status: 'age_restricted' },
        [shas[2]]: { status: 'restricted' }
      }
    });

    const restore = installBlossomFetchInterceptor(env);
    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/preview', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
          },
          body: JSON.stringify({})
        }),
        env
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.success).toBe(true);
      expect(body.limit).toBe(50);
      expect(body.nextCursor).toBeNull();
      expect(body.counts).toEqual({
        aligned: 1,
        repairable_mismatch: 2,
        skip_deleted: 0,
        skip_missing: 0,
        unexpected_state: 0,
        read_failed: 0
      });
      expect(body.repairableShas).toEqual([shas[0], shas[2]]);
      expect(body.samples).toEqual({
        skip_deleted: [],
        skip_missing: [],
        unexpected_state: [],
        read_failed: []
      });
    } finally {
      restore();
    }
  });

  it('supports GET preview with browser-style query params', async () => {
    const shas = Array.from({ length: 3 }, (_, i) => sha(i + 1));
    const env = createReconcileEnv({
      ageRestrictedShas: shas,
      blossomStatuses: {
        [shas[0]]: { status: 'age_restricted' },
        [shas[1]]: { status: 'restricted' },
        [shas[2]]: { status: 'deleted' }
      }
    });

    const restore = installBlossomFetchInterceptor(env);
    try {
      const response = await worker.fetch(
        new Request(`https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/preview?limit=2&cursor=${shas[0]}`, {
          method: 'GET',
          headers: {
            'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
          }
        }),
        env
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.success).toBe(true);
      expect(body.limit).toBe(2);
      expect(body.nextCursor).toBeNull();
      expect(body.counts).toEqual({
        aligned: 0,
        repairable_mismatch: 1,
        skip_deleted: 1,
        skip_missing: 0,
        unexpected_state: 0,
        read_failed: 0
      });
      expect(body.repairableShas).toEqual([shas[1]]);
      expect(body.samples.skip_deleted[0].sha256).toBe(shas[2]);
    } finally {
      restore();
    }
  });

  it('caps limit at 100 when caller requests a higher value', async () => {
    // Build 105 AGE_RESTRICTED rows; with max limit=100 we should get 100 classified
    // rows plus a nextCursor equal to the 100th sha.
    const shas = Array.from({ length: 105 }, (_, i) => sha(i + 1));
    const blossomStatuses = Object.fromEntries(shas.map((s) => [s, { status: 'restricted' }]));
    const env = createReconcileEnv({ ageRestrictedShas: shas, blossomStatuses });

    const restore = installBlossomFetchInterceptor(env);
    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/preview', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
          },
          body: JSON.stringify({ limit: 1000 })
        }),
        env
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.limit).toBe(100);
      expect(body.counts.repairable_mismatch).toBe(100);
      expect(body.repairableShas).toHaveLength(100);
      expect(body.nextCursor).toBe(shas[99]);
    } finally {
      restore();
    }
  });

  it('honors cursor and populates non-repairable buckets and samples', async () => {
    // Set up 6 AGE_RESTRICTED rows so, with cursor=sha(1), the paging skips sha(1)
    // and classifies sha(2)..sha(6). Each bucket except aligned gets exactly one entry.
    const shas = Array.from({ length: 6 }, (_, i) => sha(i + 1));
    const blossomStatuses = {
      [shas[0]]: { status: 'age_restricted' },  // skipped by cursor
      [shas[1]]: { status: 'age_restricted' },  // aligned
      [shas[2]]: { status: 'restricted' },      // repairable_mismatch
      [shas[3]]: { status: 'deleted' },         // skip_deleted
      [shas[4]]: { status: 404 },               // skip_missing
      [shas[5]]: { status: 'active' }           // unexpected_state
    };
    const env = createReconcileEnv({ ageRestrictedShas: shas, blossomStatuses });

    const restore = installBlossomFetchInterceptor(env);
    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/preview', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
          },
          body: JSON.stringify({ limit: 10, cursor: shas[0] })
        }),
        env
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.limit).toBe(10);
      expect(body.nextCursor).toBeNull();  // only 5 rows remain, less than limit
      expect(body.counts).toEqual({
        aligned: 1,
        repairable_mismatch: 1,
        skip_deleted: 1,
        skip_missing: 1,
        unexpected_state: 1,
        read_failed: 0
      });
      expect(body.repairableShas).toEqual([shas[2]]);
      expect(body.samples.skip_deleted).toHaveLength(1);
      expect(body.samples.skip_deleted[0].sha256).toBe(shas[3]);
      expect(body.samples.skip_missing[0].sha256).toBe(shas[4]);
      expect(body.samples.unexpected_state[0].sha256).toBe(shas[5]);
      expect(body.samples.unexpected_state[0].blossomStatus).toBe('active');
      expect(body.samples.read_failed).toEqual([]);
    } finally {
      restore();
    }
  });

  it('classifies read failures as read_failed', async () => {
    const shas = [sha(1), sha(2)];
    const blossomStatuses = {
      [shas[0]]: { status: 500 },
      [shas[1]]: { throw: 'network down' }
    };
    const env = createReconcileEnv({ ageRestrictedShas: shas, blossomStatuses });

    const restore = installBlossomFetchInterceptor(env);
    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/preview', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
          },
          body: JSON.stringify({ limit: 10 })
        }),
        env
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.counts.read_failed).toBe(2);
      expect(body.repairableShas).toEqual([]);
      expect(body.samples.read_failed).toHaveLength(2);
      expect(body.samples.read_failed[0].error).toBeTruthy();
    } finally {
      restore();
    }
  });

  it('rejects non-numeric limit', async () => {
    const env = createReconcileEnv({ ageRestrictedShas: [], blossomStatuses: {} });
    const response = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/preview', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
        },
        body: JSON.stringify({ limit: 'fifty' })
      }),
      env
    );

    expect(response.status).toBe(400);
  });
});

describe('preview logs age restricted mismatch counts', () => {
  const CDN_DOMAIN = 'media.divine.video';
  const WEBHOOK_SECRET = 'test-webhook-secret';

  function sha(index) {
    return String(index).padStart(64, '0');
  }

  function createReconcileDbMock(ageRestrictedShas) {
    return {
      prepare(sql) {
        let bindings = [];
        return {
          bind(...args) {
            bindings = args;
            return this;
          },
          async run() { return { success: true }; },
          async first() { return null; },
          async all() {
            if (
              sql.includes("FROM moderation_results") &&
              sql.includes("action = 'AGE_RESTRICTED'") &&
              sql.includes("ORDER BY sha256 ASC")
            ) {
              const hasCursor = sql.includes('sha256 > ?');
              let cursorSha = null;
              let limit;
              if (hasCursor) {
                [cursorSha, limit] = bindings;
              } else {
                [limit] = bindings;
              }
              const filtered = cursorSha
                ? ageRestrictedShas.filter((s) => s > cursorSha)
                : ageRestrictedShas.slice();
              return {
                results: filtered.slice(0, limit).map((s) => ({ sha256: s, action: 'AGE_RESTRICTED' }))
              };
            }
            return { results: [] };
          }
        };
      },
      async batch() { return []; }
    };
  }

  it('emits one structured log line with limit, cursor, nextCursor, and counts', async () => {
    const shas = Array.from({ length: 3 }, (_, i) => sha(i + 10));
    const blossomStatuses = {
      [shas[0]]: { status: 'restricted' },
      [shas[1]]: { status: 'age_restricted' },
      [shas[2]]: { status: 'deleted' }
    };
    const env = {
      ALLOW_DEV_ACCESS: 'true',
      CDN_DOMAIN,
      BLOSSOM_WEBHOOK_SECRET: WEBHOOK_SECRET,
      BLOSSOM_DB: createReconcileDbMock(shas),
      MODERATION_KV: {
        async get() { return null; },
        async put() {},
        async delete() {},
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} }
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (typeof url === 'string' && url.startsWith(`https://${CDN_DOMAIN}/admin/api/blob/`)) {
        const sha256 = url.split('/admin/api/blob/')[1];
        const entry = blossomStatuses[sha256];
        return new Response(JSON.stringify({ sha256, status: entry.status }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return origFetch(url);
    };

    const logs = [];
    const origLog = console.log;
    console.log = (...args) => {
      logs.push(args);
    };

    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/preview', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
          },
          body: JSON.stringify({ limit: 50, cursor: null })
        }),
        env
      );
      expect(response.status).toBe(200);
    } finally {
      console.log = origLog;
      globalThis.fetch = origFetch;
    }

    // Find the structured reconcile log line — printed as a single JSON string.
    let parsed = null;
    for (const args of logs) {
      for (const arg of args) {
        if (typeof arg !== 'string') continue;
        try {
          const obj = JSON.parse(arg);
          if (obj && obj.event === 'age_restricted_reconcile.preview') {
            parsed = obj;
            break;
          }
        } catch (_) {
          // not json
        }
      }
      if (parsed) break;
    }

    expect(parsed).not.toBeNull();
    expect(parsed.limit).toBe(50);
    expect(parsed.cursor).toBeNull();
    expect(parsed.nextCursor).toBeNull();
    expect(parsed.counts).toEqual({
      aligned: 1,
      repairable_mismatch: 1,
      skip_deleted: 1,
      skip_missing: 0,
      unexpected_state: 0,
      read_failed: 0
    });
  });
});
describe('admin age restricted reconcile apply endpoint', () => {
  const SHA_A = 'a'.repeat(64);
  const SHA_B = 'b'.repeat(64);
  const SHA_C = 'c'.repeat(64);

  function buildApplyEnv({ blossomStatusBySha = new Map(), blossomResponseBySha = new Map(), webhookPayloads = [], webhookResponseStatus = 200 } = {}) {
    return {
      ...ALLOW_MEDIA_LIFTS,
      ALLOW_DEV_ACCESS: 'false',
      SERVICE_API_TOKEN: 'test-service-token',
      BLOSSOM_WEBHOOK_URL: 'https://mock-blossom.test/webhook',
      BLOSSOM_WEBHOOK_SECRET: 'test-webhook-secret',
      BLOSSOM_ADMIN_URL: 'https://mock-blossom.test',
      BLOSSOM_ADMIN_TOKEN: 'test-admin-token',
      BLOSSOM_DB: createDbMock(),
      MODERATION_KV: {
        async get() { return null; },
        async put() {},
        async delete() {},
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} },
      __blossomStatusBySha: blossomStatusBySha,
      __blossomResponseBySha: blossomResponseBySha,
      __webhookPayloads: webhookPayloads,
      __webhookResponseStatus: webhookResponseStatus
    };
  }

  function installApplyFetchMock(env) {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const urlStr = String(url);
      if (urlStr === env.BLOSSOM_WEBHOOK_URL) {
        env.__webhookPayloads.push(JSON.parse(init.body));
        const status = env.__webhookResponseStatus ?? 200;
        if (status >= 400) {
          return new Response(JSON.stringify({ error: 'webhook failed' }), { status });
        }
        return new Response(JSON.stringify({ success: true }), { status });
      }
      // /admin/api/blob/{sha}
      const match = urlStr.match(/\/admin\/api\/blob\/([0-9a-f]{64})$/i);
      if (match) {
        const sha = match[1];
        if (env.__blossomResponseBySha.has(sha)) {
          const custom = env.__blossomResponseBySha.get(sha);
          if (custom === 'throw') {
            throw new Error('network blew up');
          }
          return custom;
        }
        if (env.__blossomStatusBySha.has(sha)) {
          const status = env.__blossomStatusBySha.get(sha);
          if (status === null) {
            return new Response('not found', { status: 404 });
          }
          return new Response(JSON.stringify({ sha256: sha, status }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }
      throw new Error(`Unexpected fetch: ${urlStr}`);
    };
    return () => { globalThis.fetch = origFetch; };
  }

  it('requires admin auth', async () => {
    const env = buildApplyEnv();
    const response = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shas: [SHA_A] })
      }),
      env
    );
    expect(response.status).toBe(401);
  });

  it('rejects empty sha list', async () => {
    const env = buildApplyEnv();
    const response = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/apply', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
        },
        body: JSON.stringify({ shas: [] })
      }),
      env
    );
    expect(response.status).toBe(400);
  });

  it('rejects missing shas field', async () => {
    const env = buildApplyEnv();
    const response = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/apply', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
        },
        body: JSON.stringify({})
      }),
      env
    );
    expect(response.status).toBe(400);
  });

  it('rejects oversized sha list (>100)', async () => {
    const env = buildApplyEnv();
    const tooMany = Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(64, '0'));
    const response = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/apply', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
        },
        body: JSON.stringify({ shas: tooMany })
      }),
      env
    );
    expect(response.status).toBe(400);
  });

  it('rejects malformed SHAs', async () => {
    const env = buildApplyEnv();
    const response = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/apply', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
        },
        body: JSON.stringify({ shas: ['not-a-sha', SHA_A] })
      }),
      env
    );
    expect(response.status).toBe(400);
  });

  it('notifies Blossom with AGE_RESTRICTED for currently-restricted shas', async () => {
    const env = buildApplyEnv({
      blossomStatusBySha: new Map([[SHA_A, 'restricted']])
    });
    const restore = installApplyFetchMock(env);
    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/apply', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
          },
          body: JSON.stringify({ shas: [SHA_A] })
        }),
        env
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({
        success: true,
        attempted: 1,
        notified: 1,
        failed: 0,
        failures: []
      });
      expect(env.__webhookPayloads).toHaveLength(1);
      expect(env.__webhookPayloads[0]).toMatchObject({
        sha256: SHA_A,
        action: 'AGE_RESTRICTED'
      });
    } finally {
      restore();
    }
  });
});

describe('age restricted apply revalidates blossom state', () => {
  const SHA_REST = 'a'.repeat(64);
  const SHA_AR = 'b'.repeat(64);
  const SHA_DEL = 'c'.repeat(64);
  const SHA_READ_FAIL = 'd'.repeat(64);
  const SHA_MISSING = 'e'.repeat(64);
  const SHA_UNEXPECTED = 'f'.repeat(64);

  function env() {
    const webhookPayloads = [];
    return {
      env: {
        ...ALLOW_MEDIA_LIFTS,
        ALLOW_DEV_ACCESS: 'false',
        SERVICE_API_TOKEN: 'test-service-token',
        BLOSSOM_WEBHOOK_URL: 'https://mock-blossom.test/webhook',
        BLOSSOM_WEBHOOK_SECRET: 'test-webhook-secret',
        BLOSSOM_ADMIN_URL: 'https://mock-blossom.test',
        BLOSSOM_ADMIN_TOKEN: 'test-admin-token',
        BLOSSOM_DB: createDbMock(),
        MODERATION_KV: {
          async get() { return null; },
          async put() {},
          async delete() {},
          async list() { return { keys: [], list_complete: true, cursor: null }; }
        },
        MODERATION_QUEUE: { async send() {} },
        __webhookPayloads: webhookPayloads
      },
      webhookPayloads
    };
  }

  function installMixedFetchMock({ env, statuses }) {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const urlStr = String(url);
      if (urlStr === env.BLOSSOM_WEBHOOK_URL) {
        env.__webhookPayloads.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      const match = urlStr.match(/\/admin\/api\/blob\/([0-9a-f]{64})$/i);
      if (match) {
        const sha = match[1];
        if (!statuses.has(sha)) {
          return new Response('not found', { status: 404 });
        }
        const entry = statuses.get(sha);
        if (entry === 'throw') {
          throw new Error('simulated read failure');
        }
        if (entry === '404') {
          return new Response('not found', { status: 404 });
        }
        return new Response(JSON.stringify({ sha256: sha, status: entry }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${urlStr}`);
    };
    return () => { globalThis.fetch = origFetch; };
  }

  it('skips shas whose blossom state is already age_restricted without calling notifyBlossom', async () => {
    const { env: e, webhookPayloads } = env();
    const restore = installMixedFetchMock({
      env: e,
      statuses: new Map([[SHA_AR, 'age_restricted']])
    });
    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/apply', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
          },
          body: JSON.stringify({ shas: [SHA_AR] })
        }),
        e
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.notified).toBe(0);
      expect(body.skipped.aligned).toBe(1);
      expect(webhookPayloads).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it('skips shas whose blossom state is deleted without calling notifyBlossom', async () => {
    const { env: e, webhookPayloads } = env();
    const restore = installMixedFetchMock({
      env: e,
      statuses: new Map([[SHA_DEL, 'deleted']])
    });
    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/apply', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
          },
          body: JSON.stringify({ shas: [SHA_DEL] })
        }),
        e
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.notified).toBe(0);
      expect(body.skipped.skip_deleted).toBe(1);
      expect(webhookPayloads).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it('replays notifyBlossom for shas whose blossom state is still restricted', async () => {
    const { env: e, webhookPayloads } = env();
    const restore = installMixedFetchMock({
      env: e,
      statuses: new Map([[SHA_REST, 'restricted']])
    });
    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/apply', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
          },
          body: JSON.stringify({ shas: [SHA_REST] })
        }),
        e
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.notified).toBe(1);
      expect(webhookPayloads).toHaveLength(1);
      expect(webhookPayloads[0].action).toBe('AGE_RESTRICTED');
      expect(webhookPayloads[0].sha256).toBe(SHA_REST);
    } finally {
      restore();
    }
  });

  it('counts blossom read failures as failure with stage read and skips notifyBlossom', async () => {
    const { env: e, webhookPayloads } = env();
    const restore = installMixedFetchMock({
      env: e,
      statuses: new Map([[SHA_READ_FAIL, 'throw']])
    });
    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/apply', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
          },
          body: JSON.stringify({ shas: [SHA_READ_FAIL] })
        }),
        e
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.failed).toBe(1);
      expect(body.skipped.read_failed).toBe(1);
      expect(body.failures).toHaveLength(1);
      expect(body.failures[0]).toMatchObject({
        sha256: SHA_READ_FAIL,
        stage: 'read'
      });
      expect(webhookPayloads).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it('counts missing (404) blossom blobs as skip_missing without calling notifyBlossom', async () => {
    const { env: e, webhookPayloads } = env();
    const restore = installMixedFetchMock({
      env: e,
      statuses: new Map([[SHA_MISSING, '404']])
    });
    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/apply', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
          },
          body: JSON.stringify({ shas: [SHA_MISSING] })
        }),
        e
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.notified).toBe(0);
      expect(body.skipped.skip_missing).toBe(1);
      expect(webhookPayloads).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it('counts unexpected active state as unexpected_state without calling notifyBlossom', async () => {
    const { env: e, webhookPayloads } = env();
    const restore = installMixedFetchMock({
      env: e,
      statuses: new Map([[SHA_UNEXPECTED, 'active']])
    });
    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/apply', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
          },
          body: JSON.stringify({ shas: [SHA_UNEXPECTED] })
        }),
        e
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.notified).toBe(0);
      expect(body.skipped.unexpected_state).toBe(1);
      expect(webhookPayloads).toHaveLength(0);
    } finally {
      restore();
    }
  });
});

describe('age restricted apply returns exact failed shas', () => {
  const SHA_REST = 'a'.repeat(64);
  const SHA_NOTIFY_FAIL = 'b'.repeat(64);
  const SHA_READ_FAIL = 'c'.repeat(64);

  it('preserves failed shas with error and stage for retry', async () => {
    const webhookPayloads = [];
    const e = {
      ...ALLOW_MEDIA_LIFTS,
      ALLOW_DEV_ACCESS: 'false',
      SERVICE_API_TOKEN: 'test-service-token',
      BLOSSOM_WEBHOOK_URL: 'https://mock-blossom.test/webhook',
      BLOSSOM_WEBHOOK_SECRET: 'test-webhook-secret',
      BLOSSOM_ADMIN_URL: 'https://mock-blossom.test',
      BLOSSOM_ADMIN_TOKEN: 'test-admin-token',
      BLOSSOM_DB: createDbMock(),
      MODERATION_KV: {
        async get() { return null; },
        async put() {},
        async delete() {},
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} },
      __webhookPayloads: webhookPayloads
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const urlStr = String(url);
      if (urlStr === e.BLOSSOM_WEBHOOK_URL) {
        const payload = JSON.parse(init.body);
        webhookPayloads.push(payload);
        if (payload.sha256 === SHA_NOTIFY_FAIL) {
          return new Response('boom', { status: 500 });
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      const match = urlStr.match(/\/admin\/api\/blob\/([0-9a-f]{64})$/i);
      if (match) {
        const sha = match[1];
        if (sha === SHA_READ_FAIL) {
          throw new Error('read exploded');
        }
        return new Response(JSON.stringify({ sha256: sha, status: 'restricted' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${urlStr}`);
    };

    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/apply', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
          },
          body: JSON.stringify({ shas: [SHA_REST, SHA_NOTIFY_FAIL, SHA_READ_FAIL] })
        }),
        e
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.attempted).toBe(3);
      expect(body.notified).toBe(1);
      expect(body.failed).toBe(2);
      expect(body.success).toBe(false);

      const failureShas = body.failures.map(f => f.sha256).sort();
      expect(failureShas).toEqual([SHA_NOTIFY_FAIL, SHA_READ_FAIL].sort());

      const notifyFailure = body.failures.find(f => f.sha256 === SHA_NOTIFY_FAIL);
      expect(notifyFailure.stage).toBe('notify');
      expect(typeof notifyFailure.error).toBe('string');
      expect(notifyFailure.error.length).toBeGreaterThan(0);

      const readFailure = body.failures.find(f => f.sha256 === SHA_READ_FAIL);
      expect(readFailure.stage).toBe('read');
      expect(typeof readFailure.error).toBe('string');
      expect(readFailure.error.length).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

// Chunk 4 Step 1: regression coverage for exact write semantics.
// Apply must call notifyBlossom with 'AGE_RESTRICTED' and never 'RESTRICT'.
describe('age restricted reconcile writes AGE_RESTRICTED', () => {
  const SHA = 'd'.repeat(64);

  it('apply always calls notifyBlossom with AGE_RESTRICTED, never RESTRICT', async () => {
    const webhookPayloads = [];
    const e = {
      ...ALLOW_MEDIA_LIFTS,
      ALLOW_DEV_ACCESS: 'false',
      SERVICE_API_TOKEN: 'test-service-token',
      BLOSSOM_WEBHOOK_URL: 'https://mock-blossom.test/webhook',
      BLOSSOM_WEBHOOK_SECRET: 'test-webhook-secret',
      CDN_DOMAIN: 'media.divine.video',
      BLOSSOM_DB: createDbMock(),
      MODERATION_KV: {
        async get() { return null; },
        async put() {},
        async delete() {},
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} }
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const urlStr = String(url);
      if (urlStr === e.BLOSSOM_WEBHOOK_URL) {
        webhookPayloads.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      const match = urlStr.match(/\/admin\/api\/blob\/([0-9a-f]{64})$/i);
      if (match) {
        return new Response(JSON.stringify({ sha256: match[1], status: 'restricted' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${urlStr}`);
    };
    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/apply', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
          },
          body: JSON.stringify({ shas: [SHA] })
        }),
        e
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.notified).toBe(1);
      expect(webhookPayloads).toHaveLength(1);
      // Every single payload must be AGE_RESTRICTED — never RESTRICT.
      for (const payload of webhookPayloads) {
        expect(payload.action).toBe('AGE_RESTRICTED');
        expect(payload.action).not.toBe('RESTRICT');
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

// Chunk 5 Step 1: drift reporting — preview must report mismatch categories
// distinctly, not collapse them into a single population total.
describe('age restricted preview reports real blossom drift', () => {
  function sha(n) { return String(n).padStart(64, '0'); }

  function mockDbWith(shas) {
    return {
      prepare(sql) {
        let bindings = [];
        return {
          bind(...args) { bindings = args; return this; },
          async run() { return { success: true }; },
          async first() { return null; },
          async all() {
            if (sql.includes("action = 'AGE_RESTRICTED'") && sql.includes('ORDER BY sha256 ASC')) {
              const hasCursor = sql.includes('sha256 > ?');
              const limit = hasCursor ? bindings[1] : bindings[0];
              const filtered = hasCursor ? shas.filter(s => s > bindings[0]) : shas.slice();
              return { results: filtered.slice(0, limit).map(s => ({ sha256: s, action: 'AGE_RESTRICTED' })) };
            }
            return { results: [] };
          }
        };
      },
      async batch() { return []; }
    };
  }

  it('reports each bucket distinctly rather than a single collapsed total', async () => {
    const shas = [sha(1), sha(2), sha(3), sha(4)];
    // Mix: 1 aligned + 1 repairable + 1 skip_deleted + 1 unexpected_state
    const statusBySha = new Map([
      [shas[0], 'age_restricted'],
      [shas[1], 'restricted'],
      [shas[2], 'deleted'],
      [shas[3], 'active']
    ]);

    const env = {
      ALLOW_DEV_ACCESS: 'true',
      CDN_DOMAIN: 'media.divine.video',
      BLOSSOM_WEBHOOK_SECRET: 'test-webhook-secret',
      BLOSSOM_DB: mockDbWith(shas),
      MODERATION_KV: {
        async get() { return null; },
        async put() {},
        async delete() {},
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      },
      MODERATION_QUEUE: { async send() {} }
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const match = String(url).match(/\/admin\/api\/blob\/([0-9a-f]{64})$/i);
      if (match) {
        const sha = match[1];
        const status = statusBySha.get(sha);
        if (!status) return new Response('not found', { status: 404 });
        return new Response(JSON.stringify({ sha256: sha, status }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };
    try {
      const response = await worker.fetch(
        new Request('https://moderation.admin.divine.video/admin/api/reconcile/age-restricted/preview', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token'
          },
          body: JSON.stringify({ limit: 10 })
        }),
        env
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      // Each bucket distinct — not collapsed into a single total.
      expect(body.counts.aligned).toBe(1);
      expect(body.counts.repairable_mismatch).toBe(1);
      expect(body.counts.skip_deleted).toBe(1);
      expect(body.counts.unexpected_state).toBe(1);
      expect(body.counts.skip_missing).toBe(0);
      expect(body.counts.read_failed).toBe(0);
      // Total across buckets equals total classified rows.
      const total = Object.values(body.counts).reduce((a, b) => a + b, 0);
      expect(total).toBe(4);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('GET /admin/api/recipient/resolve', () => {
  const HEX = '00000000000000000000000000000000000000000000000000000000000000ab';
  const NPUB = 'npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqz4s0z660k';

  it('resolves a bare hex pubkey', async () => {
    const res = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/recipient/resolve?input=' + HEX, {
        headers: { 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv({ ALLOW_DEV_ACCESS: 'true' }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pubkey: HEX, source: 'hex' });
  });

  it('decodes an npub', async () => {
    const res = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/recipient/resolve?input=' + NPUB, {
        headers: { 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv({ ALLOW_DEV_ACCESS: 'true' }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pubkey: HEX, source: 'npub' });
  });

  it('400s an invalid npub', async () => {
    const res = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/recipient/resolve?input=npub1notreal', {
        headers: { 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv({ ALLOW_DEV_ACCESS: 'true' }),
    );
    expect(res.status).toBe(400);
  });

  it('verifies a nip-05 via well-known', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ names: { alice: HEX } }) }));
    const res = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/recipient/resolve?input=alice@divine.video', {
        headers: { 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv({ ALLOW_DEV_ACCESS: 'true' }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ pubkey: HEX, source: 'nip05', address: 'alice@divine.video' });
    vi.unstubAllGlobals();
  });

  it('resolves a divine handle (@user.divine.video) to the subdomain identity with a friendly display', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ names: { _: HEX } }) }));
    const res = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/recipient/resolve?input=' + encodeURIComponent('@mjb.divine.video'), {
        headers: { 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv({ ALLOW_DEV_ACCESS: 'true' }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      pubkey: HEX,
      source: 'nip05',
      address: '_@mjb.divine.video',
      display: '@mjb.divine.video',
    });
    vi.unstubAllGlobals();
  });

  it('404s an unknown nip-05', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ names: {} }) }));
    const res = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/recipient/resolve?input=ghost@divine.video', {
        headers: { 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv({ ALLOW_DEV_ACCESS: 'true' }),
    );
    expect(res.status).toBe(404);
    vi.unstubAllGlobals();
  });

  it('400s empty input', async () => {
    const res = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/recipient/resolve', {
        headers: { 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv({ ALLOW_DEV_ACCESS: 'true' }),
    );
    expect(res.status).toBe(400);
  });
});

describe('GET /admin/api/messages/{pubkey} for an unknown pubkey', () => {
  it('returns 200 with an empty messages array (not 404)', async () => {
    const HEX = '00000000000000000000000000000000000000000000000000000000000000ab';
    const res = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/messages/' + HEX, {
        headers: { 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv({ ALLOW_DEV_ACCESS: 'true' }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messages: [] });
  });
});

describe('GET /admin/api/messages', () => {
  it('creates dm_conversation_read_state before the unread query joins it', async () => {
    // Same deploy-ordering guard as the /read route: getConversations LEFT
    // JOINs this table, so a deploy that lands before migration 012 would
    // otherwise break the whole conversation list, not just the badge.
    const prepared = [];
    const res = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/messages', {
        headers: { 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv({
        ALLOW_DEV_ACCESS: 'true',
        NOSTR_PRIVATE_KEY: 'deadbeef'.repeat(8),
        BLOSSOM_DB: createDbMock({ onPrepare: (sql) => prepared.push(sql) }),
      }),
    );
    expect(res.status).toBe(200);
    const createIndex = prepared.findIndex((sql) =>
      /CREATE TABLE IF NOT EXISTS\s+dm_conversation_read_state/i.test(sql),
    );
    const selectIndex = prepared.findIndex((sql) =>
      /LEFT JOIN dm_conversation_read_state/i.test(sql),
    );
    expect(createIndex).toBeGreaterThanOrEqual(0);
    expect(selectIndex).toBeGreaterThan(createIndex);
  });
});

describe('POST /admin/api/messages/{pubkey} when the send fails', () => {
  it('returns 502 with a reason instead of a silent success', async () => {
    const HEX = '00000000000000000000000000000000000000000000000000000000000000ab';
    // No NOSTR_PRIVATE_KEY in the env -> sendModeratorReply returns {sent:false},
    // so the route must surface the failure rather than report success.
    const res = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/messages/' + HEX, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-access-jwt-assertion': 'test-access-token' },
        body: JSON.stringify({ message: 'hello there' }),
      }),
      createEnv({ ALLOW_DEV_ACCESS: 'true' }),
    );
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBeTruthy();
  });
});

describe('POST /admin/api/messages/{pubkey}/read', () => {
  const HEX = '00000000000000000000000000000000000000000000000000000000000000ab';

  it('marks the conversation read and returns success', async () => {
    const prepared = [];
    const res = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/messages/' + HEX + '/read', {
        method: 'POST',
        headers: { 'cf-access-jwt-assertion': 'test-access-token' },
      }),
      createEnv({
        ALLOW_DEV_ACCESS: 'true',
        NOSTR_PRIVATE_KEY: 'deadbeef'.repeat(8),
        BLOSSOM_DB: createDbMock({ onPrepare: (sql) => prepared.push(sql) }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(prepared.some((sql) => sql.includes('dm_conversation_read_state'))).toBe(true);
  });

  it('creates dm_conversation_read_state before writing to it', async () => {
    // The deploy job runs on merge to main; `wrangler d1 migrations apply`
    // does not. Without this ensure the first request after a deploy would
    // fail with "no such table" until migration 012 was applied by hand.
    const prepared = [];
    await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/messages/' + HEX + '/read', {
        method: 'POST',
        headers: { 'cf-access-jwt-assertion': 'test-access-token' },
      }),
      createEnv({
        ALLOW_DEV_ACCESS: 'true',
        NOSTR_PRIVATE_KEY: 'deadbeef'.repeat(8),
        BLOSSOM_DB: createDbMock({ onPrepare: (sql) => prepared.push(sql) }),
      }),
    );
    const createIndex = prepared.findIndex((sql) =>
      /CREATE TABLE IF NOT EXISTS\s+dm_conversation_read_state/i.test(sql),
    );
    const insertIndex = prepared.findIndex((sql) =>
      /INSERT INTO dm_conversation_read_state/i.test(sql),
    );
    expect(createIndex).toBeGreaterThanOrEqual(0);
    expect(insertIndex).toBeGreaterThan(createIndex);
  });

  it('500s when no moderator signing key is configured, instead of silently no-op succeeding', async () => {
    const res = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/messages/' + HEX + '/read', {
        method: 'POST',
        headers: { 'cf-access-jwt-assertion': 'test-access-token' },
      }),
      createEnv({ ALLOW_DEV_ACCESS: 'true', NOSTR_PRIVATE_KEY: undefined }),
    );
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBeTruthy();
  });

  it('400s malformed read route shapes instead of inserting junk read state', async () => {
    const prepared = [];
    const res = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/messages/a/b/read', {
        method: 'POST',
        headers: { 'cf-access-jwt-assertion': 'test-access-token' },
      }),
      createEnv({
        ALLOW_DEV_ACCESS: 'true',
        NOSTR_PRIVATE_KEY: 'deadbeef'.repeat(8),
        BLOSSOM_DB: createDbMock({ onPrepare: (sql) => prepared.push(sql) }),
      }),
    );
    expect(res.status).toBe(400);
    expect(prepared.some((sql) => /INSERT INTO dm_conversation_read_state/i.test(sql))).toBe(false);
  });

  it('400s non-hex read-route pubkeys instead of inserting junk read state', async () => {
    const prepared = [];
    const res = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/messages/not-a-pubkey/read', {
        method: 'POST',
        headers: { 'cf-access-jwt-assertion': 'test-access-token' },
      }),
      createEnv({
        ALLOW_DEV_ACCESS: 'true',
        NOSTR_PRIVATE_KEY: 'deadbeef'.repeat(8),
        BLOSSOM_DB: createDbMock({ onPrepare: (sql) => prepared.push(sql) }),
      }),
    );
    expect(res.status).toBe(400);
    expect(prepared.some((sql) => /INSERT INTO dm_conversation_read_state/i.test(sql))).toBe(false);
  });
});

describe('DM filter routes', () => {
  const HEX = '00000000000000000000000000000000000000000000000000000000000000ab';
  const BASE = 'https://moderation.admin.divine.video/admin/api/messages';
  const KEY = 'deadbeef'.repeat(8);
  const authed = (method = 'GET') => ({ method, headers: { 'cf-access-jwt-assertion': 'test-access-token' } });
  const env = (extra = {}) => createEnv({ ALLOW_DEV_ACCESS: 'true', NOSTR_PRIVATE_KEY: KEY, ...extra });

  it('GET /admin/api/messages?filter=bogus returns 400 listing the allowed filters', async () => {
    const { CONVERSATION_FILTERS } = await import('./nostr/dm-store.mjs');
    const res = await worker.fetch(new Request(BASE + '?filter=bogus', authed()), env());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Unknown filter', allowed: CONVERSATION_FILTERS });
  });

  it('GET /admin/api/messages treats an empty filter as All and accepts a known one', async () => {
    expect((await worker.fetch(new Request(BASE + '?filter=', authed()), env())).status).toBe(200);
    expect((await worker.fetch(new Request(BASE + '?filter=waiting', authed()), env())).status).toBe(200);
  });

  it('GET /admin/api/messages ensures dm_conversation_reply_state before the query joins it', async () => {
    const prepared = [];
    const res = await worker.fetch(
      new Request(BASE, authed()),
      env({ BLOSSOM_DB: createDbMock({ onPrepare: (sql) => prepared.push(sql) }) }),
    );
    expect(res.status).toBe(200);
    const createIndex = prepared.findIndex((sql) =>
      /CREATE TABLE IF NOT EXISTS\s+dm_conversation_reply_state/i.test(sql));
    const selectIndex = prepared.findIndex((sql) =>
      /LEFT JOIN dm_conversation_reply_state/i.test(sql));
    expect(createIndex).toBeGreaterThanOrEqual(0);
    expect(selectIndex).toBeGreaterThan(createIndex);
  });

  it('GET /admin/api/messages ensures both DM state tables in one batch', async () => {
    const db = createDbMock();
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => Object.assign(prepare(sql), { sql });
    const batches = [];
    db.batch = async (statements) => { batches.push(statements.map((statement) => statement.sql)); return []; };
    const res = await worker.fetch(new Request(BASE, authed()), env({ BLOSSOM_DB: db }));
    expect(res.status).toBe(200);
    const ddl = batches.find((sqls) => sqls.some((sql) => /CREATE TABLE IF NOT EXISTS\s+dm_conversation_read_state/.test(sql)));
    expect(ddl).toBeDefined();
    expect(ddl.some((sql) => /CREATE TABLE IF NOT EXISTS\s+dm_conversation_reply_state/.test(sql))).toBe(true);
  });

  it('GET /admin/api/messages passes ?filter through to the conversations query', async () => {
    const run = async (query) => {
      const prepared = [];
      const res = await worker.fetch(
        new Request(BASE + query, authed()),
        env({ BLOSSOM_DB: createDbMock({ onPrepare: (sql) => prepared.push(sql) }) }),
      );
      expect(res.status).toBe(200);
      return prepared;
    };
    const filtered = await run('?filter=waiting');
    expect(filtered.some((sql) => /WHERE\s+flags\.waiting = 1/.test(sql))).toBe(true);
    const unfiltered = await run('?filter=');
    expect(unfiltered.some((sql) => /WHERE\s+flags\./.test(sql))).toBe(false);
  });

  it('GET /admin/api/messages/counts requires auth', async () => {
    const res = await worker.fetch(
      new Request(BASE + '/counts', { method: 'GET' }),
      createEnv({ NOSTR_PRIVATE_KEY: KEY }),
    );
    expect(res.status).toBe(401);
  });

  it('GET /admin/api/messages/counts returns counts, not an empty thread', async () => {
    const res = await worker.fetch(new Request(BASE + '/counts', authed()), env());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).not.toHaveProperty('messages');
    expect(Object.keys(body).sort()).toEqual(
      ['all', 'notices', 'outcomes', 'person', 'reports', 'waiting', 'warnings']);
  });

  it('GET /admin/api/messages/{pubkey}/state returns 200 for a never-messaged pubkey', async () => {
    const res = await worker.fetch(new Request(BASE + '/' + HEX + '/state', authed()), env());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ waiting: false, no_reply_needed_at: null });
  });

  for (const method of ['POST', 'DELETE']) {
    it(method + ' /no-reply-needed returns the success shape and touches dm_conversation_reply_state', async () => {
      const prepared = [];
      const res = await worker.fetch(
        new Request(BASE + '/' + HEX + '/no-reply-needed', authed(method)),
        env({ BLOSSOM_DB: createDbMock({ onPrepare: (sql) => prepared.push(sql) }) }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true, waiting: false, no_reply_needed_at: null });
      const createIndex = prepared.findIndex((sql) =>
        /CREATE TABLE IF NOT EXISTS\s+dm_conversation_reply_state/i.test(sql));
      const writeIndex = prepared.findIndex((sql) =>
        (method === 'POST' ? /INSERT/i : /DELETE/i).test(sql) && /dm_conversation_reply_state/i.test(sql));
      expect(createIndex).toBeGreaterThanOrEqual(0);
      expect(writeIndex).toBeGreaterThan(createIndex);
    });
  }

  const routes = [
    ['GET', '/state'],
    ['POST', '/no-reply-needed'],
    ['DELETE', '/no-reply-needed'],
  ];
  for (const [method, suffix] of routes) {
    it(method + ' ' + suffix + ' rejects a non-hex pubkey with 400', async () => {
      const prepared = [];
      const res = await worker.fetch(
        new Request(BASE + '/not-a-pubkey' + suffix, authed(method)),
        env({ BLOSSOM_DB: createDbMock({ onPrepare: (sql) => prepared.push(sql) }) }),
      );
      expect(res.status).toBe(400);
      expect(prepared.some((sql) => /dm_conversation_reply_state/i.test(sql))).toBe(false);
    });

    it(method + ' ' + suffix + ' requires auth', async () => {
      const res = await worker.fetch(
        new Request(BASE + '/' + HEX + suffix, { method }),
        createEnv({ NOSTR_PRIVATE_KEY: KEY }),
      );
      expect(res.status).toBe(401);
    });

    it(method + ' ' + suffix + ' returns 500 when NOSTR_PRIVATE_KEY is unset', async () => {
      const res = await worker.fetch(
        new Request(BASE + '/' + HEX + suffix, authed(method)),
        createEnv({ ALLOW_DEV_ACCESS: 'true', NOSTR_PRIVATE_KEY: undefined }),
      );
      expect(res.status).toBe(500);
      expect((await res.json()).error).toBeTruthy();
    });
  }

  const markWithBody = (body, db) => worker.fetch(
    new Request(BASE + '/' + HEX + '/no-reply-needed', {
      ...authed('POST'),
      headers: { ...authed('POST').headers, 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    env(db ? { BLOSSOM_DB: db } : {}),
  );

  it('POST /no-reply-needed hands seen_through_id to the mark', async () => {
    const db = createDbMock();
    const prepare = db.prepare.bind(db);
    let bound;
    db.prepare = (sql) => {
      const statement = prepare(sql);
      if (!/INSERT INTO dm_conversation_reply_state/i.test(sql)) return statement;
      const bind = statement.bind.bind(statement);
      statement.bind = (...args) => { bound = args; return bind(...args); };
      return statement;
    };
    expect((await markWithBody({ seen_through_id: 42 }, db)).status).toBe(200);
    expect(bound[1]).toBe(42);
  });

  for (const body of ['{"seen_through_id": 4', '[]', 'null']) {
    it('POST /no-reply-needed rejects the body ' + body + ' with 400', async () => {
      const res = await markWithBody(body);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/JSON object/);
    });
  }

  it('POST /no-reply-needed accepts the seen_through_id the page sends', async () => {
    const res = await markWithBody({ seen_through_id: 42 });
    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);
  });

  for (const bad of [-1, 1.5, '42', null]) {
    it('POST /no-reply-needed rejects seen_through_id ' + JSON.stringify(bad) + ' with 400', async () => {
      const res = await markWithBody({ seen_through_id: bad });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/seen_through_id/);
    });
  }
});

describe('GET /admin/api/dm-templates', () => {
  it('returns the creator-facing templates with rendered bodies', async () => {
    const res = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/dm-templates', {
        headers: { 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv({ ALLOW_DEV_ACCESS: 'true' }),
    );
    expect(res.status).toBe(200);
    const templates = await res.json();
    expect(templates.map(t => t.key)).toEqual(['PERMANENT_BAN', 'AGE_RESTRICTED', 'QUARANTINE', 'ACCOUNT_SUSPENDED', 'ACCOUNT_BANNED', 'ACCOUNT_RESTORED']);
    templates.forEach(t => {
      expect(typeof t.label).toBe('string');
      expect(typeof t.body).toBe('string');
      expect(t.body.length).toBeGreaterThan(0);
    });
  });

  it('threads video context into the body when sha256 is given', async () => {
    const sha = '22'.repeat(32);
    const res = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/dm-templates?sha256=' + sha, {
        headers: { 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv({ ALLOW_DEV_ACCESS: 'true' }),
    );
    const templates = await res.json();
    const ban = templates.find(t => t.key === 'PERMANENT_BAN');
    expect(ban.body).toContain('divine.video/video/' + sha);
  });
});

describe('community label sweep cron (#180)', () => {
  function createCommunityCronEnv({ enabled } = {}) {
    const kvStore = new Map();
    if (enabled) kvStore.set('community_labels_enabled', 'true');
    const env = createEnv({
      NOSTR_PRIVATE_KEY: 'a'.repeat(64),
      RELAY_POLLING_ENABLED: 'false',
      MODERATION_KV: {
        async get(key) { return kvStore.has(key) ? kvStore.get(key) : null; },
        async put(key, value) { kvStore.set(key, value); },
        async delete(key) { kvStore.delete(key); },
        async list() { return { keys: [], list_complete: true, cursor: null }; }
      }
    });
    return { env, kvStore };
  }

  it('does not run the sweep when the kill switch is off', async () => {
    communitySweepMocks.runCommunityLabelSweep.mockClear();
    const { env } = createCommunityCronEnv({ enabled: false });

    await worker.scheduled(
      { cron: '*/5 * * * *', scheduledTime: Date.now() },
      env,
      { waitUntil: () => {} }
    );

    expect(communitySweepMocks.runCommunityLabelSweep).not.toHaveBeenCalled();
  });

  it('runs the sweep when community_labels_enabled is true', async () => {
    communitySweepMocks.runCommunityLabelSweep.mockClear();
    const { env } = createCommunityCronEnv({ enabled: true });

    await worker.scheduled(
      { cron: '*/5 * * * *', scheduledTime: Date.now() },
      env,
      { waitUntil: () => {} }
    );

    expect(communitySweepMocks.runCommunityLabelSweep).toHaveBeenCalledTimes(1);
    const deps = communitySweepMocks.runCommunityLabelSweep.mock.calls[0][0];
    expect(deps.moderationPubkey).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof deps.publishLabel).toBe('function');
    expect(typeof deps.sendWarningDm).toBe('function');
  });
});

describe('GET /admin/api/community-strikes (#180)', () => {
  it('requires admin auth', async () => {
    const response = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/community-strikes'),
      createEnv({ ALLOW_DEV_ACCESS: 'false' })
    );

    expect(response.status).toBe(401);
  });

  it('returns the ranked strike summary for authenticated admins', async () => {
    communitySweepMocks.listStrikeSummary.mockResolvedValue([
      { creator_pubkey: 'c'.repeat(64), strikes: 4, last_at: 1700000000 }
    ]);

    const response = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/community-strikes?limit=10', {
        headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv()
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      creators: [{ creator_pubkey: 'c'.repeat(64), strikes: 4, last_at: 1700000000 }]
    });
    expect(communitySweepMocks.listStrikeSummary).toHaveBeenCalledWith(
      expect.anything(),
      { limit: 10 }
    );
  });
});

describe('GET /admin/api/community-strikes/:creatorPubkey (#180)', () => {
  const CREATOR = 'c'.repeat(64);

  it('requires admin auth', async () => {
    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/community-strikes/${CREATOR}`),
      createEnv({ ALLOW_DEV_ACCESS: 'false' })
    );

    expect(response.status).toBe(401);
  });

  it('rejects a non-hex creator pubkey', async () => {
    const response = await worker.fetch(
      new Request('https://moderation.admin.divine.video/admin/api/community-strikes/not-a-pubkey', {
        headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv()
    );

    expect(response.status).toBe(400);
    expect(communitySweepMocks.listStrikesForCreator).not.toHaveBeenCalled();
  });

  it('returns one SQL-paged page of strikes with paging metadata', async () => {
    communitySweepMocks.strikeCount.mockResolvedValue(25);
    communitySweepMocks.listStrikesForCreator.mockResolvedValue(
      Array.from({ length: 10 }, (_, i) => ({
        video_event_id: `${i}`.padEnd(64, 'a'),
        label: 'gambling',
        created_at: 1700000000 - i,
      }))
    );

    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/community-strikes/${CREATOR}?page=1&pageSize=10`, {
        headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv()
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const body = await response.json();
    expect(body).toMatchObject({
      creator_pubkey: CREATOR,
      page: 1,
      page_size: 10,
      total: 25,
      has_more: true,
    });
    expect(body.strikes).toHaveLength(10);
    expect(communitySweepMocks.listStrikesForCreator).toHaveBeenCalledWith(
      expect.anything(),
      { creatorPubkey: CREATOR, limit: 10, offset: 0 }
    );
  });

  it('reports has_more false on the last page', async () => {
    communitySweepMocks.strikeCount.mockResolvedValue(25);
    // Last page: offset 20 + 5 rows == total 25, so nothing remains.
    communitySweepMocks.listStrikesForCreator.mockResolvedValue(
      Array.from({ length: 5 }, (_, i) => ({
        video_event_id: 'e'.repeat(64),
        label: 'gambling',
        created_at: 1700000000 - i,
      }))
    );

    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/community-strikes/${CREATOR}?page=3&pageSize=10`, {
        headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv()
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ page: 3, total: 25, has_more: false });
    expect(body.strikes).toHaveLength(5);
  });

  it('clamps an oversized pageSize and offsets by page', async () => {
    communitySweepMocks.strikeCount.mockResolvedValue(500);
    communitySweepMocks.listStrikesForCreator.mockResolvedValue([]);

    const response = await worker.fetch(
      new Request(`https://moderation.admin.divine.video/admin/api/community-strikes/${CREATOR}?page=3&pageSize=5000`, {
        headers: { 'Cf-Access-Authenticated-User-Email': 'mod@divine.video', 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv()
    );

    expect(response.status).toBe(200);
    expect(communitySweepMocks.listStrikesForCreator).toHaveBeenCalledWith(
      expect.anything(),
      { creatorPubkey: CREATOR, limit: 200, offset: 400 }
    );
  });
});

describe('Admin auth-failure recovery (returnTo + re-auth)', () => {
  const ADMIN = 'https://moderation.admin.divine.video';

  it('redirects an unauthenticated page navigation to login, preserving the deep-link in returnTo', async () => {
    const response = await worker.fetch(
      new Request(`${ADMIN}/admin/dashboard?action=REVIEW`),
      createEnv()
    );

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location'));
    expect(location.pathname).toBe('/admin/login');
    // The original path AND query survive so re-auth lands back on the filtered view.
    expect(location.searchParams.get('returnTo')).toBe('/admin/dashboard?action=REVIEW&_reauth=1');
  });

  it('applies the same recovery to the swipe-review page', async () => {
    const response = await worker.fetch(
      new Request(`${ADMIN}/admin/review`),
      createEnv()
    );

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location'));
    expect(location.pathname).toBe('/admin/login');
    expect(location.searchParams.get('returnTo')).toBe('/admin/review?_reauth=1');
  });

  it('shows a re-auth interstitial instead of looping once re-auth was already attempted', async () => {
    const response = await worker.fetch(
      new Request(`${ADMIN}/admin/dashboard?action=REVIEW&_reauth=1`),
      createEnv()
    );

    // Not another redirect: breaking the edge-valid / worker-rejects loop.
    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('location')).toBeNull();
    const body = await response.text();
    expect(body).toContain('/admin/logout');
  });

  it('honors a safe same-origin returnTo on the login route', async () => {
    const returnTo = encodeURIComponent('/admin/dashboard?action=REVIEW');
    const response = await worker.fetch(
      new Request(`${ADMIN}/admin/login?returnTo=${returnTo}`),
      createEnv()
    );

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location'));
    expect(location.pathname).toBe('/admin/dashboard');
    expect(location.searchParams.get('action')).toBe('REVIEW');
  });

  it('rejects an off-site returnTo and falls back to the dashboard', async () => {
    for (const evil of [
      'https://evil.com/x',
      '//evil.com',
      '/\\evil.com',
      'javascript:alert(1)',
      '/notadmin/x',
      // Traversal inside the allowlist prefix still resolves outside it.
      '/admin/../../evil',
      '/admin/%2e%2e/x',
      '/admin/..//evil.com',
      // Non-page admin routes must not be re-auth landings.
      '/admin/logout',
      '/admin/api/videos'
    ]) {
      const response = await worker.fetch(
        new Request(`${ADMIN}/admin/login?returnTo=${encodeURIComponent(evil)}`),
        createEnv()
      );

      expect(response.status).toBe(302);
      const location = new URL(response.headers.get('location'));
      expect(location.host).toBe('moderation.admin.divine.video');
      expect(location.pathname).toBe('/admin/dashboard');
      expect(location.search).toBe('');
    }
  });

  it('still serves the dashboard HTML for an authenticated navigation', async () => {
    const response = await worker.fetch(
      new Request(`${ADMIN}/admin/dashboard?action=REVIEW`, {
        headers: { 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv()
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
  });

  it('leaves the JSON 401 contract intact for unauthenticated API requests', async () => {
    const response = await worker.fetch(
      new Request(`${ADMIN}/admin/api/videos?action=REVIEW`),
      createEnv()
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('location')).toBeNull();
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
  });

  it('does not loop when the _reauth marker is pre-seeded with a non-1 value', async () => {
    // A crafted/stale `_reauth` (any value) must trip the guard, not redirect
    // forever appending markers (ERR_TOO_MANY_REDIRECTS).
    const response = await worker.fetch(
      new Request(`${ADMIN}/admin/dashboard?_reauth=0`),
      createEnv()
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('location')).toBeNull();
  });

  it('strips the _reauth marker after a successful re-auth so later failures retry again', async () => {
    const response = await worker.fetch(
      new Request(`${ADMIN}/admin/dashboard?action=REVIEW&_reauth=1`, {
        headers: { 'cf-access-jwt-assertion': 'test-access-token' }
      }),
      createEnv()
    );

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location'));
    expect(location.pathname).toBe('/admin/dashboard');
    expect(location.searchParams.get('action')).toBe('REVIEW');
    expect(location.searchParams.has('_reauth')).toBe(false);
  });
});
