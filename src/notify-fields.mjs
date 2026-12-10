// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
//
// ABOUTME: The end-date and suspension checks of /api/v1/notify, shared with /api/v1/notify/preview
// ABOUTME: One copy, so a body the preview accepts is one notify accepts, refused with the same 400 text

import { parseIsoInstant } from './nostr/dm-sender.mjs';
import { parseSuspension } from './nostr/suspension-message.mjs';

/**
 * Check the fields that decide a suspension notice's end and wording. `action` must
 * already be a known notify action. Errors never echo the note.
 * @param {{ action: string, endsAt?: unknown, endDateWithdrawn?: unknown, suspension?: unknown }} fields
 * @returns {{ error: string } | { hasEndsAt: boolean, withdrawsEnd: boolean, suspension: Object|null }}
 *   `suspension` is parseSuspension's result, or null when none was sent
 */
export function checkNoticeFields({ action, endsAt, endDateWithdrawn, suspension }) {
  // Optional suspension end time. Refuse a bad value rather than send a
  // message with a wrong date or none: relay-manager always sends a valid
  // ISO-8601 instant, so a 400 is a caller bug and shows in its logs.
  // JSON null counts as absent (an open-ended suspension has no end).
  const hasEndsAt = endsAt !== undefined && endsAt !== null;
  if (hasEndsAt && parseIsoInstant(endsAt) === null) {
    return { error: 'endsAt must be an ISO-8601 date-time with a zone (Z or an offset like -05:00), e.g. 2026-11-24T14:00:00Z' };
  }
  // The optional suspension field changes the message. Keep the note out
  // of operational logs and API errors. Sent DMs are saved in conversation history.
  let suspensionMessage = null;
  if (suspension !== undefined) {
    const parsed = action === 'ACCOUNT_SUSPENDED'
      ? parseSuspension(suspension, { hasEndsAt })
      : { error: 'suspension is only valid for ACCOUNT_SUSPENDED' };
    if (parsed.error) return { error: parsed.error };
    suspensionMessage = parsed.suspension;
  }
  // Optional "this suspension no longer has an end date" signal. A bad use is a
  // caller bug, so it is refused loudly rather than ignored: a withdrawal that
  // is silently dropped leaves the person with the old date.
  // Deliberately stricter than endsAt, where null means absent: a null here is a 400.
  if (endDateWithdrawn !== undefined && typeof endDateWithdrawn !== 'boolean') {
    return { error: 'endDateWithdrawn must be true or false' };
  }
  const withdrawsEnd = endDateWithdrawn === true;
  if (withdrawsEnd && action !== 'ACCOUNT_SUSPENSION_CHANGED' && !suspensionMessage) {
    return { error: 'endDateWithdrawn is only valid for ACCOUNT_SUSPENSION_CHANGED' };
  }
  if (withdrawsEnd && hasEndsAt) {
    return { error: 'endDateWithdrawn cannot be combined with endsAt' };
  }
  if (action === 'ACCOUNT_SUSPENSION_CHANGED' && !hasEndsAt && !withdrawsEnd) {
    return { error: 'endsAt or endDateWithdrawn required for ACCOUNT_SUSPENSION_CHANGED' };
  }
  return { hasEndsAt, withdrawsEnd, suspension: suspensionMessage };
}
