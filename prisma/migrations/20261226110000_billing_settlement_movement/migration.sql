-- Empty and additive. Schema rollback only before first use. Neither role is granted access by this migration.
CREATE TABLE BillingSettlementMovement (
  evidenceRef VARCHAR(191) NOT NULL,
  reservationId VARCHAR(191) NOT NULL,
  chargeId VARCHAR(191) NOT NULL,
  payerAccountId VARCHAR(191) NOT NULL,
  chargeTransactionId VARCHAR(191) NOT NULL,
  creditTransactionId VARCHAR(191) NULL,
  overdraftTransactionId VARCHAR(191) NULL,
  walletBeforeFen BIGINT NOT NULL,
  walletAfterFen BIGINT NOT NULL,
  creditUsedBeforeFen BIGINT NOT NULL,
  creditUsedAfterFen BIGINT NOT NULL,
  createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (evidenceRef),
  UNIQUE INDEX BillingSettlementMovement_reservationId_key (reservationId),
  UNIQUE INDEX BillingSettlementMovement_chargeId_key (chargeId),
  UNIQUE INDEX BillingSettlementMovement_chargeTransactionId_key (chargeTransactionId),
  UNIQUE INDEX BillingSettlementMovement_creditTransactionId_key (creditTransactionId),
  UNIQUE INDEX BillingSettlementMovement_overdraftTransactionId_key (overdraftTransactionId),
  CONSTRAINT movement_snapshots CHECK (walletBeforeFen >= walletAfterFen AND walletAfterFen >= 0
    AND creditUsedAfterFen >= creditUsedBeforeFen AND creditUsedBeforeFen >= 0
    AND (creditTransactionId IS NULL) = (creditUsedBeforeFen = creditUsedAfterFen))
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- Only a newly inserted charge on a still open reservation can acquire evidence. Never attach it to a legacy settlement.
CREATE TRIGGER BillingSettlementMovement_guard_insert BEFORE INSERT ON BillingSettlementMovement
FOR EACH ROW BEGIN
 IF NOT EXISTS (SELECT 1 FROM BillingReservation r JOIN BillingCharge c ON c.reservationId = r.id
   WHERE r.id = NEW.reservationId AND BINARY r.id = BINARY NEW.reservationId AND BINARY c.reservationId = BINARY r.id
     AND r.state IN ('held','unknown') AND r.billingMode = 'enforce' AND c.billingMode = 'enforce'
     AND BINARY c.id = BINARY NEW.chargeId AND BINARY c.payerAccountId = BINARY NEW.payerAccountId
     AND BINARY r.payerAccountId = BINARY NEW.payerAccountId AND BINARY c.fundsTransactionId = BINARY NEW.chargeTransactionId
     AND BINARY c.evidenceRef <> BINARY NEW.evidenceRef AND c.chargeFen > 0 FOR SHARE) THEN
   SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='billing_movement_origin_invalid';
 END IF;
END;
CREATE TRIGGER BillingSettlementMovement_no_update BEFORE UPDATE ON BillingSettlementMovement
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='billing_movement_immutable';
CREATE TRIGGER BillingSettlementMovement_no_delete BEFORE DELETE ON BillingSettlementMovement
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='billing_movement_immutable';

CREATE TABLE BillingMovementReadGrant (
  id VARCHAR(191) NOT NULL,
  userId VARCHAR(191) NOT NULL,
  workspaceId VARCHAR(191) NOT NULL,
  operationRef VARCHAR(191) NOT NULL,
  payerAccountId VARCHAR(191) NOT NULL,
  approvalRef VARCHAR(191) NOT NULL,
  validFrom DATETIME(3) NOT NULL,
  validUntil DATETIME(3) NOT NULL,
  revokedAt DATETIME(3) NULL,
  PRIMARY KEY (id),
  CONSTRAINT movement_read_window CHECK (validUntil > validFrom AND CHAR_LENGTH(TRIM(approvalRef)) > 0)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TRIGGER BillingMovementReadGrant_guard_update BEFORE UPDATE ON BillingMovementReadGrant
FOR EACH ROW BEGIN
 IF OLD.revokedAt IS NOT NULL OR NEW.revokedAt IS NULL OR BINARY NEW.id <> BINARY OLD.id
    OR BINARY NEW.userId <> BINARY OLD.userId OR BINARY NEW.workspaceId <> BINARY OLD.workspaceId
    OR BINARY NEW.operationRef <> BINARY OLD.operationRef OR BINARY NEW.payerAccountId <> BINARY OLD.payerAccountId
    OR BINARY NEW.approvalRef <> BINARY OLD.approvalRef OR NEW.validFrom <> OLD.validFrom OR NEW.validUntil <> OLD.validUntil THEN
   SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='billing_movement_grant_immutable';
 END IF;
END;
CREATE TRIGGER BillingMovementReadGrant_no_delete BEFORE DELETE ON BillingMovementReadGrant
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='billing_movement_grant_retained';
