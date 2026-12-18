# Zendesk DM Alerts (phase 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship, dark, a self-contained module that raises one Zendesk ticket per moderation-DM conversation for every typed message, and solves it when a moderator replies or clicks No reply needed in Messages.

**Architecture:** A new folder `src/zendesk-dm/` behind one entry point, `runZendeskDmSync(env)`, called by the `*/5` cron after `syncInbox`. It reads `dm_log` and `dm_conversation_reply_state` and writes only its own three tables (outbox, ticket map, state). It ships with `ZENDESK_DM_ALERTS = "off"` and no Zendesk secrets bound, so it cannot reach Zendesk.

**Tech Stack:** Cloudflare Worker (ES modules, `.mjs`), D1, Vitest with `@cloudflare/vitest-plugin` (`import { env } from 'cloudflare:test'`), `nostr-tools/nip19`, Zendesk Support REST API v2.

**Spec:** `docs/superpowers/specs/2026-11-30-zendesk-dm-alerts-design.md` (approved 2026-12-02). Read it before any task.

**Scope:** the code PR only. The Zendesk config session, the go-live PRs and the acceptance run are rollout steps in the spec, not tasks here.

## Global Constraints

- Every new file starts with the repo's MPL header and two `// ABOUTME:` lines, like `src/moderation/private-report-intake.mjs`.
- Zendesk logic lives only in `src/zendesk-dm/`. The only edits outside it: `src/index.mjs` (cron call, status route), `wrangler.toml` (`[vars]`), `migrations/015-zendesk-dm.sql`. No edits to `dm-reader.mjs`, `dm-store.mjs` or the Messages routes.
- The module imports `TYPED_MESSAGE_CUTOFF` from `src/nostr/dm-store.mjs`; it never copies it. Typed row = `direction = 'incoming' AND message_type = 'creator_reply' AND created_at >= TYPED_MESSAGE_CUTOFF`.
- Message text reaches Zendesk only when `ZENDESK_DM_COPY_TEXT` is exactly `"true"` (default `"false"`), and that is the only public comment the service ever posts. Never log message text or emails. Log prefix `[ZENDESK-DM]`.
- Never update an existing Zendesk user. Create users with a plain `POST /users.json`, never `create_or_update`.
- Full 64-char hex pubkeys and full npubs everywhere. Never truncate.
- Tables are created in code (`CREATE TABLE IF NOT EXISTS`) as well as in the migration, because CI deploys without running D1 migrations.
- `runZendeskDmSync` never throws; failures are logged and summarized.
- Public repo: no names of people, partners or Zendesk account details. The Zendesk ids are worker secrets set at go-live, never `[vars]`.
- Commit messages: Conventional Commits, scope `zendesk-dm`, no Co-Authored-By or session trailers.

**Values pinned by the spec:**

| Name | Value |
|---|---|
| Switch | `ZENDESK_DM_ALERTS`: `off` (default) \| `test` \| `on` |
| Allowlist | `ZENDESK_DM_TEST_PUBKEYS`: comma-separated hex pubkeys |
| Text switch | `ZENDESK_DM_COPY_TEXT`: `"false"` (default); `"true"` only after Legal agrees |
| Link base | `MESSAGES_ADMIN_URL`, link `<base>/admin/messages?pubkey=<hex>` |
| Batch | 25 rows per tick |
| Backoff | 1, 5, 15, 60 minutes, then hourly; `failed` after 10 attempts |
| Outbox prune | `done` rows older than 30 days |
| Subject | `Moderation DM: <npub>` |
| Tags | `dm_inbound`; `dm_status_{active,suspended,banned,unknown}`; `dm_after_{notice,outcome,warning,reply}`, `dm_unprompted`; `dm_returning`; `dm_reply_not_sent` (set by a Zendesk trigger, removed on solve) |
| Solve sets | status `solved`, Category `trust___safety`, Issue `moderation_dm` |
| Group | `ZENDESK_DM_GROUP_ID`, a worker secret set at go-live. The live account specifics are kept with the team's private Zendesk notes. |
| Fields | `ZENDESK_DM_FIELD_PUBKEY`, `ZENDESK_DM_FIELD_NPUB`, `ZENDESK_DM_FIELD_CATEGORY`, `ZENDESK_DM_FIELD_ISSUE`, worker secrets set at go-live |
| Worker secret bindings (not bound in this PR) | `ZENDESK_DM_SUBDOMAIN`, `ZENDESK_DM_EMAIL`, `ZENDESK_DM_API_TOKEN`. The go-live PR maps them to whichever Secrets Store `secret_name` holds the chosen identity, so changing identity never touches code |

