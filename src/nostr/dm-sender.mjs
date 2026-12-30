// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: NIP-17 encrypted DM sender for moderation notifications
// ABOUTME: Sends gift-wrapped DMs to content creators about moderation actions

import { wrapEvent } from 'nostr-tools/nip17';
import { hexToBytes } from '@noble/hashes/utils';
import { getPublicKey } from 'nostr-tools/pure';
import { logDm, computeConversationId } from './dm-store.mjs';
import { parseRelayOverride, MAX_RELAYS } from './relay-override.mjs';
import { accountNotice, buildSuspensionMessage } from './suspension-message.mjs';

// Cache moderator keys per env object to avoid re-decoding
const keyCache = new WeakMap();

const DEFAULT_RELAYS = [
  'wss://relay.damus.io',
  'wss://relay.primal.net',
  'wss://nos.lol',
];

const DIVINE_RELAY = 'wss://relay.divine.video';

const RATE_LIMIT_WINDOW_SEC = 60;
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_TTL_SEC = 120;
// The account notices sendModerationDM sends without checking the rate limit.
// Listed by name rather than matched by prefix, so a new ACCOUNT_* template
// stays rate limited unless someone adds it here.
const RATE_LIMIT_EXEMPT_ACTIONS = new Set([
  'ACCOUNT_SUSPENDED',
  'ACCOUNT_SUSPENSION_CHANGED',
  'ACCOUNT_BANNED',
  'ACCOUNT_RESTORED',
]);
const RELAY_TIMEOUT_MS = 5000;

// --- Message Templates ---

const FOOTER = 'Learn more about our content policies: divine.video/terms | about.divine.video/faqs/ | divine.video/support';

// Format helpers for optional metadata
const contentSubject = (title, fallback = 'Your content') =>
  title ? `Your video "${title}"` : fallback;
const postedDate = (publishedAt) =>
  publishedAt ? ` (posted ${formatDate(publishedAt)})` : '';
const contentLink = (sha256) =>
  sha256 ? `\ndivine.video/video/${sha256}\n` : '\n';

function formatDate(dateStr) {
  try {
    const d = new Date(dateStr);
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  } catch { return dateStr; }
}

// An ISO-8601 instant: a full date and time with an explicit zone (Z or an
// offset). Date.parse alone is not enough: V8 reads 'hello 2' as 1 February
// 2001, a zone-less string as local time, and 30 February as 2 March, and any
// of those would put a wrong date in a user's message.
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Parse an ISO-8601 instant to epoch milliseconds.
 * @param {unknown} value
 * @returns {number|null} null unless value is a parseable ISO-8601 instant string
 */
