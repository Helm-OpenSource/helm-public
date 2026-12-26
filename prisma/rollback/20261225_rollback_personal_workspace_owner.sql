-- Stop writers and verify zero personal workspaces before dropping the discriminator.
-- Fail closed if any owner remains. Never convert personal data into an organization.
SET @rollback_owner = IF(EXISTS(SELECT 1 FROM Workspace WHERE personalOwnerUserId IS NOT NULL),
  'SELECT * FROM `rollback_blocked_personal_owners_exist`',
  'ALTER TABLE Workspace DROP INDEX Workspace_personalOwnerUserId_key, DROP COLUMN personalOwnerUserId');
PREPARE rollback_owner_stmt FROM @rollback_owner;
EXECUTE rollback_owner_stmt;
DEALLOCATE PREPARE rollback_owner_stmt;
