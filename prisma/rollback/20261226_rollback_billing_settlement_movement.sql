-- Empty installation only. Stop and drain all settlement writers, readers and grant controllers first.
-- Run via a stop-on-error client. Never clear evidence or revocations to make the rollback pass.
DROP PROCEDURE IF EXISTS rollback_billing_settlement_movement;
DELIMITER $$
CREATE PROCEDURE rollback_billing_settlement_movement()
BEGIN
  IF EXISTS (SELECT 1 FROM _prisma_migrations WHERE migration_name LIKE '%billing%'
     AND migration_name > '20261226110000_billing_settlement_movement') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: a later billing migration is applied; roll it back first';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME IN ('BillingSettlementMovement', 'BillingMovementReadGrant')) THEN
    IF EXISTS (SELECT 1 FROM BillingSettlementMovement) OR EXISTS (SELECT 1 FROM BillingMovementReadGrant) THEN
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: movement evidence or read grants exist; fix forward';
    END IF;
    DROP TABLE BillingSettlementMovement, BillingMovementReadGrant;
  END IF;
  DELETE FROM _prisma_migrations WHERE migration_name = '20261226110000_billing_settlement_movement';
END$$
DELIMITER ;
CALL rollback_billing_settlement_movement();
DROP PROCEDURE rollback_billing_settlement_movement;