export function parseIsoInstant(value) {
  const match = typeof value === 'string' ? ISO_INSTANT.exec(value) : null;
  if (!match) return null;
  // The calendar date as written must exist: setUTCFullYear rolls an impossible
  // day over, so a round-trip that changes month or day means it was not real.
  // Not Date.UTC, which reads years 0-99 as 1900-1999 and so would refuse
  // 0000-02-29, a real leap day, because 1900 is not a leap year.
  const [, y, m, d] = match.map(Number);
  const day = new Date(0);
  day.setUTCFullYear(y, m - 1, d);
  // Month alone is enough: a day overflow rolls into the next month, and month
  // 00 or 13 rolls into another year.
  if (day.getUTCMonth() !== m - 1) return null;
  // Date.parse returns NaN for what the pattern allows but no clock has: hour
  // 25, minute or second 60, an offset like +24:00. NaN must not reach a message.
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * Format a suspension end time for a user message, e.g.
 * "Tuesday 24 November 2026 at 14:00 UTC". A part-minute end is rounded up to
 * the next whole minute, so the message never names a time before the true end.
 * Uses getUTC* and fixed English names rather than Intl, whose separators vary
 * between runtimes; day, written-out month and year is unambiguous to any reader.
 * @param {string} iso - ISO-8601 instant
 * @returns {string|null} null when the value doesn't parse
 */
export function formatEndTime(iso) {
  const ms = parseIsoInstant(iso);
  if (ms === null) return null;
  // Date.parse truncates sub-millisecond digits. On an apparent minute
  // boundary those digits can still make the instant part of that minute.
  const truncatedFraction = ms % 60000 === 0 && /\.\d{3}\d*[1-9]/.test(iso);
  const d = new Date(Math.ceil((ms + (truncatedFraction ? 1 : 0)) / 60000) * 60000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} at ${hh}:${mm} UTC`;
}

// Whether the caller gave an end time at all, readable or not. A given end rules out a withdrawal.
const isEndGiven = (endsAt) => endsAt !== undefined && endsAt !== null && endsAt !== '';

const TEMPLATES = {
  PERMANENT_BAN: (reason, sha256, title, publishedAt) =>
    `${contentSubject(title)}${postedDate(publishedAt)} was removed because it was found to ${reason}.\n\nIf you believe this was a mistake, you can reply to this message to appeal.\n${contentLink(sha256)}\n${FOOTER}`,

  AGE_RESTRICTED: (reason, sha256, title, publishedAt) =>
    `${contentSubject(title)}${postedDate(publishedAt)} has been age-restricted because it was found to ${reason}. It's still available, but only visible to viewers who have confirmed their age.\n${contentLink(sha256)}\n${FOOTER}`,

  // QUARANTINE intentionally ignores reason — the message is generic per spec.
  // Mentions the 24-hour SLA and reassures the creator that the video is
  // still visible to them via direct link / their profile when signed in,
  // since the relay-side hide otherwise looks like a silent shadow-ban.
  QUARANTINE: (_reason, sha256, title, publishedAt) =>
    `${contentSubject(title)}${postedDate(publishedAt)} is currently under review by our moderation team. A human moderator will take a look within 24 hours and either restore it or contact you with next steps.\n\nUntil then, the video is hidden from public feeds but still visible to you via the direct link below or from your profile when you're signed in. If you'd like to provide context, you can reply to this message.\n${contentLink(sha256)}\n${FOOTER}`,

  // Account-level suspension — no content link, not content-specific.
  // Used by relay-manager when banning a user's pubkey.
  // Account templates take the end time as their 5th parameter. getMessageForAction
  // passes only 4, so it gets the undated wording, as does an end time that doesn't parse.
  // Every account notice closes like the suspension message (accountNotice, #258).
  ACCOUNT_SUSPENDED: (_reason, _sha256, _title, _publishedAt, endsAt) => {
    const when = endsAt ? formatEndTime(endsAt) : null;
    return accountNotice(`Your account has been suspended${when ? ` until ${when}` : ''} for violating Divine's content policies.`);
  },

  // A running suspension's end time changed, or was withdrawn. Either needs a parseable
  // end time or an explicit withdrawal: with neither there is nothing true to say, so
  // there is no message. A stated end time wins over a withdrawal, so a message never
  // names a date and takes it back. The withdrawal wording is a fixed, approved text:
  // it is the one place a person learns an end date they were told no longer applies.
  // It says the account is suspended, not only that the date is gone: the person may have
  // been told something else since the date (restored by an age-review clear, or banned),
  // and the withdrawal can be the only message for the suspension that now stands.
  // Not in COMPOSE_TEMPLATES, since a hand-composed message has neither.
  ACCOUNT_SUSPENSION_CHANGED: (_reason, _sha256, _title, _publishedAt, endsAt, endWithdrawn) => {
    // A given end is never a withdrawal: dated text if it parses, otherwise nothing.
    const given = isEndGiven(endsAt);
    const when = given ? formatEndTime(endsAt) : null;
    const headline = given
      ? (when ? `Your suspension now ends on ${when}.` : null)
      : endWithdrawn === true ? 'Your account is suspended and no longer has a set end date.' : null;
    return headline ? accountNotice(headline) : null;
  },

  // Account-level permanent ban: no content link, not content-specific.
  // Distinct from ACCOUNT_SUSPENDED: signals the action is permanent.
  ACCOUNT_BANNED: () =>
    accountNotice("Your account has been banned for violating Divine's content policies. This is a permanent action."),

  // Fixed text only. A question is not an enforcement notice and stays rate limited.
  ACCOUNT_AGE_CHECK: () =>
    accountNotice('Are you 16 or older? Divine accounts are for people aged 16 and up.', {
      contested: false,
      paragraphs: [
        'Please use Contact Support in the Divine app to tell us “I’m 16 or older” or “I’m under 16”. You can also email contact@divine.video. Please leave out your birth date, ID and photos.',
      ],
    }),

  // Account-level restoration: no content link, and nothing to contest.
  // Sent when a previously suspended/banned account is reinstated.
  ACCOUNT_RESTORED: () =>
    accountNotice('Your account has been restored and you can use Divine again.', { contested: false }),

  REPORT_OUTCOME_ACTION: (outcome, sha256, title, publishedAt, reportedAt) =>
    `Thanks for your report. We've reviewed ${contentSubject(title, 'the reported content')}${postedDate(publishedAt)} and it has been ${outcome}.${reportedAt ? ` You reported this content on ${formatDate(reportedAt)}.` : ''}\n${contentLink(sha256)}\nIf you have questions, you can reply to this message.\n\n${FOOTER}`,

  REPORT_OUTCOME_NO_ACTION: (sha256, title, publishedAt, reportedAt) =>
    `Thanks for your report. We've reviewed ${contentSubject(title, 'the reported content')}${postedDate(publishedAt)} and no action was taken at this time.${reportedAt ? ` You reported this content on ${formatDate(reportedAt)}.` : ''}\n${contentLink(sha256)}\nIf you disagree with this outcome, you can reply to this message.\n\n${FOOTER}`,

  COMMUNITY_MISLABEL_WARNING: (strikeCount, sha256) =>
    `Heads up from Divine moderation: your account has ${strikeCount} content-warning strikes. Community consensus applied warning labels to videos you posted without them. Please add content warnings when sharing sensitive content. Repeated omissions are reviewed by our moderators and can lead to account restrictions.\n\nIf you believe this was a mistake, you can reply to this message to appeal.\n${contentLink(sha256)}\n${FOOTER}`,
};

// Per-action default reasons so AGE_RESTRICTED gets its own fallback text
const DEFAULT_REASONS = {
  PERMANENT_BAN: 'violate Divine\'s content policies',
  AGE_RESTRICTED: 'contain material that may not be suitable for all audiences',
  QUARANTINE: '', // QUARANTINE template ignores reason
};

// --- Category-Specific Templates ---
// NOTE: `policy` URLs are retained for future use but intentionally not included
// in DM text until those pages exist. See 2026-03-19-dm-alignment-design.md.

const CATEGORY_TEMPLATES = {
  nudity: {
    reason: 'contain sexual or nude content',
    policy: 'https://divine.video/policies#sexual-content',
  },
  ai_generated: {
    reason: 'contain AI-generated content without disclosure',
    policy: 'https://divine.video/policies#ai-content',
  },
  deepfake: {
    reason: 'contain deepfake or manipulated media',
    policy: 'https://divine.video/policies#manipulated-media',
  },
  offensive: {
    reason: 'contain offensive or hateful content',
    policy: 'https://divine.video/policies#hate-speech',
  },
  self_harm: {
    reason: 'depict self-harm',
    policy: 'https://divine.video/policies#self-harm',
    extra: '\n\nIf you or someone you know is struggling, please reach out. International crisis lines: helpguide.org/find-help | suicide.org/international-suicide-hotlines.html — In the US/Canada, call or text 988.',
  },
  scam: {
    reason: 'contain fraudulent or scam content',
    policy: 'https://divine.video/policies#fraud',
  },
};

/**
 * Select a category-specific template for a moderation action.
 * Falls back to generic reason if no category match.
 * @param {string} action - A TEMPLATES key (PERMANENT_BAN, AGE_RESTRICTED, QUARANTINE, ACCOUNT_SUSPENDED, ACCOUNT_SUSPENSION_CHANGED, ACCOUNT_BANNED, ACCOUNT_RESTORED, REPORT_OUTCOME_*). ACCOUNT_* actions short-circuit category logic.
 * @param {string|null} reason - Ignored when category matches. When used as fallback,
 *   must be a sentence completion after "was found to" (e.g., "violate content policies").
 *   Caller-provided freeform reasons are overridden by per-action defaults when no category matches.
 * @param {string|null} categories - JSON string of categories or plain category string
 * @param {string|null} sha256 - Content hash for divine.video link
 * @param {string|null} title - Content title for identification (e.g., "My cool video")
 * @param {string|null} publishedAt - ISO date when content was published
 * @param {string|null} endsAt - ISO-8601 suspension end; read only by ACCOUNT_SUSPENDED and ACCOUNT_SUSPENSION_CHANGED
 * @param {boolean} endWithdrawn - ACCOUNT_SUSPENSION_CHANGED, or ACCOUNT_SUSPENDED with suspension: say the suspension no longer has an end date (ignored when endsAt is given)
 * @param {Object|null} suspension - ACCOUNT_SUSPENDED only: parseSuspension's result; replaces the template's text
 * @returns {string|null} Message text, or null if action has no template or its template has
 *   nothing to say (ACCOUNT_SUSPENSION_CHANGED without a valid endsAt or a withdrawal)
 */
export function selectTemplate(action, reason, categories, sha256, title = null, publishedAt = null, endsAt = null, endWithdrawn = false, suspension = null) {
  // Account-level actions (ACCOUNT_BANNED / ACCOUNT_SUSPENDED /
  // ACCOUNT_SUSPENSION_CHANGED / ACCOUNT_RESTORED) are not content-specific:
  // they take no category, and category `extra` text (e.g. self-harm crisis
  // lines) must never be spliced into an account notice.
  if (typeof action === 'string' && action.startsWith('ACCOUNT_')) {
    if (action === 'ACCOUNT_SUSPENDED' && suspension) {
      // As in ACCOUNT_SUSPENSION_CHANGED, a given end is never a withdrawal, even one that doesn't parse.
      const withdrawn = !isEndGiven(endsAt) && endWithdrawn === true;
      return buildSuspensionMessage(suspension, { endsText: formatEndTime(endsAt), endWithdrawn: withdrawn });
    }
    const accountTemplate = TEMPLATES[action];
    return accountTemplate ? accountTemplate(null, null, null, null, endsAt, endWithdrawn) : null;
  }

  let categoryInfo = null;
  if (categories && typeof categories === 'string') {
    try {
      const parsed = JSON.parse(categories);
      for (const cat of Object.keys(parsed)) {
        if (CATEGORY_TEMPLATES[cat]) {
          categoryInfo = CATEGORY_TEMPLATES[cat];
          break;
        }
      }
    } catch { /* not JSON, try as plain string */ }
    if (!categoryInfo && CATEGORY_TEMPLATES[categories]) {
      categoryInfo = CATEGORY_TEMPLATES[categories];
    }
  }

  // Category reason takes priority. Caller-provided reason is ignored because it may not
  // fit the "was found to {reason}" grammar (e.g., "Manual moderator action").
  // Per-action defaults provide grammatically correct fallbacks.
  const specificReason = categoryInfo?.reason || DEFAULT_REASONS[action] || 'violate Divine\'s content policies';
  const extra = categoryInfo?.extra || '';

  const template = TEMPLATES[action];
  if (!template) return null;

  const body = template(specificReason, sha256, title, publishedAt);

  return extra ? body.replace(`\n${FOOTER}`, `${extra}\n\n${FOOTER}`) : body;
}

/**
 * Get message text for a given moderation action.
 * @param {string} action - A TEMPLATES key (PERMANENT_BAN, AGE_RESTRICTED, QUARANTINE, ACCOUNT_SUSPENDED, ACCOUNT_SUSPENSION_CHANGED, ACCOUNT_BANNED, ACCOUNT_RESTORED, REPORT_OUTCOME_*).
 *   Passes no end time, so ACCOUNT_SUSPENDED keeps its no-end wording and ACCOUNT_SUSPENSION_CHANGED returns null.
 * @param {string} reason
 * @returns {string|null} Message text, or null if action has no template or is ACCOUNT_SUSPENSION_CHANGED
 */
export function getMessageForAction(action, reason = 'violate Divine\'s content policies', sha256 = null, title = null, publishedAt = null) {
  const template = TEMPLATES[action];
  return template ? template(reason, sha256, title, publishedAt) : null;
}

/**
 * Get report outcome message text.
 * @param {string} action - The moderation action (PERMANENT_BAN, AGE_RESTRICTED, SAFE, DISMISS, etc.)
 * @param {string} sha256 - Content hash for divine.video link
 * @param {string|null} title - Content title
 * @param {string|null} publishedAt - ISO date when content was published
 * @param {string|null} reportedAt - ISO date when the report was filed
 * @returns {string}
 */
export function getReportOutcomeMessage(action, sha256 = null, title = null, publishedAt = null, reportedAt = null) {
  const ACTION_OUTCOMES = {
    PERMANENT_BAN: 'removed',
    AGE_RESTRICTED: 'age-restricted. It\'s now only visible to viewers who have confirmed their age',
  };

  const outcome = ACTION_OUTCOMES[action];

  if (outcome) {
    return TEMPLATES.REPORT_OUTCOME_ACTION(outcome, sha256, title, publishedAt, reportedAt);
  }
  return TEMPLATES.REPORT_OUTCOME_NO_ACTION(sha256, title, publishedAt, reportedAt);
}

/**
 * Get the automated creator warning for community-applied content warnings.
 *
 * @param {number} strikeCount - Current strike count for the creator
 * @param {string|null} sha256 - Content hash for conversation threading/linking
 * @returns {string}
 */
export function getCommunityStrikeWarningMessage(strikeCount, sha256 = null) {
  return TEMPLATES.COMMUNITY_MISLABEL_WARNING(strikeCount, sha256);
}

// --- Manual compose templates ---
// Creator-facing templates a moderator may pre-fill when composing by hand.
// Excludes REPORT_OUTCOME_* (reporter-facing auto-sends with a different signature).
// Single source of truth: these reuse TEMPLATES/selectTemplate verbatim.
export const COMPOSE_TEMPLATES = [
  { key: 'PERMANENT_BAN', label: 'Content removed' },
  { key: 'AGE_RESTRICTED', label: 'Content age-restricted' },
  { key: 'QUARANTINE', label: 'Content under review' },
  { key: 'ACCOUNT_SUSPENDED', label: 'Account suspended' },
  { key: 'ACCOUNT_BANNED', label: 'Account banned' },
  { key: 'ACCOUNT_RESTORED', label: 'Account restored' },
];

/**
 * Render a compose template to editable text. Null-safe for compose with no video.
 * @param {string} key - one of COMPOSE_TEMPLATES[].key
 * @param {{category?: string|null, sha256?: string|null, title?: string|null, publishedAt?: string|null}} [opts]
 * @returns {string|null} rendered body, or null for an unknown key or one with no text
 *   to render without an end time (ACCOUNT_SUSPENSION_CHANGED, deliberately not a compose key)
 */
export function renderComposeTemplate(key, opts = {}) {
  const { category = null, sha256 = null, title = null, publishedAt = null } = opts;
  if (!TEMPLATES[key] || key === 'ACCOUNT_AGE_CHECK') return null;
  return selectTemplate(key, null, category, sha256, title, publishedAt);
}

// --- Key Management ---

/**
 * Get moderator signing keys from NOSTR_PRIVATE_KEY env var (hex).
 * Results are cached per env object via WeakMap.
 * @param {Object} env
 * @returns {{ privateKey: Uint8Array, publicKey: string }}
 */
export function getModeratorKeys(env) {
  if (keyCache.has(env)) {
    return keyCache.get(env);
  }

  if (!env.NOSTR_PRIVATE_KEY) {
    throw new Error('NOSTR_PRIVATE_KEY not configured');
  }

  const privateKey = hexToBytes(env.NOSTR_PRIVATE_KEY);
  const publicKey = getPublicKey(privateKey);
  const keys = { privateKey, publicKey };
  keyCache.set(env, keys);
  return keys;
}

// --- Rate Limiting ---

/**
 * Check and update rate limit for a recipient.
 * @param {string} recipientPubkey
 * @param {Object} env - must have KV binding (MODERATION_KV)
 * @returns {Promise<boolean>} true if within limits, false if rate limited
 */
export async function checkRateLimit(recipientPubkey, env) {
  if (!env.MODERATION_KV) {
    // If KV not available, allow the message (fail open)
    console.warn('[DM] MODERATION_KV not bound, skipping rate limit check');
    return true;
  }

  const key = `dm-ratelimit:${recipientPubkey}`;
  const now = Math.floor(Date.now() / 1000);

  try {
    const raw = await env.MODERATION_KV.get(key);
    let timestamps = raw ? JSON.parse(raw) : [];

    // Filter to timestamps within the window
    timestamps = timestamps.filter((ts) => now - ts < RATE_LIMIT_WINDOW_SEC);

    if (timestamps.length >= RATE_LIMIT_MAX) {
      console.warn(`[DM] Rate limited: ${recipientPubkey.substring(0, 16)}... (${timestamps.length} DMs in last ${RATE_LIMIT_WINDOW_SEC}s)`);
      return false;
    }

    return true;
  } catch (err) {
    console.error('[DM] Rate limit check failed:', err.message);
    // Fail open
    return true;
  }
}

/**
 * Record a sent DM in the rate limit window.
 */
async function recordRateLimit(recipientPubkey, env) {
  if (!env.MODERATION_KV) return;

  const key = `dm-ratelimit:${recipientPubkey}`;
  const now = Math.floor(Date.now() / 1000);

  try {
    const raw = await env.MODERATION_KV.get(key);
    let timestamps = raw ? JSON.parse(raw) : [];
    timestamps = timestamps.filter((ts) => now - ts < RATE_LIMIT_WINDOW_SEC);
    timestamps.push(now);

    await env.MODERATION_KV.put(key, JSON.stringify(timestamps), {
      expirationTtl: RATE_LIMIT_TTL_SEC,
    });
  } catch (err) {
    console.error('[DM] Failed to record rate limit:', err.message);
  }
}

// --- Relay Discovery ---

/**
 * Discover relays a user reads from, via kind 10002 (NIP-65 relay list).
 * Checks KV cache first, then queries relay.divine.video.
 * Always includes relay.divine.video. Caps at MAX_RELAYS.
 *
 * When `DM_RELAY_URLS` is set it short-circuits all of that and becomes the
 * exact publish target list. See parseRelayOverride.
 *
 * @param {string} pubkey - Hex pubkey of user
 * @param {Object} env
 * @returns {Promise<string[]>} Relay URLs
 */
export async function discoverUserRelays(pubkey, env) {
  // A configured override is the complete target list: no cache read, no
  // kind-10002 discovery, no implicit DIVINE_RELAY. Both of those would
  // otherwise reintroduce a production relay, which is the whole thing this
  // exists to prevent.
  const override = parseRelayOverride(env);
  if (override.length > 0) {
    console.log(`[DM] Using DM_RELAY_URLS override (${override.length} relays)`);
    return override;
  }

  // Check KV cache
  if (env.MODERATION_KV) {
    try {
      const cached = await env.MODERATION_KV.get(`relay-list:${pubkey}`);
      if (cached) {
        const relays = JSON.parse(cached).slice(0, MAX_RELAYS);
        // An empty cached list would mean publishing to zero relays, which the
        // send path reads as success===0 and (with no rejections) misclassifies
        // as an ambiguous outcome. Fall through to discovery, which always
        // includes the divine relay, rather than ever returning [].
        if (relays.length > 0) {
          console.log(`[DM] Using cached relay list for ${pubkey.substring(0, 16)}... (${relays.length} relays)`);
          return relays;
        }
      }
    } catch (err) {
      console.error('[DM] Failed to read relay cache:', err.message);
    }
  }

  // Query relay.divine.video for kind 10002
  let discoveredRelays = [];
  try {
    discoveredRelays = await queryRelayList(pubkey, env);
  } catch (err) {
    console.error(`[DM] Failed to discover relays for ${pubkey.substring(0, 16)}...:`, err.message);
  }

  // Build final list: discovered read relays + divine relay + defaults as fallback
  let relays;
  if (discoveredRelays.length > 0) {
    relays = [...new Set([DIVINE_RELAY, ...discoveredRelays])];
  } else {
    relays = [...new Set([DIVINE_RELAY, ...DEFAULT_RELAYS])];
  }

  // Cap at MAX_RELAYS
  relays = relays.slice(0, MAX_RELAYS);

  // Cache in KV (24h TTL)
  if (env.MODERATION_KV) {
    try {
      await env.MODERATION_KV.put(`relay-list:${pubkey}`, JSON.stringify(relays), {
        expirationTtl: 86400, // 24 hours
      });
    } catch (err) {
      console.error('[DM] Failed to cache relay list:', err.message);
    }
  }

  return relays;
}

/**
 * Query a relay for kind 10002 (NIP-65 relay list metadata) for a pubkey.
 * Returns read relay URLs extracted from 'r' tags.
 */
async function queryRelayList(pubkey, env) {
  return new Promise((resolve, reject) => {
    let ws;
    const timeout = setTimeout(() => {
      if (ws) {
        try { ws.close(); } catch (_) { /* ignore */ }
      }
      resolve([]); // Timeout -> return empty, don't reject
    }, RELAY_TIMEOUT_MS);

    try {
      // Workers' WebSocket takes only a subprotocol string/array as the 2nd arg;
      // an options/headers object throws "protocol header token is invalid" and
      // the connection silently fails. Connect with the URL alone.
      ws = new WebSocket(DIVINE_RELAY);
      const relays = [];
      let resolved = false;

      ws.addEventListener('open', () => {
        const subscriptionId = Math.random().toString(36).substring(7);
        ws.send(JSON.stringify([
          'REQ',
          subscriptionId,
          {
            kinds: [10002],
            authors: [pubkey],
            limit: 1,
          },
        ]));
      });

      ws.addEventListener('message', (msg) => {
        try {
          const data = JSON.parse(msg.data);

          if (data[0] === 'EVENT' && data[2]) {
            const event = data[2];
            // Extract read relays from 'r' tags
            // Format: ['r', 'wss://relay.example.com'] or ['r', 'wss://relay.example.com', 'read']
            // If no marker, it's both read and write
            for (const tag of event.tags || []) {
              if (tag[0] === 'r' && tag[1]) {
                const marker = tag[2];
                if (!marker || marker === 'read') {
                  relays.push(tag[1]);
                }
              }
            }
          }

          if (data[0] === 'EOSE') {
            clearTimeout(timeout);
            resolved = true;
            try { ws.close(); } catch (_) { /* ignore */ }
            resolve(relays);
          }
        } catch (err) {
          console.error('[DM] Failed to parse relay list message:', err.message);
        }
      });

      ws.addEventListener('error', (err) => {
        clearTimeout(timeout);
        if (!resolved) {
          resolved = true;
          resolve([]); // Don't reject, just return empty
        }
      });

      ws.addEventListener('close', () => {
        clearTimeout(timeout);
        if (!resolved) {
          resolved = true;
          resolve(relays);
        }
      });
    } catch (error) {
      clearTimeout(timeout);
      resolve([]); // Don't reject
    }
  });
}

// --- Publishing ---

/**
 * Publish a signed nostr event to multiple relays in parallel.
 * @param {Object} event - Signed nostr event
 * @param {string[]} relayUrls - Relay WebSocket URLs
 * @param {Object} env
 * @returns {Promise<{ success: number, failed: number }>}
 */
export async function publishToRelays(event, relayUrls, env) {
  const results = await Promise.allSettled(
    relayUrls.map((url) => publishToSingleRelay(event, url, env))
  );

  let success = 0;
  let failed = 0;
  let rejected = 0;
  for (const r of results) {
    // publishToSingleRelay never rejects; a rejected settle is treated as an
    // unknown outcome (ambiguous), same as 'no_ack'.
    const outcome = r.status === 'fulfilled' ? r.value : 'no_ack';
    if (outcome === 'accepted') {
      success++;
    } else {
      failed++;
      if (outcome === 'rejected') rejected++;
    }
  }

  console.log(`[DM] Published to ${success}/${success + failed} relays`);
  // `rejected` counts explicit OK=false responses; `failed - rejected` are
  // missing acks (timeout/error/close). All-rejected is a definitive
  // non-delivery; any missing ack keeps the outcome ambiguous.
  return { success, failed, rejected };
}

/**
 * Publish event to a single relay via WebSocket. Resolves an outcome string,
 * never rejects:
 *   'accepted' - relay returned OK=true (stored).
 *   'rejected' - relay returned OK=false (explicitly refused; NOT stored).
 *   'no_ack'   - timeout, socket error, or close before any OK (delivery
 *                unknown: the relay may have stored it with a lost ack).
 * The rejected/no_ack split lets callers treat an all-rejected result as a
 * definitive non-delivery while keeping missing acks ambiguous.
 */
function publishToSingleRelay(event, relayUrl, env) {
  return new Promise((resolve) => {
    let ws;
    const timeout = setTimeout(() => {
      try { if (ws) ws.close(); } catch (_) { /* ignore */ }
      console.warn(`[DM] Timeout publishing to ${relayUrl}`);
      resolve('no_ack');
    }, RELAY_TIMEOUT_MS);

    try {
      // Cloudflare Workers' WebSocket constructor only accepts a subprotocol
      // string/array as its 2nd argument. Passing an options/headers object
      // throws "The protocol header token is invalid", so the connection never
      // opens and the event never publishes. Custom headers can't be sent on a
      // Workers WebSocket handshake; connect with the URL alone (same as the
      // relay-list and profile-resolver paths).
      ws = new WebSocket(relayUrl);
      let resolved = false;

      ws.addEventListener('open', () => {
        ws.send(JSON.stringify(['EVENT', event]));
      });

      ws.addEventListener('message', (msg) => {
        try {
          const data = JSON.parse(msg.data);
          // OK response: ["OK", event_id, success, message]
          if (data[0] === 'OK' && data[1] === event.id) {
            clearTimeout(timeout);
            resolved = true;
            try { ws.close(); } catch (_) { /* ignore */ }
            if (data[2]) {
              resolve('accepted');
            } else {
              console.warn(`[DM] Relay ${relayUrl} rejected event: ${data[3] || 'unknown reason'}`);
              resolve('rejected');
            }
          }
        } catch (err) {
          // Ignore parse errors on relay messages
        }
      });

      ws.addEventListener('error', () => {
        clearTimeout(timeout);
        if (!resolved) {
          resolved = true;
          console.warn(`[DM] WebSocket error for ${relayUrl}`);
          resolve('no_ack');
        }
      });

      ws.addEventListener('close', () => {
        clearTimeout(timeout);
        if (!resolved) {
          resolved = true;
          resolve('no_ack');
        }
      });
    } catch (error) {
      clearTimeout(timeout);
      console.error(`[DM] Failed to connect to ${relayUrl}:`, error.message);
      resolve('no_ack');
    }
  });
}

// --- DM Sending ---

/**
 * Send a moderation notification DM to a content creator.
 * Never throws - DM failures must not crash the moderation pipeline.
 *
 * @param {string} recipientPubkey - Hex pubkey of the content creator
 * @param {string} sha256 - Video hash
 * @param {string} action - A TEMPLATES key, e.g. PERMANENT_BAN, AGE_RESTRICTED, QUARANTINE, or an ACCOUNT_* action
 * @param {string} reason - Human-readable reason
 * @param {Object} env - Cloudflare Workers env
 * @param {Object} ctx - Execution context (for waitUntil)
 * @param {Object} [options] - Optional parameters
 * @param {string} [options.categories] - JSON string of categories from moderation result
 * @param {string} [options.title] - Content title
 * @param {string} [options.publishedAt] - ISO date when content was published
 * @param {string} [options.endsAt] - ISO-8601 suspension end (ACCOUNT_SUSPENDED, ACCOUNT_SUSPENSION_CHANGED)
 * @param {boolean} [options.endDateWithdrawn] - the suspension no longer has an end date (ACCOUNT_SUSPENSION_CHANGED, or ACCOUNT_SUSPENDED with options.suspension)
 * @param {Object} [options.suspension] - ACCOUNT_SUSPENDED: parseSuspension's result, for the message that gives a reason
 * @returns {Promise<{ sent: boolean, reason?: string }>}
 */
export async function sendModerationDM(recipientPubkey, sha256, action, reason, env, ctx, options = {}) {
  const { categories = null, title = null, publishedAt = null, endsAt = null, endDateWithdrawn = false, suspension = null } = options || {};
  try {
    // Validate inputs
    if (!recipientPubkey || typeof recipientPubkey !== 'string') {
      return { sent: false, reason: 'Invalid recipient pubkey' };
    }
    // sha256 is optional — relay-only actions (ban_pubkey, delete_event) may not
    // have a content hash. Templates handle sha256=null by omitting the content link.
    if (sha256 && typeof sha256 !== 'string') {
      return { sent: false, reason: 'Invalid sha256' };
    }

    // Get moderator keys
    let keys;
    try {
      keys = getModeratorKeys(env);
    } catch (err) {
      console.error('[DM] Cannot send DM:', err.message);
      return { sent: false, reason: err.message };
    }

    // Build message: prefer category-specific template, fall back to generic
    const message = selectTemplate(action, reason, categories, sha256, title, publishedAt, endsAt, endDateWithdrawn, suspension);
    if (!message) {
      // A known action can still build nothing: ACCOUNT_SUSPENSION_CHANGED has
      // no message without a parseable endsAt or an endDateWithdrawn.
      return {
        sent: false,
        reason: Object.hasOwn(TEMPLATES, action) ? `${action}: no message without a valid endsAt or endDateWithdrawn` : `Unknown action: ${action}`,
      };
    }

    // Account notices skip the check: a burst of content-action DMs must not
    // swallow the one message telling someone their account changed. They are
    // still recorded below, so content DMs sent after one count it toward the
    // window as before.
    if (!RATE_LIMIT_EXEMPT_ACTIONS.has(action)) {
      const withinLimit = await checkRateLimit(recipientPubkey, env);
      if (!withinLimit) {
        return { sent: false, reason: 'Rate limited' };
      }
    }

    // Create NIP-17 gift-wrapped DM
    const wrappedEvent = wrapEvent(
      keys.privateKey,
      { publicKey: recipientPubkey },
      message
    );

    // Discover user relays
    const relayUrls = await discoverUserRelays(recipientPubkey, env);

    // Publish to relays
    const { success, failed } = await publishToRelays(wrappedEvent, relayUrls, env);

    if (success === 0) {
      console.error(`[DM] Failed to publish DM to any relay for ${recipientPubkey.substring(0, 16)}...`);
      return { sent: false, reason: 'All relay publishes failed' };
    }

    // Update rate limit
    await recordRateLimit(recipientPubkey, env);

    // Log to DM store (fire-and-forget, don't block on this)
    try {
      const { logDm, computeConversationId } = await import('./dm-store.mjs');
      const conversationId = computeConversationId(keys.publicKey, recipientPubkey);
      const logPromise = logDm(env.BLOSSOM_DB, {
        conversationId,
        sha256,
        direction: 'outgoing',
        senderPubkey: keys.publicKey,
        recipientPubkey,
        messageType: 'moderation_notice',
        content: message,
        nostrEventId: wrappedEvent.id,
      }).catch((err) => console.error('[DM] Failed to log DM:', err.message));
      if (ctx && ctx.waitUntil) {
        ctx.waitUntil(logPromise);
      } else {
        await logPromise;
      }
    } catch (err) {
      // dm-store.mjs may not exist yet (Phase 3)
      console.log('[DM] DM store not available, skipping log');
    }

    console.log(`[DM] Sent ${action} notification to ${recipientPubkey.substring(0, 16)}...${sha256 ? ` for ${sha256.substring(0, 16)}...` : ''} (${success} relays)`);
    return { sent: true, relaysPublished: success };
  } catch (err) {
    console.error('[DM] Unexpected error sending moderation DM:', err.message);
    return { sent: false, reason: err.message };
  }
}

/**
 * Send a report outcome DM to the reporter who filed the report.
 * Never throws.
 *
 * @param {string} reporterPubkey - Hex pubkey of the reporter
 * @param {string} sha256 - Content hash that was reported
 * @param {string} action - Moderation action (PERMANENT_BAN, AGE_RESTRICTED, SAFE, etc.)
 * @param {Object} env
 * @param {Object} ctx
 * @param {Object} [metadata] - Optional content metadata {title, publishedAt, reportedAt}
 * @returns {Promise<{ sent: boolean, reason?: string }>}
 */
export async function sendReportOutcomeDM(reporterPubkey, sha256, action, env, ctx, metadata = {}) {
  try {
    if (!reporterPubkey || typeof reporterPubkey !== 'string') {
      return { sent: false, reason: 'Invalid reporter pubkey' };
    }

    let keys;
    try {
      keys = getModeratorKeys(env);
    } catch (err) {
      console.error('[DM] Cannot send report outcome DM:', err.message);
      return { sent: false, reason: err.message };
    }

    const message = getReportOutcomeMessage(action, sha256, metadata.title, metadata.publishedAt, metadata.reportedAt);

    const withinLimit = await checkRateLimit(reporterPubkey, env);
    if (!withinLimit) {
      return { sent: false, reason: 'Rate limited' };
    }

    const wrappedEvent = wrapEvent(
      keys.privateKey,
      { publicKey: reporterPubkey },
      message
    );

    const relayUrls = await discoverUserRelays(reporterPubkey, env);
    const { success } = await publishToRelays(wrappedEvent, relayUrls, env);

    if (success === 0) {
      return { sent: false, reason: 'All relay publishes failed' };
    }

    await recordRateLimit(reporterPubkey, env);

    // Log to DM store
    try {
      const { logDm, computeConversationId } = await import('./dm-store.mjs');
      const conversationId = computeConversationId(keys.publicKey, reporterPubkey);
      const logPromise = logDm(env.BLOSSOM_DB, {
        conversationId,
        sha256,
        direction: 'outgoing',
        senderPubkey: keys.publicKey,
        recipientPubkey: reporterPubkey,
        messageType: 'report_outcome',
        content: message,
        nostrEventId: wrappedEvent.id,
      }).catch((err) => console.error('[DM] Failed to log DM:', err.message));
      if (ctx && ctx.waitUntil) {
        ctx.waitUntil(logPromise);
      } else {
        await logPromise;
      }
    } catch (err) {
      console.log('[DM] DM store not available, skipping log');
    }

    console.log(`[DM] Sent report outcome to ${reporterPubkey.substring(0, 16)}...${sha256 ? ` for ${sha256.substring(0, 16)}...` : ''} (${success} relays)`);
    return { sent: true, relaysPublished: success };
  } catch (err) {
    console.error('[DM] Unexpected error sending report outcome DM:', err.message);
    return { sent: false, reason: err.message };
  }
}

/**
 * Notify all reporters for a piece of content about the moderation outcome.
 * Queries user_reports for reporter pubkeys, sends each a report outcome DM.
 * Never throws. Logs failures per-reporter.
 *
 * @param {string} sha256 - Content hash
 * @param {string} action - Moderation action (PERMANENT_BAN, AGE_RESTRICTED, SAFE, etc.)
 * @param {Object} env - Environment with BLOSSOM_DB and NOSTR_PRIVATE_KEY
 * @param {string} logPrefix - Log prefix for context (e.g., "[ADMIN]", "[MODERATION]")
 * @returns {Promise<{ notified: number, failed: number }>}
 */
export async function notifyReporters(sha256, action, env, logPrefix = '[DM]') {
  if (!env.NOSTR_PRIVATE_KEY) {
    return { notified: 0, failed: 0 };
  }

  // Don't notify reporters for intermediate states. QUARANTINE and REVIEW are
  // pending human review -- the reporter should hear back when it resolves to
  // a final outcome (ban, age-restrict, or no-action).
  const INTERMEDIATE_ACTIONS = ['QUARANTINE', 'REVIEW'];
  if (INTERMEDIATE_ACTIONS.includes(action)) {
    return { notified: 0, failed: 0 };
  }

  let reporters;
  try {
    const { getReporterPubkeys } = await import('../reports.mjs');
    reporters = await getReporterPubkeys(env.BLOSSOM_DB, sha256);
  } catch (err) {
    console.error(`${logPrefix} Reporter notification lookup failed:`, err.message);
    return { notified: 0, failed: 0 };
  }

  if (reporters.length === 0) {
    return { notified: 0, failed: 0 };
  }

  // Fetch content metadata once for all reporters
  let contentMeta = {};
  try {
    const row = await env.BLOSSOM_DB.prepare(
      'SELECT title, published_at FROM moderation_results WHERE sha256 = ?'
    ).bind(sha256).first();
    if (row) {
      contentMeta = { title: row.title, publishedAt: row.published_at };
    }
  } catch (err) {
    console.error(`${logPrefix} Content metadata lookup failed:`, err.message);
  }

  let notified = 0;
  let failed = 0;
  for (const reporter of reporters) {
    try {
      const result = await sendReportOutcomeDM(reporter.pubkey, sha256, action, env, null, {
        title: contentMeta.title,
        publishedAt: contentMeta.publishedAt,
        reportedAt: reporter.reportedAt,
      });
      if (result.sent) {
        notified++;
        console.log(`${logPrefix} Reporter DM sent to ${reporter.pubkey.substring(0, 16)}...`);
      } else {
        failed++;
        console.error(`${logPrefix} Reporter DM not sent to ${reporter.pubkey.substring(0, 16)}...: ${result.reason}`);
      }
    } catch (rptErr) {
      failed++;
      console.error(`${logPrefix} Reporter DM failed for ${reporter.pubkey.substring(0, 16)}...:`, rptErr.message);
    }
  }

  return { notified, failed };
}

/**
 * Send a free-form moderator DM to a user, recording it under a specific
 * audit messageType. Shared by the manual moderator-reply and automated
 * community-warning paths so the two are distinguishable in the DM/audit
 * trail. Never throws.
 *
 * @param {string} recipientPubkey - Hex pubkey of the recipient
 * @param {string} message - Free-form message text
 * @param {string} sha256 - Video hash (for conversation threading)
 * @param {Object} env
 * @param {Object} ctx
 * @param {string} messageType - Audit type persisted with the DM
 * @param {Function} wrap - NIP-17 gift-wrap fn; injectable so tests can drive
 *   the send deterministically without the real per-call crypto (a module-level
 *   mock of the transport does not reliably isolate in the single-worker pool —
 *   same rationale as publishDmInboxRelayList's `connect` seam).
 * @returns {Promise<{ sent: boolean, definitive?: boolean, reason?: string }>}
 *   On failure, `definitive` is `true` when the send failed BEFORE any relay
 *   publish was attempted (rate limit, bad input, key/relay-discovery failure):
 *   nothing went out, so a caller may safely retry. It is `false` once a publish
 *   was attempted, because a relay can accept the gift-wrap while its OK is lost;
 *   such a warning must not be resent. Gift-wraps carry random ids, so the relay
 *   cannot dedup a resend for us.
 */
async function sendModeratorMessage(recipientPubkey, message, sha256, env, ctx, messageType, wrap) {
  let publishAttempted = false;
  try {
    if (!recipientPubkey || typeof recipientPubkey !== 'string') {
      return { sent: false, definitive: true, reason: 'Invalid recipient pubkey' };
    }
    if (!message || typeof message !== 'string' || message.trim().length === 0) {
      return { sent: false, definitive: true, reason: 'Empty message' };
    }

    let keys;
    try {
      keys = getModeratorKeys(env);
    } catch (err) {
      console.error('[DM] Cannot send moderator message:', err.message);
      return { sent: false, definitive: true, reason: err.message };
    }

    const withinLimit = await checkRateLimit(recipientPubkey, env);
    if (!withinLimit) {
      return { sent: false, definitive: true, reason: 'Rate limited' };
    }

    const wrappedEvent = wrap(
      keys.privateKey,
      { publicKey: recipientPubkey },
      message.trim()
    );

    const relayUrls = await discoverUserRelays(recipientPubkey, env);
    // From here a relay may accept the event even if we never see the OK, so a
    // throw (or a missing ack) at or after this point is ambiguous. A publish
    // that ends in explicit OK=false from EVERY relay is the exception: the
    // event was received and refused everywhere, so nothing was stored.
    publishAttempted = true;
    const { success, failed, rejected } = await publishToRelays(wrappedEvent, relayUrls, env);

    if (success === 0) {
      // Definitive only when every failure was an explicit rejection (OK=false);
      // a missing ack (timeout/error/close) could be a stored-but-lost-OK.
      const allExplicitlyRejected = failed > 0 && rejected === failed;
      return {
        sent: false,
        definitive: allExplicitlyRejected,
        reason: 'All relay publishes failed',
      };
    }

    await recordRateLimit(recipientPubkey, env);

    // Audit-log the send under its messageType. Static import (not a runtime
    // import()) so the audit path is reliable and observable; a log failure
    // must never break the send (graceful degradation).
    try {
      const conversationId = computeConversationId(keys.publicKey, recipientPubkey);
      const logPromise = logDm(env.BLOSSOM_DB, {
        conversationId,
        sha256,
        direction: 'outgoing',
        senderPubkey: keys.publicKey,
        recipientPubkey,
        messageType,
        content: message.trim(),
        nostrEventId: wrappedEvent.id,
      }).catch((err) => console.error('[DM] Failed to log DM:', err.message));
      if (ctx && ctx.waitUntil) {
        ctx.waitUntil(logPromise);
      } else {
        await logPromise;
      }
    } catch (err) {
      console.error('[DM] Failed to log DM:', err.message);
    }

    console.log(`[DM] Sent ${messageType} to ${recipientPubkey.substring(0, 16)}...${sha256 ? ` for ${sha256.substring(0, 16)}...` : ''} (${success} relays)`);
    return { sent: true, relaysPublished: success };
  } catch (err) {
    console.error('[DM] Unexpected error sending moderator message:', err.message);
    // A throw before the publish was attempted (wrap/discovery) is a definitive
    // no-send; a throw at or after publish is ambiguous and must not be resent.
    return { sent: false, definitive: !publishAttempted, reason: err.message };
  }
}

/**
 * Send a free-form moderator reply DM to a user.
 * Used from the admin dashboard for manual responses to appeals.
 * Never throws.
 *
 * @param {string} recipientPubkey - Hex pubkey of the recipient
 * @param {string} message - Free-form message text
 * @param {string} sha256 - Video hash (for conversation threading)
 * @param {Object} env
 * @param {Object} ctx
 * @param {Object} [opts]
 * @param {Function} [opts.wrap] - Gift-wrap test seam (defaults to real wrapEvent).
 * @returns {Promise<{ sent: boolean, reason?: string }>}
 */
export async function sendModeratorReply(recipientPubkey, message, sha256, env, ctx, { wrap = wrapEvent } = {}) {
  return sendModeratorMessage(recipientPubkey, message, sha256, env, ctx, 'moderator_reply', wrap);
}

/**
 * Send an automated community-strike warning DM to a creator.
 * Recorded under a distinct 'community_warning' audit type so the automated
 * consensus warnings are separable from manual moderator appeal replies.
 * Never throws.
 *
 * @param {string} recipientPubkey - Hex pubkey of the creator
 * @param {string} message - Warning text
 * @param {string} sha256 - Video hash (for conversation threading)
 * @param {Object} env
 * @param {Object} ctx
 * @param {Object} [opts]
 * @param {Function} [opts.wrap] - Gift-wrap test seam (defaults to real wrapEvent).
 * @returns {Promise<{ sent: boolean, reason?: string }>}
 */
export async function sendCommunityStrikeWarning(recipientPubkey, message, sha256, env, ctx, { wrap = wrapEvent } = {}) {
  return sendModeratorMessage(recipientPubkey, message, sha256, env, ctx, 'community_warning', wrap);
}
