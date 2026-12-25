-- Existing organizations have no personal owner. Multiple NULLs are valid.
ALTER TABLE `Workspace`
  ADD COLUMN `personalOwnerUserId` VARCHAR(191) NULL,
  ADD UNIQUE INDEX `Workspace_personalOwnerUserId_key` (`personalOwnerUserId`),
  ALGORITHM=INPLACE, LOCK=NONE;
