// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: Looks up which pubkeys the relay has banned or suspended (NIP-86 via relay-manager) for ticket tags
// ABOUTME: Returns a lookup function; any failure degrades to 'unknown' for every pubkey and never throws

import { getRelayAdminUrl, getRelayAdminHeaders, resolveSecret } from '../relay-admin-transport.mjs';

// This makes its own small relay-manager call instead of reusing
// postToRelayAdmin: that helper is private to src/index.mjs, and importing
// index.mjs from here would break the seam that lets this module be extracted
// into its own app. The transport rule is the same one
// src/moderation/private-report-intake.mjs uses: the RELAY_ADMIN service
// binding with the shared X-Admin-Key when bound, else the public edge through
// Cloudflare Access. The shared key is never sent across the public edge.

const DEFAULT_TIMEOUT_MS = 10000;
const RELAY_RPC_PATH = '/api/relay-rpc';

async function resolveTransport(env) {
  const url = `${getRelayAdminUrl(env)}${RELAY_RPC_PATH}`;
  const binding = env.RELAY_ADMIN || null;
  if (!binding) {
    return { url, binding: null, headers: getRelayAdminHeaders(env) };
  }
  const adminKey = await resolveSecret(env.RELAY_ADMIN_API_KEY);
  return {
    url,
    binding,
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': adminKey || '' },
  };
}

// One NIP-86 list call. Returns the set of lowercase hex pubkeys; throws on
// any failure. The deadline covers the body read and rejects on its own, so it
// holds even where the transport does not stop reading on the abort.
async function fetchPubkeyList(transport, method, timeoutMs) {
  const controller = new AbortController();
  let timeoutId;
  const deadline = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      reject(new Error(`${method} timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
  });
  deadline.catch(() => {});

  try {
    const init = {
      method: 'POST',
      headers: transport.headers,
      body: JSON.stringify({ method, params: [] }),
      redirect: 'manual',
      signal: controller.signal,
    };
    const response = await Promise.race([
      transport.binding ? transport.binding.fetch(transport.url, init) : fetch(transport.url, init),
      deadline,
    ]);
    const text = await Promise.race([response.text(), deadline]);

    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (response.status !== 200 || data?.success !== true || !Array.isArray(data.result)) {
      throw new Error(`${method} failed: HTTP ${response.status}`);
    }

    const pubkeys = new Set();
    for (const item of data.result) {
      const hex = typeof item === 'string' ? item : item?.pubkey;
      if (typeof hex === 'string' && hex) pubkeys.add(hex.toLowerCase());
    }
    return pubkeys;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Fetch the relay's banned and suspended pubkeys once and return a lookup.
 * Precedence: banned, then suspended, then active. If either call fails the
 * lookup answers 'unknown' for every pubkey. Never throws.
 *
 * @returns {Promise<(hex: string) => 'active'|'suspended'|'banned'|'unknown'>}
 */
export async function loadAccountStatus(env, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  try {
    const transport = await resolveTransport(env);
    const [banned, suspended] = await Promise.all([
      fetchPubkeyList(transport, 'listbannedpubkeys', timeoutMs),
      fetchPubkeyList(transport, 'listsuspendedpubkeys', timeoutMs),
    ]);
    return (hex) => {
      const key = String(hex).toLowerCase();
      if (banned.has(key)) return 'banned';
      if (suspended.has(key)) return 'suspended';
      return 'active';
    };
  } catch (err) {
    // The error text carries the method and status only, never a pubkey.
    console.warn(`[ZENDESK-DM] account status lookup failed, tagging tickets unknown: ${err?.message || err?.name || 'error'}`);
    return () => 'unknown';
  }
}
