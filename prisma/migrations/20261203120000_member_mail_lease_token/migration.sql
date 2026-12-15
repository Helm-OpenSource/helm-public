-- Member mail lease token (2026-12-03): a sync pass writes a fresh random token when it takes a mailbox's lease, and
-- every later write of that pass, the lease release included, requires that token. leaseOwner keeps naming the worker
-- for observation only. A worker that takes over its own expired lease therefore gets a new token, and the pass that
-- stalled can no longer write.
-- One nullable column appended to Mailbox: ADD COLUMN is INSTANT on MySQL 8.0 (expected, not measured here); existing
-- rows stay NULL, which means no pass holds them. No row changes.
-- Rollback: forward-only. Code from before this migration never reads or writes the column; dropping it is not a rollback.

ALTER TABLE `Mailbox` ADD COLUMN `leaseToken` VARCHAR(36) NULL;
