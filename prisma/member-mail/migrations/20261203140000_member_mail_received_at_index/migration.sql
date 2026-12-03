-- Member mail receivedAt index (2026-12-03): retention deletes whole messages oldest first with
-- `WHERE receivedAt <= ? ORDER BY receivedAt LIMIT ?` across all mailboxes, which no existing index serves as a
-- leading range (the others start with mailboxId or bodyState). This index lets that query read only the expired rows.
-- One secondary index on an existing table: CREATE INDEX runs as an INPLACE build with concurrent reads and writes
-- (no table rebuild) on MySQL 8.0 / 8.4 (expected, not measured here); on an empty table it costs nothing. No row changes.
-- Rollback: forward-only. Code from before this migration does not depend on the index; dropping it is not a rollback.

CREATE INDEX `MailMessage_receivedAt_idx` ON `MailMessage`(`receivedAt`);
