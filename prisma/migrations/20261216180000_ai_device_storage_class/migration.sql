-- AlterTable
ALTER TABLE `AiDevicePairing` ADD COLUMN `storageClass` VARCHAR(16) NULL, ALGORITHM=INSTANT;

-- AlterTable
ALTER TABLE `AiDeviceUnifiedPairing` ADD COLUMN `storageClass` VARCHAR(16) NULL, ALGORITHM=INSTANT;
