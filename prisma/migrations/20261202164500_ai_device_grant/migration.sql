CREATE TABLE `AiDeviceGrant` (
  `id` VARCHAR(191) NOT NULL,
  `connectionId` VARCHAR(191) NOT NULL,
  `connectionVersion` INTEGER NOT NULL,
  `audience` VARCHAR(191) NOT NULL,
  `accessDigest` CHAR(64) NOT NULL,
  `refreshDigest` CHAR(64) NOT NULL,
  `issuedAt` DATETIME(3) NOT NULL,
  `accessExpiresAt` DATETIME(3) NOT NULL,
  `expiresAt` DATETIME(3) NOT NULL,
  `revokedAt` DATETIME(3) NULL,
  `lastRefreshAt` DATETIME(3) NULL,
  `version` INTEGER NOT NULL DEFAULT 0,
  UNIQUE INDEX `AiDeviceGrant_connectionId_key` (`connectionId`),
  UNIQUE INDEX `AiDeviceGrant_accessDigest_key` (`accessDigest`),
  UNIQUE INDEX `AiDeviceGrant_refreshDigest_key` (`refreshDigest`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `AiDeviceRetiredRefresh` (
  `digest` CHAR(64) NOT NULL,
  `grantId` VARCHAR(191) NOT NULL,
  INDEX `AiDeviceRetiredRefresh_grantId_idx` (`grantId`),
  PRIMARY KEY (`digest`),
  CONSTRAINT `AiDeviceRetiredRefresh_grantId_fkey` FOREIGN KEY (`grantId`) REFERENCES `AiDeviceGrant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
