-- Member mail (2026-12-03, phase 1): a member connects their own company mailbox read-only and the sync worker
-- copies the inbox and sent folders into these six tables. New tables only; no existing table is touched. No code
-- writes them yet and the deployment switch for the feature comes with a later change; until then every table
-- stays empty.
--
-- Mailbox: one row per connected mailbox. A PERSONAL mailbox belongs to exactly one member (one per member per
-- workspace; MySQL admits repeated NULLs, so SHARED rows without an owner coexist). The credential is held in a
-- vault outside the database; only its reference is stored. lastSyncAttemptAt is written by the worker's lease
-- claim and drives the polling interval.
-- MailboxAccess: who may read a mailbox, one row per member; a personal mailbox's owner has a row of their own too.
-- MailboxFolderState: per-folder IMAP watermark (UIDVALIDITY, last UID, backfill cursor).
-- MailMessage / MailMessageBody / MailAttachment: message headers, the plain-text body, and attachment metadata
-- only (file name, type, size; never content).
--
-- Closed sets are VARCHAR plus CHECK, not Prisma enums. No foreign keys (relationMode = "prisma").
-- Rollback: forward-only. Roll back the code and keep the tables; dropping them is not a rollback.

CREATE TABLE IF NOT EXISTS `Mailbox` (
    `id` VARCHAR(191) NOT NULL,
    `workspaceId` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(16) NOT NULL,
    `address` VARCHAR(191) NOT NULL,
    `ownerUserId` VARCHAR(191) NULL,
    `status` VARCHAR(24) NOT NULL,
    `credentialRef` TEXT NULL,
    `retiredCredentialRef` TEXT NULL,
    `consentVersion` VARCHAR(32) NOT NULL,
    `consentAt` DATETIME(3) NOT NULL,
    `consentByUserId` VARCHAR(191) NOT NULL,
    `authFailureCount` INTEGER NOT NULL DEFAULT 0,
    `lastSyncAttemptAt` DATETIME(3) NULL,
    `lastSyncAt` DATETIME(3) NULL,
    `lastSyncErrorCode` VARCHAR(64) NULL,
    `disconnectRequestedAt` DATETIME(3) NULL,
    `leaseOwner` VARCHAR(64) NULL,
    `leaseExpiresAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `Mailbox_status_lastSyncAttemptAt_idx`(`status`, `lastSyncAttemptAt`),
    UNIQUE INDEX `Mailbox_workspaceId_address_key`(`workspaceId`, `address`),
    UNIQUE INDEX `Mailbox_workspaceId_ownerUserId_key`(`workspaceId`, `ownerUserId`),
    PRIMARY KEY (`id`),
    CONSTRAINT `Mailbox_kind_chk` CHECK (`kind` IN ('PERSONAL', 'SHARED')),
    CONSTRAINT `Mailbox_status_chk` CHECK (`status` IN ('PENDING_VERIFY', 'ACTIVE', 'AUTH_FAILED', 'DISCONNECTING')),
    CONSTRAINT `Mailbox_owner_shape_chk` CHECK (
      (`kind` = 'PERSONAL' AND `ownerUserId` IS NOT NULL) OR (`kind` = 'SHARED' AND `ownerUserId` IS NULL))
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `MailboxAccess` (
    `id` VARCHAR(191) NOT NULL,
    `mailboxId` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `canRead` BOOLEAN NOT NULL DEFAULT true,
    `canSend` BOOLEAN NOT NULL DEFAULT false,
    `grantedByUserId` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `MailboxAccess_userId_idx`(`userId`),
    UNIQUE INDEX `MailboxAccess_mailboxId_userId_key`(`mailboxId`, `userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `MailboxFolderState` (
    `id` VARCHAR(191) NOT NULL,
    `mailboxId` VARCHAR(191) NOT NULL,
    `folderRole` VARCHAR(8) NOT NULL,
    `folderPath` VARCHAR(255) NOT NULL,
    `uidValidity` BIGINT NOT NULL,
    `lastUid` BIGINT NOT NULL DEFAULT 0,
    `backfillCursorUid` BIGINT NULL,
    `backfillDone` BOOLEAN NOT NULL DEFAULT false,
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `MailboxFolderState_mailboxId_folderRole_key`(`mailboxId`, `folderRole`),
    PRIMARY KEY (`id`),
    CONSTRAINT `MailboxFolderState_folderRole_chk` CHECK (`folderRole` IN ('INBOX', 'SENT'))
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `MailMessage` (
    `id` VARCHAR(191) NOT NULL,
    `workspaceId` VARCHAR(191) NOT NULL,
    `mailboxId` VARCHAR(191) NOT NULL,
    `folderRole` VARCHAR(8) NOT NULL,
    `uidValidity` BIGINT NOT NULL,
    `uid` BIGINT NOT NULL,
    `rfcMessageIdHash` CHAR(64) NULL,
    `threadKey` CHAR(64) NOT NULL,
    `subject` TEXT NOT NULL,
    `fromName` VARCHAR(255) NULL,
    `fromAddress` VARCHAR(320) NULL,
    `toJson` LONGTEXT NOT NULL,
    `ccJson` LONGTEXT NOT NULL,
    `sentAt` DATETIME(3) NULL,
    `receivedAt` DATETIME(3) NOT NULL,
    `direction` VARCHAR(8) NOT NULL,
    `hasAttachments` BOOLEAN NOT NULL DEFAULT false,
    `sizeBytes` INTEGER NOT NULL,
    `bodyState` VARCHAR(16) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `MailMessage_mailboxId_threadKey_receivedAt_idx`(`mailboxId`, `threadKey`, `receivedAt`),
    INDEX `MailMessage_mailboxId_receivedAt_idx`(`mailboxId`, `receivedAt`),
    INDEX `MailMessage_bodyState_receivedAt_idx`(`bodyState`, `receivedAt`),
    UNIQUE INDEX `MailMessage_mailboxId_folderRole_uidValidity_uid_key`(`mailboxId`, `folderRole`, `uidValidity`, `uid`),
    UNIQUE INDEX `MailMessage_mailboxId_folderRole_rfcMessageIdHash_key`(`mailboxId`, `folderRole`, `rfcMessageIdHash`),
    PRIMARY KEY (`id`),
    CONSTRAINT `MailMessage_folderRole_chk` CHECK (`folderRole` IN ('INBOX', 'SENT')),
    CONSTRAINT `MailMessage_direction_chk` CHECK (`direction` IN ('INBOUND', 'OUTBOUND')),
    CONSTRAINT `MailMessage_bodyState_chk` CHECK (`bodyState` IN ('STORED', 'PARSE_FAILED', 'PURGED'))
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `MailMessageBody` (
    `messageId` VARCHAR(191) NOT NULL,
    `textBody` LONGTEXT NOT NULL,
    `truncated` BOOLEAN NOT NULL DEFAULT false,
    `bytes` INTEGER NOT NULL,

    PRIMARY KEY (`messageId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `MailAttachment` (
    `id` VARCHAR(191) NOT NULL,
    `messageId` VARCHAR(191) NOT NULL,
    `filename` VARCHAR(255) NOT NULL,
    `contentType` VARCHAR(127) NOT NULL,
    `sizeBytes` INTEGER NOT NULL,

    INDEX `MailAttachment_messageId_idx`(`messageId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
