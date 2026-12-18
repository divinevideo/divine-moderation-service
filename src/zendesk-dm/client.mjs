// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Minimal Zendesk REST v2 client for the DM alerts: user and ticket lookup, create, update and safe update
// ABOUTME: Every call is bounded by one deadline that covers the body read, and errors never carry request bodies

const DEFAULT_TIMEOUT_MS = 10000;

export class ZendeskError extends Error {
  constructor(message, { status = null, retryAfterSec = null, code = null } = {}) {
    super(message);
    this.name = 'ZendeskError';
    // HTTP status, or null for a timeout or network failure.
    this.status = status;
    this.retryAfterSec = retryAfterSec;
    this.code = code;
  }
}

// A 4xx other than 429: Zendesk rejected this request. Anything else (a 429, a
// timeout or network failure with status null, a 5xx) is trouble on Zendesk's
// side or on the way there.
export function isClientError(err) {
  return err instanceof ZendeskError && err.status >= 400 && err.status < 500 && err.status !== 429;
}

// Zendesk is down or refusing us, so the rest of the tick would fail the same
// way and should stop: a 429, a timeout or network failure (status null), a
// 5xx, a 3xx (a redirect is never followed, and means the host is wrong), and
// 401/403 (bad credentials or a revoked token). Other 4xx are about one
// request, so the next one may well go through.
export function stopsTick(err) {
  return err instanceof ZendeskError && (!isClientError(err) || err.status === 401 || err.status === 403);
}

// A ticket that takes no more updates: gone (getTicket's null, which is only
// Zendesk's own RecordNotFound), closed, or deleted ('deleted' is checked in
// case Zendesk ever returns a soft-deleted ticket rather than a 404).
export function isFinished(live) {
  return !live || live.status === 'closed' || live.status === 'deleted';
}

// Sends `build(live)` as a safe update: Zendesk applies it only if the ticket
// has not changed since `live` was read, and otherwise answers 409 and applies
// nothing. On a 409 the ticket is read again and the update rebuilt from that
// read and sent once more; a second 409 throws. Returns the read the applied
// update was built from, or null if the re-read found the ticket finished
// (nothing was applied). Every other error is thrown as it is.
export async function safeUpdate(client, id, live, build) {
  for (let tries = 1; ; tries++) {
    try {
      await client.updateTicket(id, { ...build(live), safe_update: true, updated_stamp: live.updatedAt });
      return live;
    } catch (err) {
      if (!(err instanceof ZendeskError) || err.status !== 409 || tries >= 2) throw err;
    }
    live = await client.getTicket(id);
    if (isFinished(live)) return null;
  }
}

function parseRetryAfter(value) {
  if (value == null || !/^\s*\d+\s*$/.test(value)) return null;
  return parseInt(value, 10);
}

// A Zendesk subdomain is one DNS label. Anything else either breaks every
// call or, with a '/', '?' or '#', makes the URL below point at another host,
// which would then receive the Authorization header.
const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function isZendeskSubdomain(value) {
  return typeof value === 'string' && SUBDOMAIN.test(value);
}

