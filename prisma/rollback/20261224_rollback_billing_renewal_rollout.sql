-- Only for a roll-out with no pending or approved renewals. Stop and drain both deployment and
-- approval writers, close the inventory, and use a stop-on-error client before earlier rollbacks.
DROP PROCEDURE IF EXISTS `rollback_billing_renewal_rollout`;
DELIMITER $$
CREATE PROCEDURE `rollback_billing_renewal_rollout`()
BEGIN
  IF EXISTS (SELECT 1 FROM `_prisma_migrations` WHERE `migration_name` LIKE '%billing%'
     AND `migration_name` > '20261224090000_billing_renewal_rollout') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: a later billing migration is applied; roll it back first';
  END IF;
  IF EXISTS (SELECT 1 FROM `PlatformBillingOperation` WHERE `kind` = 'spend_grant_renewal' AND `state` <> 'rejected') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: renewal pending or applied';
  END IF;
  -- Permit retry after the atomic DROP and before the migration record was removed.
  IF (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'BillingRenewalRollout') > 0 THEN
    IF EXISTS (SELECT 1 FROM `BillingRenewalRollout`) THEN
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: close reader inventory first';
    END IF;
    DROP TABLE `BillingRenewalRollout`;
  END IF;
  DELETE FROM `_prisma_migrations` WHERE `migration_name` = '20261224090000_billing_renewal_rollout';
END$$
DELIMITER ;
CALL `rollback_billing_renewal_rollout`();
DROP PROCEDURE `rollback_billing_renewal_rollout`;
