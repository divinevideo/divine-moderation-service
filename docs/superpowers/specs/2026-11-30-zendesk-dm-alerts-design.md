# Zendesk alerts for moderation DMs, phase 1

Issue: #244. Status: approved 2026-12-02.

## Why

People write to the moderation account as NIP-17 DMs. Moderators see those
messages only when they open the Messages page in the admin tool, and nothing
tells them a message is waiting. Trust & Safety already works out of Zendesk
and asked for DMs to show up there, so a message that needs a human gets
noticed. Trust & Safety made the product picks below, and engineering made the
build calls.

Volume is small. Most messages arrive unprompted. A smaller share follows a
moderator reply or a moderation notice.

## Decisions already made

| Question | Decision | By |
|---|---|---|
| Which messages raise an alert | Every typed message | Trust & Safety |
| How tickets are grouped | One ticket per conversation | Trust & Safety |
| What the ticket shows | Who wrote it and what they wrote, if possible | Trust & Safety |
| Where moderators reply | In Zendesk (sent as a DM), but the Messages page is acceptable if that is hard | Trust & Safety |
| Message text in Zendesk | Built behind a switch that defaults off. Launch with a link only, and switch it on after Legal agrees | Engineering |
| Replies | Two phases. Phase 1: reply in Messages; replying or clicking No reply needed there solves the ticket. Phase 2: a Zendesk reply sends the DM | Engineering |
| History | Forward only, from the moment it is turned on. No backfill | Engineering |
| Banned and suspended senders | Option A: everyone gets a ticket, tagged by account status, so these senders can be seen on their own | Engineering |
| Routing | Build one view first, and list the ways tickets could later land in other views or groups | Engineering |
| Ticket owner | Approach 1A: the person who wrote is the requester | Engineering |
| Delivery | Approach 2B: a small queue with retries, run after the inbox sync | Engineering |
| Host | This service (divine-moderation-service) | Engineering |
| Zendesk admin changes | The builder prepares them (Issue value, form, view, triggers). The engineering lead accepts each one live in Zendesk, with a config snapshot before and after | Engineering |
| Release gate | Two locks. The code merges with the switch `off` and without the Zendesk credentials bound. Later PRs bind them and change the switch, each approved by the engineering lead | Engineering |
| Service identity | Not tied to one person's account long term. Use a generic services identity | Engineering |
| Unsent public replies | A trigger flags a public agent reply on a DM ticket as not sent, provided it can be shown to work reliably | Engineering |
| Testing | The engineering lead tests first. Keep a test mode only if it is cheap; a short live test is fine if rollback is clean | Engineering |

Banned users can DM us, and this was checked. Both the ban and the suspension
notices invite a reply to appeal (`src/nostr/dm-sender.mjs`). The relay's
ban check sees only the outer gift-wrap key, which NIP-59 makes a random
one-time key, so a ban never blocks a DM. Custodial (Keycast) accounts that are
not active can't encrypt or wrap. People holding their own keys can.

## Goals

- Every typed message from someone outside the team reaches the T&S group in
  Zendesk within one inbox sync (about 5 minutes) of being logged.
- One open ticket per conversation. A new message adds to the open ticket, or
  reopens it if it was solved.
- A moderator's reply, or No reply needed, in Messages solves the ticket
  within one sync.
- Each ticket shows, at a glance, who wrote, their account status, what we last
  sent them, and a link that opens the conversation in Messages.
- No message text leaves this service while the text switch is off.
- Zendesk being down or slow delays alerts. It never breaks the inbox sync or
  the Messages page.
- Everything added to Zendesk is small, named and tagged consistently, so it can
  be found, changed or removed cleanly. Phase 2 needs no rework of phase 1
  tickets.

## Non-goals (phase 1)

- Replying from Zendesk. That is phase 2. This doc only fixes the constraints
  phase 2 needs (see the end).
- Copying message text into Zendesk while the switch is off.
- Backfilling earlier conversations.
- Solving a ticket in Zendesk and having that mark the conversation in
  Messages. Zendesk is the alert surface. Messages stays the source of truth.
- Spam filtering. One ticket per conversation already caps the noise at this
  volume.
