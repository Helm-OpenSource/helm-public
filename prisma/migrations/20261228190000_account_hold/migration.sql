-- No historical rows: absence of a hold means normal membership rules.
CREATE TABLE IF NOT EXISTS `AccountHold` (
  `userId` VARCHAR(191) NOT NULL,
  `deleted` BOOLEAN NOT NULL DEFAULT FALSE,
  `held` BOOLEAN NOT NULL DEFAULT TRUE,
  `members` TEXT NOT NULL,
  `revision` VARCHAR(36) NOT NULL,
  PRIMARY KEY (`userId`),
  INDEX `AccountHold_deleted_userId_idx` (`deleted`, `userId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
