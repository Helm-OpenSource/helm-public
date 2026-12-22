-- Revert the reader first. Both indexes are secondary and the original payer constraints stay in place.
DROP PROCEDURE IF EXISTS `rollback_billing_reconciliation_indexes`;
DELIMITER $$
CREATE PROCEDURE `rollback_billing_reconciliation_indexes`()
BEGIN
  IF EXISTS (SELECT 1 FROM `_prisma_migrations` WHERE `migration_name` LIKE '%billing%'
     AND `migration_name` > '20261222210000_billing_reconciliation_indexes') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: a later billing migration is applied; roll it back first';
  END IF;
  -- A retry after the atomic ALTER but before the migration record was removed has neither index.
  IF EXISTS (SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'BillingReservation'
     AND INDEX_NAME IN ('BillingReservation_workspace_day_time_id_idx', 'BillingReservation_workspace_operation_day_idx')) THEN
    ALTER TABLE `BillingReservation`
      DROP INDEX `BillingReservation_workspace_day_time_id_idx`,
      DROP INDEX `BillingReservation_workspace_operation_day_idx`,
      ALGORITHM=INPLACE, LOCK=NONE;
  END IF;
  DELETE FROM `_prisma_migrations` WHERE `migration_name` = '20261222210000_billing_reconciliation_indexes';
END$$
DELIMITER ;
CALL `rollback_billing_reconciliation_indexes`();
DROP PROCEDURE `rollback_billing_reconciliation_indexes`;