- Reports (`conversation_report`), notices and other machine messages. Only
  typed messages raise alerts.

## Anti-goals

These would make it a failure even if it technically works:

- Emailing people who DM us. App users' Zendesk profiles carry an email, often
  the `<npub>@divine.video` fallback rather than a real address. Either way, a
  Zendesk notification about a DM sent in the app would be confusing, would
  leak that the account is linked if the address is real, and would send mail
  into our own domain if it is not.
- Changing an existing Zendesk user's name, email or other details.
- An alert silently lost because Zendesk was down for a tick.
- Duplicate tickets for one conversation.
- Making the inbox sync slower or less reliable.
- Spreading Zendesk logic through the DM code. Messaging is expected to move
  into its own app at some point, so the Zendesk part must lift out cleanly.

## How it works today (relevant parts)

- A cron (`*/5 * * * *`, `src/index.mjs` `scheduled`) runs `syncInbox`
  (`src/nostr/dm-reader.mjs`). It reads kind-1059 gift wraps addressed to the
  moderation key from one relay, unwraps them, and logs each rumor to
  `dm_log`, deduplicated by gift-wrap id.
- A typed message is a `dm_log` row with `direction = 'incoming'`,
  `message_type = 'creator_reply'` and `created_at >= TYPED_MESSAGE_CUTOFF`
  (`src/nostr/dm-store.mjs`). `created_at` is the ingest time.
- Moderator replies are `moderator_reply` rows. They come from the Messages
  page (`sendModeratorReply`) and from the outgoing self-copy that other
  clients wrap back to the moderation key.
- No reply needed is `dm_conversation_reply_state.no_reply_needed_at`, one mark
  per conversation.
- The Messages page marks a conversation "Waiting" when its latest typed message
  is newer than both the latest reply and the mark, and less than
  `WAITING_WINDOW_DAYS` (30) old (`conversationFlagsCte`).
- Zendesk credentials (`ZENDESK_SUBDOMAIN`, `ZENDESK_EMAIL`,
  `ZENDESK_API_TOKEN`) already live in the shared Cloudflare Secrets Store that
  this worker binds `RELAY_ADMIN_API_KEY` from. That makes them a
  `[[secrets_store_secrets]]` addition.
- App users already have Zendesk identities keyed by `external_id = <npub>`:
  the relay manager's support JWT and the mobile app's REST requester both set
  it. JWT users without an email get `<npub>@divine.video`.

**What the design needs from the Zendesk account.** The live account specifics
are kept with the team's private Zendesk notes.

- The service's own writes must email nobody: it creates each ticket with an
  internal note as its first comment and posts no public comment in phase 1.
  The exposure is a public comment an agent adds later, which is why the
  existing notify-requester triggers get an exclusion for `dm_inbound` before
  launch.
- An agent can write a public reply that reaches nobody in phase 1. That is the
  reason for the unsent-reply trigger.
- A solved ticket can close on its own later. The follow-up path below covers a
  message that arrives after that.
- The group, the custom fields and the Moderation DM Issue value this feature
  uses are set up in the Zendesk session (see Zendesk configuration).
- The trigger conditions and actions the design relies on must be available.
- The identity the service runs as needs an agent role that can create users,
  set tags and fields, and solve tickets.

## Approaches considered

**Who owns the ticket.**

- **1A, the person is the requester (chosen).** In phase 2, a public reply
  means "send to this person as a DM" and an internal note stays in Zendesk.
  That is Zendesk's own model, so it needs no special macro.
- 1B, internal tickets owned by a system account (how age-review tickets
  work). It is proven in our account, but "public reply" would mean nothing in
  phase 2.
- 1C, Zendesk's channel framework. The most native option, but it needs a
  hosted service and an app. Worth comparing at phase 2.

**When tickets get made.**

- 2A, inline in the sync. Simplest, but an alert is lost if Zendesk fails
  that moment.
- **2B, a queue with retries after the sync (chosen).** An outage only delays
  alerts.

**Which service.** This one (chosen), since it owns DMs and the Messages page.
The relay manager has Zendesk code, but every alert would then cross services,
and that code is not a shared package.

## Design

### Shape: a self-contained module

