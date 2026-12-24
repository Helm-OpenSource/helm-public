-- AlterTable
ALTER TABLE `AiDevicePairing` ADD COLUMN `storageClass` VARCHAR(32) NULL, ALGORITHM=INSTANT;

-- AlterTable
ALTER TABLE `AiDeviceUnifiedPairing` ADD COLUMN `storageClass` VARCHAR(32) NULL, ALGORITHM=INSTANT;
