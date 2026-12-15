ALTER TABLE `ImportJob`
  ADD COLUMN `operationKey` VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN `contentHash` CHAR(64) NULL,
  ADD UNIQUE INDEX `ImportJob_workspaceId_createdByUserId_operationKey_key` (`workspaceId`, `createdByUserId`, `operationKey`),
  ALGORITHM=INPLACE, LOCK=NONE;