All of it lives in `src/zendesk-dm/`, behind one entry point,
`runZendeskDmSync(env)`. The cron calls it after `syncInbox`, in its own
try/catch. An exception there is logged and does not touch the inbox sync's
result or checkpoint.

The module **reads** `dm_log` and `dm_conversation_reply_state` and **writes**
only its own two tables. Phase 1 needs no changes to `dm-reader.mjs`,
`dm-store.mjs` or the Messages routes. That is the extraction seam: a future
messaging app takes the folder and its tables, and the only coupling is the
read-only SQL against the DM tables.

Suggested files (builder may adjust):

- `client.mjs`: Zendesk REST calls, Basic auth `email/token`, 429 handling via
  `Retry-After`
- `store.mjs`: the two tables, and the enqueue, claim and finish helpers
- `sync.mjs`: the enqueue, deliver and reconcile steps
- `format.mjs`: tags, subject and internal-note text, all pure and unit-tested
- `account-status.mjs`: banned and suspended lookups through the existing
  RELAY_ADMIN path

### Tables (new migration)

```
zendesk_dm_outbox
  id              INTEGER PK
  dm_log_id       INTEGER NOT NULL UNIQUE   -- the typed message
  conversation_id TEXT NOT NULL
  status          TEXT NOT NULL             -- 'pending' | 'done' | 'failed'
  attempts        INTEGER NOT NULL DEFAULT 0
  next_attempt_at TEXT                      -- backoff
  last_error      TEXT                      -- short, no message text
  created_at      TEXT DEFAULT CURRENT_TIMESTAMP
  done_at         TEXT

zendesk_dm_tickets
  conversation_id TEXT PK                   -- one current ticket per conversation
  ticket_id       INTEGER NOT NULL
  requester_id    INTEGER NOT NULL
  last_dm_log_id  INTEGER NOT NULL          -- newest message on the ticket
  state           TEXT NOT NULL             -- 'open' | 'reopen' | 'solved'
  opened_at, solved_at, updated_at TEXT
```

`reopen` marks a ticket that a delivery landed on while it was being solved and
whose corrective reopen failed; the solve step retries the reopen on later
ticks, then sets the row back to `open`. It counts as open everywhere.

