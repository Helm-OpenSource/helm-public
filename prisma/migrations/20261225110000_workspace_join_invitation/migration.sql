CREATE TABLE `WorkspaceJoinInvitation` (
  `id` VARCHAR(191) NOT NULL,
  `workspaceId` VARCHAR(191) NOT NULL,
  `userId` VARCHAR(191) NOT NULL,
  `inviterId` VARCHAR(191) NOT NULL,
  `contactHash` CHAR(64) NOT NULL,
  `role` ENUM('OWNER','BILLING_ADMIN','ADMIN','OPERATOR','REVIEWER','MEMBER') NOT NULL,
  `title` VARCHAR(191) NULL,
  `persona` VARCHAR(191) NULL,
  `rolePresetKey` VARCHAR(191) NOT NULL,
  `definitionJson` LONGTEXT NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `expiresAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `WorkspaceJoinInvitation_workspaceId_userId_key` (`workspaceId`,`userId`),
  INDEX `WorkspaceJoinInvitation_userId_expiresAt_idx` (`userId`,`expiresAt`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
