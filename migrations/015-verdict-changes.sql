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