Internal note (exact lines, values filled in):

```
New message in Messages from <npub>.
Open the conversation: <link>
Account status: <active|suspended|banned|unknown>
Last thing we sent them: <a moderation notice|a report outcome|a community warning|a moderator reply|nothing>
Reply in Messages. Replies posted here are not sent yet.
```

## Review Focus

1. **Two overlapping cron runs** deliver the same outbox row: still exactly one ticket and one note. Owned by Task 6.
2. **An agent deletes or merges the ticket** (GET returns 404, or status `closed`): the next message makes a new or follow-up ticket instead of failing ten times. Owned by Task 6.
3. **A messy allowlist** (`" ABC…, npub1…,"`): entries are trimmed and lowercased, non-hex entries are ignored, and an empty allowlist in `test` enqueues nothing. Owned by Task 5.
4. **A typo in the switch** (`"On"`, `"true"`, `""`): only trimmed, case-insensitive `test` or `on` enable it; anything else is `off`. Owned by Task 5.
5. **The requester is created between search and create** (Zendesk 422, external id taken): search again and use that user, never fail the row. Owned by Task 6.

---

### Task 1: Tables, state and outbox store

**Files:**
- Create: `src/zendesk-dm/store.mjs`
- Create: `migrations/015-zendesk-dm.sql` (same DDL as the code)
- Test: `src/zendesk-dm/store.test.mjs`

**Interfaces:**
- Produces:
  - `initZendeskDmTables(db): Promise<void>` creates, in one `db.batch`:
    - `zendesk_dm_outbox(id INTEGER PRIMARY KEY AUTOINCREMENT, dm_log_id INTEGER NOT NULL UNIQUE, conversation_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, last_error TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, done_at TEXT)` plus index on `(status, next_attempt_at)`
    - `zendesk_dm_tickets(conversation_id TEXT PRIMARY KEY, ticket_id INTEGER NOT NULL, requester_id INTEGER NOT NULL, last_dm_log_id INTEGER NOT NULL, state TEXT NOT NULL, opened_at TEXT, solved_at TEXT, updated_at TEXT)`
    - `zendesk_dm_state(key TEXT PRIMARY KEY, value TEXT)`. The cursor lives here (design call: a D1 table keeps all module state in its own tables, no KV dependency).
  - `getState(db, key): Promise<string|null>`, `setState(db, key, value): Promise<void>` (upsert). Keys used: `cursor`, `disabled`, `last_reset_at`, `last_reset_skipped`.
  - `enqueueRows(db, rows: Array<{id:number, conversation_id:string}>): Promise<number>` inserts `OR IGNORE`, returns rows inserted.
  - `claimDeliverable(db, nowIso, limit): Promise<OutboxRow[]>` pending rows with `next_attempt_at IS NULL OR <= nowIso`, oldest id first, excluding any row with an earlier pending row in the same conversation.
  - `markDone(db, id, nowIso): Promise<boolean>`, `markRetry(db, id, {error, nextAttemptAt}): Promise<boolean>`, `markFailed(db, id, error): Promise<boolean>`. Each guarded `WHERE id = ? AND status = 'pending'`, `attempts = attempts + 1` in SQL, returns whether it changed a row.
  - `retryDelayMs(attempts): number` → 1, 5, 15, 60 minutes for attempts 1-4, then 60 minutes.
  - `MAX_ATTEMPTS = 10`.
  - `getTicketRow(db, conversationId)`, `upsertTicketRow(db, row)`, `listOpenTicketRows(db): Promise<TicketRow[]>`, `markTicketSolved(db, conversationId, nowIso)`.
  - `pruneZendeskDm(db): Promise<{outbox:number, tickets:number}>` deletes `done` outbox rows with `done_at < datetime('now','-30 days')`, and ticket rows whose `conversation_id` has no `dm_log` row.
  - `getOutboxCounts(db): Promise<{pending:number, failed:number, oldestPendingAt:string|null}>`.

