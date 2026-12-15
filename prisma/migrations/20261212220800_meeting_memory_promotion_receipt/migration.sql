-- CreateTable
CREATE TABLE `RuntimeMemoryPromotionOperation` (
    `id` VARCHAR(191) NOT NULL,
    `workspaceId` VARCHAR(191) NOT NULL,
    `actorUserId` VARCHAR(191) NOT NULL,
    `operationDigest` CHAR(64) NOT NULL,
    `meetingId` VARCHAR(191) NOT NULL,
    `runtimeSessionId` VARCHAR(191) NOT NULL,
    `capturedAt` DATETIME(3) NOT NULL,
    `metricDate` DATETIME(3) NOT NULL,
    `metricSnapshot` TEXT NOT NULL,
    `metricsState` ENUM('PENDING', 'RECORDED', 'NEWER_SNAPSHOT_KEPT') NOT NULL DEFAULT 'PENDING',

    INDEX `RuntimePromotionOperation_meeting_time_idx`(`workspaceId`, `meetingId`, `capturedAt`),
    UNIQUE INDEX `RuntimePromotionOperation_actor_op_key`(`workspaceId`, `actorUserId`, `operationDigest`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `RuntimeMemoryPromotionItem` (
    `operationId` VARCHAR(191) NOT NULL,
    `candidateId` VARCHAR(191) NOT NULL,
    `candidateVersion` DATETIME(3) NOT NULL,
    `candidateStatus` ENUM('PENDING_VERIFICATION', 'VERIFIED', 'DEFERRED', 'REJECTED', 'PROMOTED') NOT NULL,
    `state` ENUM('PENDING', 'RECORDED', 'CANDIDATE_CHANGED', 'SCOPE_CONFLICT') NOT NULL DEFAULT 'PENDING',
    `promotionId` VARCHAR(191) NULL,
    `disposition` ENUM('PROMOTED', 'REJECTED', 'DEFERRED') NULL,
    `createdPromotion` BOOLEAN NOT NULL DEFAULT false,

    INDEX `RuntimePromotionItem_op_state_idx`(`operationId`, `state`, `candidateId`),
    PRIMARY KEY (`operationId`, `candidateId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