export function createZendeskClient({ subdomain, email, token, fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  // The value is never put in the message: it is a secret binding.
  if (!isZendeskSubdomain(subdomain)) throw new Error('Zendesk subdomain must be one DNS label');
  const baseUrl = `https://${subdomain}.zendesk.com`;
  const authorization = `Basic ${btoa(`${email}/token:${token}`)}`;

  // One request. Returns { status, data }; throws ZendeskError for a non-2xx
  // (unless `allow(status, data)` accepts it), a timeout or a network failure.
  // Messages carry only the method, the path without its query string and the
  // status, so no request body, credential or external id reaches a log.
  async function request(method, path, { query, body, allow = () => false, expectBody } = {}) {
    const doFetch = fetchImpl || ((...args) => fetch(...args));
    const url = `${baseUrl}${path}${query ? `?${query}` : ''}`;
    const label = `Zendesk ${method} ${path}`;
    const timedOut = () => new ZendeskError(`${label} timed out after ${timeoutMs / 1000}s`);

    // Same deadline shape as postToRelayAdmin in src/index.mjs: the deadline
    // covers the body read, and it rejects on its own so it holds even where
    // the transport does not stop reading on the abort.
    const controller = new AbortController();
    let timeoutId;
    const deadline = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        controller.abort();
        reject(timedOut());
      }, timeoutMs);
    });
    deadline.catch(() => {});

    const headers = { Authorization: authorization, Accept: 'application/json' };
    // Manual: a redirect is never followed, so the Authorization header can't
    // be replayed to another host. The 3xx comes back as a response, which is
    // not ok and so throws below, carrying only its status.
    const init = { method, headers, signal: controller.signal, redirect: 'manual' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    let response;
    let text;
    try {
      response = await Promise.race([doFetch(url, init), deadline]);
      text = await Promise.race([response.text(), deadline]);
    } catch (err) {
      if (err instanceof ZendeskError) throw err;
      if (err?.name === 'AbortError') throw timedOut();
      throw new ZendeskError(`${label} failed: ${err?.name || 'network error'}`);
    } finally {
      clearTimeout(timeoutId);
    }

    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    const ok = response.status >= 200 && response.status < 300;
    if (!ok && !allow(response.status, data)) {
      throw new ZendeskError(`${label} failed: HTTP ${response.status}`, {
        status: response.status,
        retryAfterSec: parseRetryAfter(response.headers.get('Retry-After')),
        code: typeof data?.error === 'string' ? data.error : null
      });
    }
    // A 2xx whose body is empty, not JSON or missing the key the caller needs
    // (e.g. a gateway answering 200 with an HTML page) must not read as "not
    // found", or the sync would create a duplicate. Skipped for allowed
    // statuses such as a 404 the caller handles itself.
    if (expectBody && ok && !expectBody(data, text)) {
      throw new ZendeskError(`${label} failed: unexpected response body (HTTP ${response.status})`, {
        status: response.status
      });
    }
    return { status: response.status, data };
  }

  const idQuery = (externalId) => `external_id=${encodeURIComponent(externalId)}`;
  const hasArray = (key) => (data) => Array.isArray(data?.[key]);
  const hasId = (key) => (data) => data?.[key]?.id != null;

  return {
    async findUserByExternalId(externalId) {
      const { data } = await request('GET', '/api/v2/users/search.json', { query: idQuery(externalId), expectBody: hasArray('users') });
      const user = data?.users?.[0];
      return user ? { id: user.id } : null;
    },

    async createEndUser({ name, externalId }) {
      const { data } = await request('POST', '/api/v2/users.json', {
        body: { user: { name, external_id: externalId, role: 'end-user' } },
        expectBody: hasId('user')
      });
      return { id: data.user.id };
    },

    async findTicketByExternalId(externalId) {
      const { data } = await request('GET', '/api/v2/tickets.json', { query: idQuery(externalId), expectBody: hasArray('tickets') });
      const ticket = data?.tickets?.[0];
      return ticket ? { id: ticket.id, status: ticket.status } : null;
    },

    // null only when Zendesk itself says the ticket does not exist. Any other
    // 404 (an HTML page from a wrong subdomain or a gateway) throws, so a
    // misconfigured host can't make every mapped ticket look deleted.
    // updatedAt is the stamp for a safe update (safe_update + updated_stamp),
    // which Zendesk refuses with a 409 if the ticket changed since this read.
    async getTicket(id) {
      const { status, data } = await request('GET', `/api/v2/tickets/${encodeURIComponent(id)}.json`, {
        allow: (code, body) => code === 404 && body?.error === 'RecordNotFound',
        expectBody: hasId('ticket')
      });
      if (status === 404) return null;
      const { ticket } = data;
      return {
        id: ticket.id,
        status: ticket.status,
        tags: Array.isArray(ticket.tags) ? ticket.tags : [],
        updatedAt: ticket.updated_at,
        requesterId: ticket.requester_id ?? null
      };
    },

    async createTicket(ticket) {
      const { data } = await request('POST', '/api/v2/tickets.json', { body: { ticket }, expectBody: hasId('ticket') });
      return { id: data.ticket.id };
    },

    // An empty body (or a 204) is fine. Anything else must be the updated
    // ticket: a gateway's 200 HTML page must not count as a delivered note.
    async updateTicket(id, ticket) {
      await request('PUT', `/api/v2/tickets/${encodeURIComponent(id)}.json`, {
        body: { ticket },
        expectBody: (data, text) => !text?.trim() || hasId('ticket')(data)
      });
    }
  };
}
