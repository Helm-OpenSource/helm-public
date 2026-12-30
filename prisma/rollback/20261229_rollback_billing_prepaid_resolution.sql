-- Stop admission and resolution writers. Never discard even a provisional decision.
DROP PROCEDURE IF EXISTS rollback_billing_prepaid_resolution;
DELIMITER $$
CREATE PROCEDURE rollback_billing_prepaid_resolution()
BEGIN
  IF EXISTS (SELECT 1 FROM _prisma_migrations WHERE migration_name LIKE '%billing%'
      AND migration_name > '20261229120000_billing_prepaid_resolution') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: later billing migration';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'BillingPrepaidEvent') THEN
    IF EXISTS (SELECT 1 FROM BillingPrepaidEvent) THEN
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: prepaid evidence exists';
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'BillingPrepaidWindow') THEN
    IF EXISTS (SELECT 1 FROM BillingPrepaidWindow) THEN
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: prepaid evidence exists';
    END IF;
  END IF;
  -- Owner wallet reads require the event table even before the first hold.
  IF EXISTS (SELECT 1 FROM PayerAccount WHERE kind = 'consumer') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: consumer accounts exist';
  END IF;
  DROP TABLE IF EXISTS BillingPrepaidEvent;
  DROP TABLE IF EXISTS BillingPrepaidScope;
  DELETE FROM _prisma_migrations WHERE migration_name = '20261229120000_billing_prepaid_resolution';
END$$
DELIMITER ;
CALL rollback_billing_prepaid_resolution();
DROP PROCEDURE rollback_billing_prepaid_resolution;