Plus one cursor row, the highest `dm_log.id` already scanned. It can live in a
small meta table or in KV under `zendesk-dm:cursor` (the builder's call).

### Forward only

On its first enabled run, the module sets the cursor to the current
`MAX(dm_log.id)` and sends nothing. From then on it only sees rows logged
after that point. This is safer than a timestamp cutoff, because `dm_log` keeps
ingest time, not message time. A relay outage followed by catch-up still
alerts, because those messages are new to us.

**Turning it off and on again starts fresh** (design call, following "forward
from the moment it is turned on"). While the switch is `off`, each tick makes one cheap
write that records the module as disabled. The next run in `test` or `on` sees
that and resets the cursor to the current `MAX(dm_log.id)`. It logs how many
typed messages the gap skipped and shows that count on the status endpoint, so
the gap is visible rather than silent. Moving from `test` to `on` does not
reset the cursor: test mode advances it past every row and enqueues only
allowlisted ones, so `on` carries on from the same point.

### Each tick

1. **Enqueue.** Insert or ignore into the outbox every typed row with
   `id > cursor`, oldest first. Then advance the cursor to the highest id
   scanned. "Typed" uses the same definition as `dm-store.mjs`. Import its
   constant rather than copying it.
2. **Deliver.** Take up to N pending rows (N=25) whose `next_attempt_at` has
   passed, oldest first. Keep order within a conversation: skip a row while an
   earlier row for the same conversation is still pending. For each row:
   - **No ticket, or the mapped ticket is closed:** find or create the
     requester (below), then create the ticket (below). A closed ticket
     can't be reopened, so in that case create a follow-up with
     `via_followup_source_id` and replace the mapping.
   - **Open ticket:** add the internal note.
   - **Solved ticket:** add the internal note and set status `open`.
   - On success, mark the row `done` and update the ticket row.
   - On failure, increase `attempts`, set `next_attempt_at` with backoff
     (1, 5, 15, 60 minutes, then hourly), and keep `last_error`. After 10
     attempts the row is `failed`. A failed row no longer blocks its
     conversation's later rows.
3. **Reconcile solves.** For each `open` ticket row, check whether the
   conversation has been answered (below). If it has, update the ticket: status
   `solved`, Category `Trust & Safety`, Issue `Moderation DM`, remove the
   `dm_reply_not_sent` tag if present, and add an internal note saying which
   happened. Then mark the row `solved`. This step is
   level-triggered, so the next tick retries a failed solve with no extra queue.

"Answered" means the latest typed message on the ticket is at or before
(`<=`) the latest `moderator_reply` or the No reply needed mark, compared on
`created_at` the same way `conversationFlagsCte` compares them. It deliberately
**ignores the 30-day Waiting window**. Otherwise an ignored ticket would solve
itself after 30 days, when it should stay open until someone acts.

Sending only from the cron keeps this simple, and a solve then lands within
about 5 minutes. A faster path, where the reply and No reply needed routes nudge
the reconcile step, is a possible later improvement and is not in phase 1.

### Requester

This uses the existing identity, not a new `nostr:<pubkey>` id (design call,
made after finding the convention described above).

1. Look up the Zendesk user by `external_id = <npub>`, the existing app
   convention.
2. If they exist, **use them as they are. Never update them.** This attaches
   the DM ticket to the same person as their support tickets, so agents see
   their full history.
3. If not, create an end user with `external_id = <npub>`, `name = <npub>` and
   no email. Use a plain create, not `create_or_update`, which would overwrite
   a matching user.

Because the existing user may have a real email, the email anti-goal needs two
guards. **The service never posts a public comment in phase 1.** And **before
launch, the existing notify-requester triggers get a condition that excludes
the `dm_inbound` tag** (see Zendesk configuration). The service's own silence
is not enough: a notify-requester trigger that fires on any public comment
would email an existing user with a real address when an agent replies
publicly on a DM ticket. With the exclusion, an agent's public reply
in phase 1 reaches nobody, and the internal note tells agents to reply in
Messages.

### Service identity

Everything the service writes in Zendesk is authored by whichever agent owns
the API token it is given. The code doesn't depend on who that is, so changing
identity later is a credential change, not a code change.

- **Preferred:** a generic services agent with its own API token. Tickets and notes
  then don't appear to come from a person, and that person leaving or rotating
  their token doesn't break the alerts.
- **Fallback:** the existing shared credentials. Launch with them and swap the
  token later.
- **Whichever identity is used** needs an agent role that can create users,
  set tags and fields, and solve tickets.

If the services agent gets its own token, the worker binds it under its own
secret names (for example `ZENDESK_DM_EMAIL`, `ZENDESK_DM_API_TOKEN`) so the
relay manager's credentials stay untouched. The service agent must be an agent
on the Trust & Safety group so it can set that group.

### Ticket contents

Ticket created with:

- requester: the person
- group: T&S
- form: the DM ticket form (below)
- status: new
- the pubkey and npub custom fields
- subject: `Moderation DM: <npub>`. Full npub, never truncated.
- tags (below)
- first comment: an internal note (`public: false`, always sent explicitly)

Internal note, one per message:

```
New message in Messages from <npub>.
Open the conversation: <Messages link>
Account status: active | suspended | banned | unknown
Last thing we sent them: a moderation notice | a report outcome | a community warning | a moderator reply | nothing
Reply in Messages. Replies posted here are not sent yet.
```

The Messages link is `<MESSAGES_ADMIN_URL>/admin/messages?pubkey=<hex pubkey>`.
The base URL comes from a new `[vars]` entry, not from the `ADMIN_HOSTNAME`
constant, following the repo rule against hardcoding environment domains in
new code. With the text switch on, the note stays, and a public comment
authored by the requester (`author_id`) carries the message text.

### Tags

All of them carry the `dm_` prefix, so a single prefix finds, routes or removes
everything this feature adds.

| Tag | Meaning |
|---|---|
| `dm_inbound` | Every ticket from this feature |
| `dm_status_active`, `dm_status_suspended`, `dm_status_banned`, `dm_status_unknown` | Account status when the latest message arrived. It is replaced, not accumulated |
| `dm_after_notice`, `dm_after_outcome`, `dm_after_warning`, `dm_after_reply`, `dm_unprompted` | What we last sent before the latest message. Replaced on each message |
| `dm_returning` | The conversation had typed messages before this ticket |

Tag changes on an existing ticket read its live tags first and write the full
list back in one safe update (`safe_update` with the `updated_stamp` from that
read), changing only the tags this feature replaces and keeping every other tag.
If the ticket changed in between, Zendesk refuses the update and it is retried
once from a fresh read.

Account status comes from the relay's NIP-86 `listbannedpubkeys` and
`listsuspendedpubkeys` through the existing RELAY_ADMIN path. Each is fetched
at most once per tick, and only when there is work. If the lookup fails, the tag
is `dm_status_unknown` and delivery goes ahead.

### Zendesk configuration (prepared by the builder, accepted live by the engineering lead)

Kept small so it can be managed cleanly. How each change is made:

- Before the session, take a fresh snapshot of the Zendesk configuration.
- The builder prepares each change as an exact before/after: the API payload,
  or the admin-UI steps.
- The engineering lead and the builder apply them one at a time. The
  engineering lead checks each in the admin UI before the next. The trigger edits come last and get the most care,
  because those triggers email users across all of support.
- Afterwards, take another snapshot and record the diff where the team keeps
  its Zendesk configuration, so the change is reviewable and the before state
  is on record for rollback.

The changes:

1. **Issue field value** `Moderation DM` (`moderation_dm`), under Category
   Trust & Safety. The solve sets both fields.
2. **Ticket form** for DM tickets, showing Category, Issue and the pubkey and
   npub fields. It controls what an agent sees on a ticket, and gives phase 2 a
   home for any new field. Triggers key on tags, not on the form.
3. **View** of unsolved `dm_inbound` tickets, newest first. Zendesk views can't
   show tags as a column, so account status shows on the ticket itself, in its
   tags and the note. Visible to the engineering lead first, and shared with
   Trust & Safety once accepted.
4. **Notify-requester exclusions, before launch.** Every existing trigger that
   notifies the requester gets a condition excluding `dm_inbound`. The exact
   edits are prepared from a live read right before the session and kept with
   the team's private Zendesk notes. No routing trigger is needed, since the
   API sets group and form on create.
5. **Unsent-reply trigger**, new, before launch. When an agent posts a public
   comment on a `dm_inbound` ticket, other than through the API (so the
   service's own comments never match), it adds the tag `dm_reply_not_sent`
   and an internal note saying the reply was not sent and to reply in
   Messages. It uses only standard trigger conditions and actions, and its
   note is part of the same update, so it can't loop. The acceptance test
   below proves it end to end before `on`; if the note ever misbehaves, the tag
   alone still surfaces every unsent reply. The exact definition is in the
   team's private Zendesk notes.
6. Optional, cheap: a view on `dm_reply_not_sent`. When the service solves a
   ticket it removes that tag, since the person has then been answered in
   Messages.

Out of the box, DM tickets will also appear in broad existing views.
Ways to refine later, for moderators to choose:

- Exclude `dm_inbound` from the broad views.
- A "DMs from banned or suspended accounts" view (`dm_status_banned` or
  `dm_status_suspended`), which is effectively the appeals queue.
- A "Replies to our notices" view (`dm_after_notice`, `dm_after_outcome`,
  `dm_after_warning`).
- Route banned or suspended senders to a different group, or assign them to an
  appeals owner.
- A private sidebar app that shows the Messages link and status on every
  ticket, instead of relying on the note.
- A "DM account status" drop-down field whose options carry the
  `dm_status_*` tags, so status can be a view column and sits in the ticket
  sidebar.
- SLA or priority by tag.

### Switches and config

`[vars]`, all defaulting off or empty. This worker has only a production
config, and CI deploys on merge, so every change of these values is a PR and a
deploy.

- `ZENDESK_DM_ALERTS`: `off` (default), `test` or `on`. `off` records that it
  is disabled (see Forward only) and returns. `test` runs everything, but
  enqueues only conversations whose counterparty is in
  `ZENDESK_DM_TEST_PUBKEYS`. `on` enqueues every typed message.
- `ZENDESK_DM_TEST_PUBKEYS`: comma-separated hex pubkeys for `test` mode.

**Test mode stays deliberately tiny** (design call: proportionate, no extra
engineering). It is one filter at the enqueue step plus its two tests, and
nothing else: no test-only code paths, tables or endpoints. Its value is that
the engineering lead can run the full acceptance from a test account while real conversations,
and the T&S team, see nothing. If it ever needs more than that filter, drop it
and do a short live window under `on` instead; the rollback below makes that
safe.
- `ZENDESK_DM_COPY_TEXT`: copy message text as a public comment. Turning it on
  needs Legal's agreement, and the trigger exclusions must still be in place.
- `MESSAGES_ADMIN_URL`: base for the link.

The Zendesk group, form and field ids are not `[vars]`. They are worker secrets
(`ZENDESK_DM_GROUP_ID`, `ZENDESK_DM_FORM_ID`, `ZENDESK_DM_FIELD_PUBKEY`,
`ZENDESK_DM_FIELD_NPUB`, `ZENDESK_DM_FIELD_CATEGORY`, `ZENDESK_DM_FIELD_ISSUE`),
set with `wrangler secret put` at go-live, so the account's structure stays out
of this public repository. They are checked together, with `MESSAGES_ADMIN_URL`,
once per run: until all seven are set and valid, the run logs the names of the
bad ones and does nothing else, so delivery and solving refuse to run and no
message is skipped meanwhile (the cursor does not move).

Secrets: bind the Zendesk subdomain, email and API token from the shared store
(see Service identity for which names). **They are not bound in the code PR.**
They arrive in the first go-live PR, so the code first ships unable to reach
Zendesk whatever the switch says. If any is missing while the switch is `test`
or `on`, log once per tick and return. The same goes for a subdomain that is not
the bare label before `.zendesk.com`, which could otherwise send the credentials
to another host; only the binding's name is logged.

### Failure handling and observability

- Every Zendesk call has a timeout. A 429 respects `Retry-After`. A 429, a
  timeout, a 5xx, a 401 or a 403 means Zendesk is down or refusing us: delivery
  ends early and the solve step is skipped for that tick. A 4xx other
  than 404 or 422 counts as a failure with backoff.
- One sync runs at a time. An enabled run takes a lock row in
  `zendesk_dm_state` before any cursor, outbox or Zendesk work, in one
  statement that inserts it or takes it over only once it has expired. It
  holds the lock for 4 minutes, under the 5-minute cron, and releases it when
  it ends, even on an error, but only if the lock is still its own. A run that
  finds the lock held logs one line and does nothing. The outbox lease and the
  ticket-row guards stay as the backstop for a run that outlives its lock.
- Log lines use a `[ZENDESK-DM]` prefix and record counts, ticket ids,
  conversation ids and error codes. They never record message text or emails.
- A small read-only admin endpoint, `GET /admin/api/zendesk-dm/status`,
  returns pending, failed and oldest-pending counts. The builder may fold this
  into an existing status route.
- `done` outbox rows older than 30 days are pruned at most once a day, from
  the same cron.
  `zendesk_dm_tickets` rows follow `dm_log` retention: they are removed when
  their conversation has no `dm_log` rows left.

### Testing

- Unit-test `format.mjs` (tags, note text, subject) and the "answered" rule,
  including the same-second reply case, a mark set before an unseen message,
  and a message older than 30 days staying open.
- Integration-test `sync.mjs` against D1 with a fake Zendesk client. Cover:
  - first run sets the cursor and sends nothing
  - ordering within a conversation
  - retry and backoff, then failed
  - reopen on a solved ticket
  - follow-up on a closed ticket
  - solve on reply and on No reply needed, removing `dm_reply_not_sent`
  - Zendesk down leaves the inbox sync untouched
  - `off` makes no Zendesk calls
  - `test` enqueues only allowlisted conversations, and still advances the
    cursor past the rest
  - `off` then `on` resets the cursor and reports the skipped count, while
    `test` then `on` does not reset it
- **Acceptance**, in `test` mode in production, run by the engineering lead
  with the builder. There is no staging for this worker. From a test account
  whose pubkey is allowlisted:
  1. Message the moderation account. A ticket appears in the view within about
     5 minutes, with the right requester, note, tags and a working Messages
     link.
  2. Send a second message. It lands on the same ticket.
  3. Post a public reply in Zendesk. The ticket gets `dm_reply_not_sent` and
     the "not sent" note, and no email goes out (the ticket's events show no
     notification).
  4. Reply in Messages. The ticket solves and loses `dm_reply_not_sent`.
  5. Message again. The ticket reopens.
  6. Click No reply needed. The ticket solves.
  7. Optional: set the test ticket to closed, message again, and confirm a
     follow-up ticket.

  Then delete the test ticket and user.

## Rollout

Merging to main deploys to production, so each step below is its own PR, and
nothing reaches Zendesk without the engineering lead.

1. **Code PR.** Merge with `ZENDESK_DM_ALERTS = off` and no Zendesk secrets
   bound. It ships dark: it can't call Zendesk.
2. **Zendesk session with the engineering lead.** Snapshot, then the changes above one at a
   time, accepted live, then snapshot and the tooling PR.
3. **Go-live PR 1:** bind the secrets, switch to `test`, allowlist the test
   pubkey. The engineering lead runs the acceptance.
4. **Tell people.** A short walkthrough with Trust & Safety. The engineering
   lead posts the announcement (the builder drafts it), including that DM tickets will also
   show in broad views, and to reply in Messages.
5. **Go-live PR 2:** switch to `on`. Watch the logs, the status endpoint and
   the first real tickets together.

**Rollback** (each part can be undone on its own):

- **Stop new alerts.** A PR setting `off`. To stop faster without waiting on
  review, deploy current main locally with
  `npx wrangler deploy --var ZENDESK_DM_ALERTS:off`, then land the PR so the
  next CI deploy doesn't switch it back. Turning it on again starts fresh (see
  Forward only).
- **Zendesk config.** Restore the notify-requester triggers from the "before"
  snapshot, deactivate the unsent-reply trigger and the view, and set the form and Issue
  value inactive.
- **Tickets already made.** They are real messages and can stay. If not
  wanted, bulk-solve everything tagged `dm_inbound`.
- **The service's tables** sit unused while `off`.

## Phase 2 constraints (no build now)

- Public agent reply means DM, and an internal note stays in Zendesk.
  Delivery: a trigger on public agent comments on `dm_inbound` tickets, not made
  through the API, sending to a signed webhook on this service.
  Verify `X-Zendesk-Webhook-Signature` with a timestamp freshness check, which
  the relay manager's age-review verifier lacks. Dedupe on comment id and send
  through the existing `sendModeratorReply`.
- The requester must stay the person, which phase 1 guarantees.
- The notify-requester triggers already exclude `dm_inbound` from phase 1, so
  a public reply arrives only as a DM.
- The phase 1 unsent-reply trigger is retired when phase 2 ships, since a
  public reply is then sent.
- Compare against Zendesk's channel framework (1C) at that point.

## Left to the builder

- File split inside `src/zendesk-dm/`, the cursor's storage, batch size, and
  backoff constants within the ranges above.
- The exact wording of the internal note, keeping the fields listed.
- Whether the status endpoint stands alone.
- Duplicate-ticket protection on create, for example a ticket `external_id`
  tied to the conversation that is looked up before a retry creates again.
- Handling of 404 and 422, and reading the live ticket status before each
  update.
- Table creation. Create the tables in code as well as in a migration, because
  CI deploys without running D1 migrations.

## Open items for others

- Engineering: whether the generic services identity is ready before launch.
  If not, launch on the existing credentials and swap later (see Service
  identity).

- Legal: agreement before `ZENDESK_DM_COPY_TEXT` goes on. Copied text then sits
  in Zendesk outside `dm_log`'s one-year retention, and Zendesk deletion
  schedules cover only archived tickets.
- Trust & Safety: which of the view and routing refinements to adopt
  after launch.
- The team: whether banned users should keep being invited to appeal by DM.
  That is a possible later policy, and it does not change phase 1.
