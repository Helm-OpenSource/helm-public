-- CreateTable
CREATE TABLE `MeetingMemoryWriteReceipt` (
    `id` VARCHAR(191) NOT NULL,
    `workspaceId` VARCHAR(191) NOT NULL,
    `actorUserId` VARCHAR(191) NOT NULL,
    `operationDigest` CHAR(64) NOT NULL,
    `payloadDigest` CHAR(64) NOT NULL,
    `meetingId` VARCHAR(191) NOT NULL,
    `kind` ENUM('BLOCKER', 'COMMITMENT') NOT NULL,
    `recordId` VARCHAR(191) NOT NULL,
    `initialStatus` ENUM('OPEN', 'OVERDUE') NOT NULL,
    `deltaEventId` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `evolutionAttemptId` CHAR(36) NULL,
    `evolutionLeaseUntil` DATETIME(3) NULL,
    `evolutionRefreshedAt` DATETIME(3) NULL,

    INDEX `MeetingMemoryWrite_workspace_meeting_time_idx`(`workspaceId`, `meetingId`, `createdAt`),
    UNIQUE INDEX `MeetingMemoryWrite_workspace_actor_op_key`(`workspaceId`, `actorUserId`, `operationDigest`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
