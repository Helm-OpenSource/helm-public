-- CreateTable
CREATE TABLE `AiDeviceUnifiedPairing` (
    `id` VARCHAR(191) NOT NULL,
    `pollDigest` CHAR(64) NOT NULL,
    `codeDigest` CHAR(64) NULL,
    `deviceLabel` VARCHAR(80) NOT NULL,
    `sharedClientType` VARCHAR(32) NOT NULL,
    `sharedPairingId` VARCHAR(191) NULL,
    `businessPairingId` VARCHAR(191) NULL,
    `sourceDigest` CHAR(64) NOT NULL,
    `callbackUri` VARCHAR(64) NULL,
    `codeChallenge` CHAR(43) NULL,
    `status` VARCHAR(16) NOT NULL,
    `oneClick` BOOLEAN NOT NULL DEFAULT false,
    `receiptDigest` CHAR(64) NULL,
    `receiptExpiresAt` DATETIME(3) NULL,
    `userId` VARCHAR(191) NULL,
    `workspaceId` VARCHAR(191) NULL,
    `lastPollAt` DATETIME(3) NULL,
    `version` INTEGER NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `AiDeviceUnifiedPairing_pollDigest_key`(`pollDigest`),
    UNIQUE INDEX `AiDeviceUnifiedPairing_codeDigest_key`(`codeDigest`),
    UNIQUE INDEX `AiDeviceUnifiedPairing_sharedPairingId_key`(`sharedPairingId`),
    UNIQUE INDEX `AiDeviceUnifiedPairing_businessPairingId_key`(`businessPairingId`),
    UNIQUE INDEX `AiDeviceUnifiedPairing_receiptDigest_key`(`receiptDigest`),
    INDEX `AiDeviceUnifiedPairing_expiresAt_idx`(`expiresAt`),
    INDEX `AiDeviceUnifiedPairing_sourceDigest_expiresAt_idx`(`sourceDigest`, `expiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AiDeviceOneClickBaseline` (
    `connectionId` VARCHAR(191) NOT NULL,
    `scopesJson` TEXT NOT NULL,
    `recordedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`connectionId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