- [ ] **Step 1: Write failing tests** in `store.test.mjs` (pattern: `src/moderation/private-report-intake.test.mjs`, `env.BLOSSOM_DB`, drop and re-init tables in `beforeEach`):
  - `enqueues a dm_log row once`: `enqueueRows` twice with the same id → `1` then `0`.
  - `claims oldest first and holds back a conversation behind its pending row`: rows A1, B1, A2 (A2 later in conversation A) → claim returns A1, B1 only.
  - `skips rows whose backoff has not passed`.
  - `retryDelayMs follows 1, 5, 15, 60 minutes then hourly`: attempts 1..6 → `[60e3, 300e3, 900e3, 3600e3, 3600e3, 3600e3]`.
  - `settles only a pending row`: `markDone` returns `true`, then `markRetry` on the same id returns `false`.
  - `a failed row no longer holds back its conversation`: A1 failed, A2 pending → claim returns A2.
  - `prunes old done rows and ticket rows with no dm_log`.
  - `state round-trips and upserts`.
- [ ] **Step 2: Run** `npx vitest run src/zendesk-dm/store.test.mjs` → FAIL (module not found).
- [ ] **Step 3: Implement** `store.mjs` and the migration with the DDL above.
- [ ] **Step 4: Run** the same command → PASS.
- [ ] **Step 5: Commit** `feat(zendesk-dm): outbox, ticket map and state tables (#244)`.

### Task 2: Formatting (pure)

**Files:**
- Create: `src/zendesk-dm/format.mjs`
- Test: `src/zendesk-dm/format.test.mjs`

**Interfaces:**
- Produces:
  - `toNpub(hex): string` (via `npubEncode` from `nostr-tools/nip19`).
  - `ticketSubject(hex): string` → `Moderation DM: <npub>`.
  - `messagesLink(baseUrl, hex): string` → `<base without trailing slash>/admin/messages?pubkey=<hex>`.
  - `lastSentKind(messageType|null): 'notice'|'outcome'|'warning'|'reply'|'none'` from `moderation_notice`, `report_outcome`, `community_warning`, `moderator_reply`, else `none`.
  - `messageTags({status, lastSent, returning}): string[]` → `dm_inbound`, `dm_status_<status>`, `dm_after_<kind>` or `dm_unprompted` for `none`, plus `dm_returning` when true.
  - `REPLACEABLE_TAGS: string[]`, every `dm_status_*`, `dm_after_*` and `dm_unprompted` (the set removed before the new ones are added).
  - `messageNote({npub, link, status, lastSent}): string`, the exact five lines in Global Constraints.
  - `solveNote(reason: 'reply'|'no_reply_needed'): string` → `Solved: a moderator replied in Messages.` or `Solved: marked No reply needed in Messages.`
- [ ] **Step 1: Write failing tests:**
  - `subject carries the full npub`: known hex → `Moderation DM: npub1…` (full 63-char npub, assert length).
  - `link strips a trailing slash from the base`.
  - `tags for a banned sender after a notice, returning` → exactly `['dm_inbound','dm_status_banned','dm_after_notice','dm_returning']`.
  - `unprompted sender gets dm_unprompted`.
  - `note matches the five spec lines` (full-string equality).
  - `REPLACEABLE_TAGS covers every status and after tag` and excludes `dm_inbound`, `dm_returning`.
