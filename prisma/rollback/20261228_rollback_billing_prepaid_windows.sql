-- Stop writers. Only empty installations may roll back. Never remove payment or attempt history.
DROP PROCEDURE IF EXISTS rollback_billing_prepaid_windows;
DELIMITER $$
CREATE PROCEDURE rollback_billing_prepaid_windows()
BEGIN
  IF EXISTS (SELECT 1 FROM PayerAccount WHERE kind = 'consumer') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: consumer accounts exist';
  END IF;
  IF EXISTS (SELECT 1 FROM _prisma_migrations WHERE migration_name LIKE '%billing%'
      AND migration_name > '20261228100000_billing_prepaid_windows') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: a later billing migration is applied; roll it back first';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'BillingPrepaidWindow') THEN
    IF EXISTS (SELECT 1 FROM BillingPrepaidWindow) THEN
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: prepaid attempts exist';
    END IF;
    DROP TABLE BillingPrepaidWindow;
  END IF;
  DELETE FROM _prisma_migrations WHERE migration_name = '20261228100000_billing_prepaid_windows';
END$$
DELIMITER ;
CALL rollback_billing_prepaid_windows();
DROP PROCEDURE rollback_billing_prepaid_windows;
