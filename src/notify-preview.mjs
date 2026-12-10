// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: POST /api/v1/notify/preview: the ACCOUNT_SUSPENDED text /api/v1/notify would send, without sending it
// ABOUTME: Sends, stores and reads nothing. The body holds a moderator's note, so no log line or error carries a field.

import { authenticateApiRequest, apiUnauthorizedResponse } from './auth-api.mjs';
import { selectTemplate } from './nostr/dm-sender.mjs';
import { checkNoticeFields } from './notify-fields.mjs';

/**
 * Largest body accepted, in bytes. The raw note cap (2,000 UTF-16 units) fits well under it, even escaped.
 * Notify has no cap, so a body padded past this (extra fields, a very long endsAt) is refused only here.
 */
export const MAX_PREVIEW_BODY = 16384;

const LOG_PREFIX = '[API] /api/v1/notify/preview:';

function answer(status, data, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  });
}

function refuse(status, error) {
  console.log(`${LOG_PREFIX} preview ${status}`);
  return answer(status, { error });
}

// Returned by readCapped when the body stream fails partway, as when the client goes away.
const UNREADABLE = Symbol('unreadable body');

// Read the body, stopping as soon as it passes the cap, so a body sent without a
// Content-Length is never read in full first. Returns null when it is too large,
// and UNREADABLE when the stream fails.
async function readCapped(request, max) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return UNREADABLE;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

// A thrown error's name is normally its class, but code can set it to anything, the note
// included. Only these built-in names are logged; anything else is logged as Error.
const LOGGED_ERROR_NAMES = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError']);

function safeErrorName(error) {
  const name = error?.name;
  return LOGGED_ERROR_NAMES.has(name) ? name : 'Error';
}

/**
 * @param {Request} request
 * @param {Object} env
 * @param {{ render?: typeof selectTemplate }} [options] - tests only: replace the renderer
 * @returns {Promise<Response>} 200 { text }, or 400/401/413/500 { error }
 */
export async function handleNotifyPreview(request, env, { render = selectTemplate } = {}) {
  const verification = await authenticateApiRequest(request, env);
  if (!verification.valid) {
    console.log(`${LOG_PREFIX} preview 401 (${verification.error})`);
    return apiUnauthorizedResponse(verification);
  }

  try {
    // Refuse a declared oversize body before reading it, and any other once it passes the cap.
    const declared = Number(request.headers.get('Content-Length'));
    if (declared > MAX_PREVIEW_BODY) return refuse(413, 'body too large');
    const bytes = await readCapped(request, MAX_PREVIEW_BODY);
    if (bytes === null) return refuse(413, 'body too large');
    // The caller's fault, not a server error: notify answers a body it cannot read the same way.
    if (bytes === UNREADABLE) return refuse(400, 'Invalid JSON body');

    let body;
    try {
      // Keep a leading byte-order mark, as notify's request.json() does, so JSON.parse refuses it there and here.
      body = JSON.parse(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes));
    } catch {
      return refuse(400, 'Invalid JSON body'); // notify's text
    }
    // JSON null has no fields, so it fails the action check instead of throwing here.
    const { action, endsAt, endDateWithdrawn, suspension } = body ?? {};
    // Only the suspension notice is previewed: any other template is refused, not rendered.
    // Without a suspension it is the older message with no reason, exactly as notify sends it.
    if (action !== 'ACCOUNT_SUSPENDED') return refuse(400, 'action must be ACCOUNT_SUSPENDED');

    // Notify's end-date and suspension checks, so these fields pass or fail here as they do there.
    // Notify also checks the recipient, which a preview does not take.
    const checked = checkNoticeFields({ action, endsAt, endDateWithdrawn, suspension });
    if (checked.error) return refuse(400, checked.error);

    // The call sendModerationDM makes, whose result it wraps and sends unchanged.
    const text = render('ACCOUNT_SUSPENDED', null, null, null, null, null, checked.hasEndsAt ? endsAt : null, checked.withdrawsEnd, checked.suspension);
    if (typeof text !== 'string') throw new TypeError('renderer returned no text');

    console.log(`${LOG_PREFIX} preview ok`);
    // The answer holds the note: keep it out of caches.
    return answer(200, { text }, { 'Cache-Control': 'no-store' });
  } catch (error) {
    // Name only: unlike notify's catch, never the message, which could quote the note.
    console.error(`${LOG_PREFIX} preview 500 ${safeErrorName(error)}`);
    return answer(500, { error: 'preview failed' });
  }
}
