-- AlterTable
ALTER TABLE `EdgeBrief` ADD COLUMN `projectionJson` TEXT NULL, ALGORITHM=INSTANT;

-- CreateTable
CREATE TABLE `EdgeBriefGenerationReceipt` (
    `id` VARCHAR(191) NOT NULL,
    `workspaceId` VARCHAR(191) NOT NULL,
    `actorUserId` VARCHAR(191) NOT NULL,
    `actorBinding` VARCHAR(191) NOT NULL,
    `operationDigest` CHAR(64) NOT NULL,
    `requestDigest` CHAR(64) NOT NULL,
    `problemSpaceId` VARCHAR(191) NOT NULL,
    `briefId` VARCHAR(191) NOT NULL,
    `audience` ENUM('IC', 'DRI', 'PLAYER_COACH') NOT NULL,
    `action` ENUM('GENERATE', 'REFRESH') NOT NULL,
    `briefCreatedAt` DATETIME(3) NOT NULL,
    `briefUpdatedAt` DATETIME(3) NOT NULL,
    `revision` CHAR(64) NOT NULL,
    `projection` TEXT NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `EdgeBriefGeneration_workspace_problem_time_idx`(`workspaceId`, `problemSpaceId`, `createdAt`),
    UNIQUE INDEX `EdgeBriefGeneration_workspace_actor_op_key`(`workspaceId`, `actorBinding`, `operationDigest`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
