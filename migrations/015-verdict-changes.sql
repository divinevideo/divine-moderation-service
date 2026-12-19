-- The triggers below write to moderation_verdict_changes inside each insert
-- into moderation_results and each change to its action, so a missing log
-- table fails those writes, bans included. To roll this back, drop both
-- triggers before the table:
--   DROP TRIGGER IF EXISTS moderation_verdict_changes_insert;
--   DROP TRIGGER IF EXISTS moderation_verdict_changes_update;
--   DROP TABLE IF EXISTS moderation_verdict_changes;
-- Re-creating the table restarts seq at 1, so the log can end up behind a
-- consumer's cursor.
-- /api/v1/verdict-changes answers 409 cursor_ahead_of_log while the log is
-- behind, but only until its highest seq reaches the old cursor, so don't
-- wait for it.
-- After re-applying this migration, reset funnelcake's whole
-- blocked-media-feed state, not only its cursor, with its job suspended and no
-- run in flight, since a run saves the state it started with over the reset
-- when it ends. The backlog below holds only rows that may block now, so a
-- lift made while the triggers were gone reaches funnelcake promptly only
-- through the reconcile that a full reset runs again.
CREATE TABLE IF NOT EXISTS moderation_verdict_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  sha256 TEXT NOT NULL,
  changed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TRIGGER IF NOT EXISTS moderation_verdict_changes_insert
AFTER INSERT ON moderation_results
BEGIN
  INSERT INTO moderation_verdict_changes (sha256) VALUES (NEW.sha256);
END;

CREATE TRIGGER IF NOT EXISTS moderation_verdict_changes_update
AFTER UPDATE OF action ON moderation_results
WHEN OLD.action IS NOT NEW.action
BEGIN
  INSERT INTO moderation_verdict_changes (sha256) VALUES (NEW.sha256);
END;

-- Backlog: every row that may currently block, so the consumer's first
-- catch-up delivers it. Re-running this statement only adds duplicates,
-- which the consumer tolerates.
INSERT INTO moderation_verdict_changes (sha256)
SELECT sha256 FROM moderation_results
WHERE action IN ('PERMANENT_BAN', 'QUARANTINE', 'DELETE', 'AGE_RESTRICTED')
ORDER BY sha256;
