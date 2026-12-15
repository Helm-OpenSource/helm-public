CREATE TABLE `CommitmentStatusWriteReceipt` (
  `id` VARCHAR(191) NOT NULL,
  `workspaceId` VARCHAR(191) NOT NULL,
  `actorUserId` VARCHAR(191) NOT NULL,
  `connectionId` VARCHAR(191) NOT NULL,
  `operationDigest` CHAR(64) NOT NULL,
  `payloadDigest` CHAR(64) NOT NULL,
  `commitmentId` VARCHAR(191) NOT NULL,
  `status` ENUM('OPEN', 'IN_PROGRESS', 'FULFILLED', 'CANCELED', 'OVERDUE') NOT NULL,
  `revision` CHAR(64) NOT NULL,
  `fulfilledAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `evolutionStartedAt` DATETIME(3) NULL,
  `evolutionRefreshedAt` DATETIME(3) NULL,
  UNIQUE INDEX `CommitmentStatusWrite_workspace_actor_op_key` (`workspaceId`, `actorUserId`, `operationDigest`),
  PRIMARY KEY (`id`),
  CONSTRAINT `CommitmentStatusWrite_workspace_fkey` FOREIGN KEY (`workspaceId`) REFERENCES `Workspace` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