- [ ] **Step 2: Run** `npx vitest run src/zendesk-dm/format.test.mjs` → FAIL.
- [ ] **Step 3: Implement** `format.mjs`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(zendesk-dm): ticket subject, tags and note text (#244)`.

### Task 3: Zendesk client

**Files:**
- Create: `src/zendesk-dm/client.mjs`
- Test: `src/zendesk-dm/client.test.mjs`

**Interfaces:**
- Produces:
  - `class ZendeskError extends Error` with `status` (HTTP status or `null` for timeout or network), `retryAfterSec` (number or `null`), `code` (Zendesk `error` field when present). Message never includes request bodies.
  - `createZendeskClient({subdomain, email, token, fetchImpl = fetch, timeoutMs = 10000})` returning:
    - `findUserByExternalId(externalId): Promise<{id:number}|null>`: `GET /api/v2/users/search.json?external_id=…`
    - `createEndUser({name, externalId}): Promise<{id:number}>`: `POST /api/v2/users.json` body `{user:{name, external_id, role:'end-user'}}`, no email
    - `findTicketByExternalId(externalId): Promise<{id:number, status:string}|null>`: `GET /api/v2/tickets.json?external_id=…`
    - `getTicket(id): Promise<{id:number, status:string}|null>`: `null` on 404
    - `createTicket(ticket): Promise<{id:number}>`: `POST /api/v2/tickets.json` body `{ticket}`
    - `updateTicket(id, ticket): Promise<void>`: `PUT /api/v2/tickets/{id}.json` body `{ticket}`
  - Auth: `Authorization: Basic base64("<email>/token:<token>")`. Base URL `https://<subdomain>.zendesk.com`.
  - Any non-2xx (except `getTicket` 404) throws `ZendeskError`; a 429 sets `retryAfterSec` from `Retry-After`. The timeout covers the body read (same approach as `postToRelayAdmin` in `src/index.mjs`).
- [ ] **Step 1: Write failing tests** with a stub `fetchImpl` recording calls:
  - `sends basic auth as email/token` (decode the header and assert `<email>/token:<token>`).
  - `createEndUser sends no email and role end-user`: body has no `email` key.
  - `getTicket returns null on 404`.
  - `429 throws with retryAfterSec from Retry-After`: header `"30"` → `30`.
  - `times out a body that never finishes`: stalled `ReadableStream`, `timeoutMs: 50` → `ZendeskError` with `status: null`.
  - `error message never contains the request body` (a body containing a marker string is absent from `err.message`).
- [ ] **Step 2: Run** `npx vitest run src/zendesk-dm/client.test.mjs` → FAIL.
- [ ] **Step 3: Implement** `client.mjs`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(zendesk-dm): minimal Zendesk REST client (#244)`.

### Task 4: Account status lookup

**Files:**
- Create: `src/zendesk-dm/account-status.mjs`
- Test: `src/zendesk-dm/account-status.test.mjs`

**Interfaces:**
- Consumes: `getRelayAdminUrl`, `getRelayAdminHeaders`, `resolveSecret` from `src/relay-admin-transport.mjs`.
- Produces:
  - `loadAccountStatus(env, {timeoutMs = 10000} = {}): Promise<(hex:string) => 'active'|'suspended'|'banned'|'unknown'>`. Two POSTs to `/api/relay-rpc`, `{method:'listbannedpubkeys',params:[]}` and `{method:'listsuspendedpubkeys',params:[]}`, over the `RELAY_ADMIN` service binding with `X-Admin-Key` when bound, else the public edge with `getRelayAdminHeaders(env)` (same transport rule as `src/moderation/private-report-intake.mjs` `resolveTransport`). Response `{success:true, result:[…]}`; each item is either a hex string or an object with `pubkey`. Lowercase everything.
  - Precedence: banned, then suspended, then active. If either call fails, the returned function answers `unknown` for every pubkey.
  - Why its own small call instead of `postToRelayAdmin`: that helper is private to `src/index.mjs`, and importing `index.mjs` here would break the extraction seam (comment this in the file).
- [ ] **Step 1: Write failing tests** with a fake `RELAY_ADMIN` binding (pattern: `relayAdmin = { fetch: vi.fn(...) }` in the private-report tests):
  - `banned wins over suspended`.
  - `accepts strings or {pubkey} items, any case`.
  - `unknown for everyone when a list call fails` (500 on suspended list).
  - `sends the admin key over the binding`.
- [ ] **Step 2: Run** `npx vitest run src/zendesk-dm/account-status.test.mjs` → FAIL.
- [ ] **Step 3: Implement** `account-status.mjs`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(zendesk-dm): look up banned and suspended status from the relay (#244)`.

### Task 5: Sync entry point: switch, forward-only cursor, enqueue

**Files:**
- Create: `src/zendesk-dm/sync.mjs`
- Test: `src/zendesk-dm/sync.test.mjs`

**Interfaces:**
- Consumes: Task 1 store, Task 3 `createZendeskClient`, Task 4 `loadAccountStatus`, `TYPED_MESSAGE_CUTOFF` and `initDmLogTable` from `src/nostr/dm-store.mjs` (tests only use `initDmLogTable` and `logDm` to seed rows).
- Produces:
  - `parseMode(value): 'off'|'test'|'on'`, trimmed and lowercased, anything else `off`.
  - `parseAllowlist(value): Set<string>` of trimmed, lowercased 64-hex entries; others dropped.
  - `runZendeskDmSync(env, {client, accountStatus, nowMs = Date.now(), budgetMs = 60000, clock = Date.now} = {}): Promise<Summary>`. `client` and `accountStatus` are injectable for tests; by default built from the secret bindings and `loadAccountStatus(env)`. `Summary = {mode, enqueued, delivered, retrying, failed, solved, reset:boolean, skipped:number, stoppedEarly:boolean, error?:string}`. Never throws.
  - Order per tick:
    1. `initZendeskDmTables`.
    2. `off`: `setState('disabled','1')`, return.
    3. Resolve `ZENDESK_DM_SUBDOMAIN`, `ZENDESK_DM_EMAIL`, `ZENDESK_DM_API_TOKEN` with `resolveSecret` (skipped when `client` is injected). Any missing: log once, return without touching state.
    4. Cursor: if no `cursor` or `disabled = '1'`: count typed rows with `id > old cursor` (0 when there was no cursor) as `skipped`, set `cursor = MAX(dm_log.id)` (0 if empty), `disabled = '0'`, `last_reset_at`, `last_reset_skipped`; `reset: true`. Log the skipped count. Existing pending outbox rows are kept and delivered (ruling: they are alerts owed from before the gap).
    5. Enqueue: typed rows with `id > cursor` ordered by id; in `test`, only rows whose `sender_pubkey` is in the allowlist. Advance `cursor` to the highest id scanned regardless.
    6. Deliver (Task 6), reconcile (Task 7), prune (Task 7).
  - `test` → `on` does not reset the cursor (only `off` sets `disabled`).
- [ ] **Step 1: Write failing tests** (seed `dm_log` with `logDm`; inject a recording fake `client` whose methods resolve to plausible values):
  - `parseMode treats only test and on as enabled`: `'On'`→`on`, `' test '`→`test`, `'true'`,`''`,`undefined`→`off`.
  - `parseAllowlist trims, lowercases and drops non-hex`: input `' ABC…(64), npub1xyz,,'` → set with the lowercase hex only.
  - `off makes no Zendesk calls and marks disabled`.
  - `missing secrets log and leave the cursor alone` (no `client` injected, no bindings).
  - `first enabled run sets the cursor to MAX(id) and enqueues nothing`.
  - `enqueues only typed rows after the cursor` (a `conversation_report` row and an outgoing row are not enqueued).
  - `test enqueues only allowlisted senders and still advances the cursor`.
  - `test with an empty allowlist enqueues nothing`.
  - `off then on resets and reports the skipped count` (3 typed rows during off → `skipped: 3`, none enqueued).
  - `test then on does not reset`.
- [ ] **Step 2: Run** `npx vitest run src/zendesk-dm/sync.test.mjs` → FAIL.
- [ ] **Step 3: Implement** steps 1 to 5 of `runZendeskDmSync` in `sync.mjs`, with deliver and reconcile as no-op internal functions filled in by Tasks 6 and 7.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(zendesk-dm): switch, forward-only cursor and enqueue (#244)`.

### Task 6: Delivery

**Files:**
- Modify: `src/zendesk-dm/sync.mjs` (the deliver step)
- Test: `src/zendesk-dm/sync.test.mjs` (new `describe('deliver')`)

**Interfaces:**
- Consumes: Tasks 1 to 5. The fake client from Task 5 tests grows into an in-memory Zendesk (`users`, `tickets` by id with `status`, `tags`, `comments`, `external_id`), so assertions read its state.
- Produces (behavior), per claimed row, at most 25, stopping when `budgetMs` is used or on a 429:
  - Read the row's `dm_log` entry: `sender_pubkey` (the person), its `id`, its `created_at`.
  - Context: `status = accountStatus(sender)`; `lastSent = lastSentKind(type of the latest row in the conversation with message_type in (moderation_notice, report_outcome, community_warning, moderator_reply) and id < row id)`; `returning` (new tickets only) = any typed row in the conversation with id < row id. `dm_returning` is not in `REPLACEABLE_TAGS`, so it stays on the ticket.
  - `accountStatus` is loaded once per tick, only when there is at least one row to deliver.
  - **No ticket row**, or `getTicket` → `null` (deleted), or status `closed`:
    1. Requester: `findUserByExternalId(npub)`, else `createEndUser({name: npub, externalId: npub})`; on a 422 from create, search again and use the result (Review Focus 5).
    2. Ticket external id `dm:<conversation_id>:<dm_log id>`. Before creating, `findTicketByExternalId` and adopt a match (protects retries and overlapping runs).
    3. `createTicket({requester_id, subject: ticketSubject(sender), group_id, status:'new', tags: messageTags(...), custom_fields:[{id: <pubkey field>, value: sender},{id: <npub field>, value: npub}], comment:{body: messageNote(...), public:false}, external_id, via_followup_source_id: <old ticket id, only when the old one is closed>, ticket_form_id: <ZENDESK_DM_FORM_ID>})`.
    4. `upsertTicketRow` with `state 'open'`.
  - **Open ticket:** read the live ticket, then one safe update (`safe_update`, `updated_stamp` from the read) with the private note, the status rule, and `tags` = the live tags minus `REPLACEABLE_TAGS`, plus `messageTags(...)`. `tags` replaces the whole list, so every other tag stays; a 409 means re-read and retry once.
  - **Solved ticket:** same update plus `status: 'open'`; ticket row back to `open`.
  - Success → `markDone`, ticket row `last_dm_log_id` = row id. Failure → `markRetry` with `retryDelayMs`, or `markFailed` at `MAX_ATTEMPTS`. A `ZendeskError` that means Zendesk is down or refusing us (429, a timeout, a 5xx, 401 or 403) ends delivery for the tick; a Retry-After wait is capped at one hour.
  - Ids come from worker secrets set at go-live: `ZENDESK_DM_GROUP_ID`, `ZENDESK_DM_FORM_ID`, `ZENDESK_DM_FIELD_PUBKEY`, `ZENDESK_DM_FIELD_NPUB`, `ZENDESK_DM_FIELD_CATEGORY`, `ZENDESK_DM_FIELD_ISSUE`. `MESSAGES_ADMIN_URL` comes from `[vars]`. All seven are required and checked together by `readZendeskDmConfig` (`config.mjs`) once per run, after the lock and before the cursor, enqueue, deliver and reconcile steps. If any is missing or malformed the run logs the names, makes no Zendesk call, leaves the cursor and outbox alone (so no message is lost once the config is fixed) and reports `configProblems`.
  - Text switch: when `ZENDESK_DM_COPY_TEXT === 'true'`, after the note succeeds, one more `updateTicket(id, {comment:{body: <dm_log.content>, public:true, author_id: <the ticket's live requester, else the stored one>}})`. Zendesk takes one comment per update, so a failure here retries the whole row; the retry sees the note already recorded in `last_dm_log_id` and does not post it again (spec trigger exclusions keep the requester from being emailed). Off by default; the go-live PRs leave it off.
- [ ] **Step 1: Write failing tests:**
  - `creates one ticket with the person as requester, private note, tags and fields` (assert `comment.public === false`, subject, `custom_fields`, tags, `ticket_form_id` set, and no comment anywhere contains the message content).
  - `copies the text as a requester-authored public comment only when the switch is "true"` (`"TRUE"` and unset copy nothing).
  - `never updates an existing user` (fake records no user-update call; existing user id is used).
  - `a second message adds a private note to the same ticket and swaps status tags` (`dm_status_active` → `dm_status_banned`).
  - `a message on a solved ticket reopens it`.
  - `a message after the ticket closed makes a follow-up` (`via_followup_source_id` = old id; ticket row points at the new ticket).
  - `a deleted ticket makes a new one` (Review Focus 2: `getTicket` → null).
  - `user created between search and create is reused on 422` (Review Focus 5).
  - `overlapping runs make one ticket` (Review Focus 1: two `runZendeskDmSync` calls awaited together → one ticket, one note).
  - `retries with backoff, then fails after 10 attempts, and a failed row stops blocking its conversation`.
  - `429 ends the tick's delivery early`.
  - `account status lookup failure still delivers with dm_status_unknown`.
- [ ] **Step 2: Run** `npx vitest run src/zendesk-dm/sync.test.mjs` → new tests FAIL.
- [ ] **Step 3: Implement** the deliver step.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(zendesk-dm): deliver typed messages as tickets and notes (#244)`.

### Task 7: Reconcile solves, prune, and status summary

**Files:**
- Modify: `src/zendesk-dm/sync.mjs` (reconcile and prune steps)
- Test: `src/zendesk-dm/sync.test.mjs` (new `describe('reconcile')`)

**Interfaces:**
- Consumes: Tasks 1 to 6.
- Produces:
  - `isAnswered({lastTypedAt, lastReplyAt, noReplyNeededAt}): false | 'reply' | 'no_reply_needed'`, exported and pure. `lastTypedAt <= lastReplyAt` → `reply`; else `lastTypedAt <= noReplyNeededAt` → `no_reply_needed`; else `false`. No 30-day window.
  - Reconcile, each tick after delivery: for every `listOpenTicketRows` row, read the conversation's latest typed `created_at` (all typed rows, so a pending undelivered message keeps it open), latest `moderator_reply` `created_at`, and `dm_conversation_reply_state.no_reply_needed_at`. If answered: `updateTicket(id, {status:'solved', custom_fields:[{id: Category, value:'trust___safety'},{id: Issue, value:'moderation_dm'}], tags: the live tags minus 'dm_reply_not_sent', plus the two field option tags, comment:{body: solveNote(reason), public:false}})` as one safe update built from a read of the ticket (a 409 means re-read and retry once), then `markTicketSolved`. A failure is logged and retried next tick (level-triggered); 404 marks the row solved (ticket gone).
  - Prune via `pruneZendeskDm` at the end of each enabled tick.
  - `getZendeskDmStatus(env): Promise<{mode, pending, failed, oldestPendingAt, cursor, lastResetAt, lastResetSkipped, openTickets}>` for the status route (Task 8).
- [ ] **Step 1: Write failing tests:**
  - `isAnswered: a reply in the same second answers` (`'2026-12-01 10:00:00'` both → `'reply'`).
  - `isAnswered: a mark set before an unseen message does not answer`.
  - `isAnswered ignores the 30-day window` (typed 40 days ago, no reply → `false`).
  - `solves on a Messages reply with Category, Issue, private note and removes dm_reply_not_sent`.
  - `solves on No reply needed with that note`.
  - `a pending undelivered message keeps the ticket open`.
  - `a failed solve (422) leaves the row open and retries next tick`.
  - `status reports pending, failed and oldest pending`.
- [ ] **Step 2: Run** `npx vitest run src/zendesk-dm/sync.test.mjs` → new tests FAIL.
- [ ] **Step 3: Implement** reconcile, prune and `getZendeskDmStatus`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(zendesk-dm): solve tickets when Messages answers them (#244)`.

### Task 8: Wire into the cron, add the status route and config

**Files:**
- Modify: `src/index.mjs` (cron block after the private-report delivery around line 5790; a new route near `/admin/api/stats` around line 2194)
- Modify: `wrangler.toml` (`[vars]`)
- Test: `src/zendesk-dm/wiring.test.mjs`

**Interfaces:**
- Consumes: `runZendeskDmSync`, `getZendeskDmStatus`.
- Produces:
  - Cron: `const { runZendeskDmSync } = await import('./zendesk-dm/sync.mjs');` in its own `try/catch`, after the private-report delivery, not gated on `NOSTR_PRIVATE_KEY`. Log one `[ZENDESK-DM]` summary line only when something happened or `error` is set.
  - Route: `GET /admin/api/zendesk-dm/status`, `requireAuth` first, returns `getZendeskDmStatus(env)` as JSON.
  - `[vars]` with a comment pointing at the spec and saying flips are PRs:
    `ZENDESK_DM_ALERTS = "off"`, `ZENDESK_DM_TEST_PUBKEYS = ""`, `ZENDESK_DM_COPY_TEXT = "false"`, `MESSAGES_ADMIN_URL = "https://moderation.admin.divine.video"` (matches `ADMIN_HOSTNAME`, `src/index.mjs:81`). The Zendesk ids are not `[vars]`: they are worker secrets set at go-live. The live account specifics are kept with the team's private Zendesk notes.
  - No `[[secrets_store_secrets]]` for Zendesk in this PR.
- [ ] **Step 1: Write failing tests** (auth mock pattern from `src/uploader-history.test.mjs`):
  - `status route requires auth` (no token → 401).
  - `status route returns the summary` (authorized → 200 with `mode: 'off'`).
  - `ships with the switch off, text off, and no Zendesk secret bound`: `node:fs` is not available in the Workers pool, so assert on `env` from `cloudflare:test`, which loads `wrangler.toml`: `env.ZENDESK_DM_ALERTS === 'off'`, `env.ZENDESK_DM_COPY_TEXT === 'false'`, `env.ZENDESK_DM_API_TOKEN === undefined`.
- [ ] **Step 2: Run** `npx vitest run src/zendesk-dm/wiring.test.mjs` → FAIL.
- [ ] **Step 3: Implement** the cron call, route and `[vars]`.
- [ ] **Step 4: Run** `npx vitest run src/zendesk-dm/` → PASS, then `npm run lint` → "Lint passed", then `npm test` → full suite green (if the pool flakes with "Timeout calling onTaskUpdate", re-run once and report it).
- [ ] **Step 5: Commit** `feat(zendesk-dm): run alerts from the cron and expose a status route, shipped off (#244)`.

---

## After the plan (rollout, not code tasks)

From the spec's Rollout section, each approved by the engineering lead: the Zendesk session (snapshot, Issue value, form, view, trigger exclusions, unsent-reply trigger, record the config diff); go-live PR 1 (bind `ZENDESK_DM_*` secrets, set the Zendesk id secrets, switch to `test`, allowlist the test pubkey) and the acceptance run; walkthrough and announcement; go-live PR 2 (`on`).
