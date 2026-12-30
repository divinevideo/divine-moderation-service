-- Zendesk alerts for moderation DMs (#244): outbox, conversation-to-ticket map
-- and module state. The same DDL runs in code (src/zendesk-dm/store.mjs
-- initZendeskDmTables) because CI deploys without running D1 migrations.

CREATE TABLE IF NOT EXISTS zendesk_dm_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dm_log_id INTEGER NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  done_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_zendesk_dm_outbox_pending ON zendesk_dm_outbox(status, next_attempt_at);

CREATE TABLE IF NOT EXISTS zendesk_dm_tickets (
  conversation_id TEXT PRIMARY KEY,
  ticket_id INTEGER NOT NULL,
  requester_id INTEGER NOT NULL,
  last_dm_log_id INTEGER NOT NULL,
  state TEXT NOT NULL,
  opened_at TEXT,
  solved_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS zendesk_dm_state (
  key TEXT PRIMARY KEY,
  value TEXT
);
