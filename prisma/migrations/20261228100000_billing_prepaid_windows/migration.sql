-- Immutable attempt journal. References are byte-exact and scoped to a workspace across payer changes.
-- This slice allows one attempt per segment. No retry after a terminal decision.
CREATE TABLE BillingPrepaidWindow (
  workspaceId VARCHAR(191) NOT NULL,
  payerAccountId VARCHAR(191) NOT NULL,
  requestId VARCHAR(191) NOT NULL,
  operationRef VARCHAR(191) NOT NULL,
  streamRef VARCHAR(191) NOT NULL,
  segment INT UNSIGNED NOT NULL,
  requestHash CHAR(64) NOT NULL,
  authorizationHash CHAR(64) NOT NULL,
  grantId VARCHAR(191) NOT NULL,
  grantVersion INT NOT NULL,
  priceVersionId VARCHAR(191) NOT NULL,
  dayKey CHAR(10) NOT NULL,
  reservationId VARCHAR(191) NULL,
  refusalMask TINYINT UNSIGNED NOT NULL,
  createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspaceId, requestId),
  UNIQUE KEY prepaid_operation_segment (workspaceId, operationRef, segment),
  UNIQUE KEY prepaid_stream_segment (workspaceId, streamRef, segment),
  UNIQUE KEY prepaid_reservation (reservationId),
  CONSTRAINT prepaid_window_outcome CHECK (
    (reservationId IS NOT NULL AND refusalMask = 0) OR
    (reservationId IS NULL AND refusalMask BETWEEN 1 AND 7))
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE TRIGGER BillingPrepaidWindow_no_update BEFORE UPDATE ON BillingPrepaidWindow
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='prepaid_window_immutable';
CREATE TRIGGER BillingPrepaidWindow_no_delete BEFORE DELETE ON BillingPrepaidWindow
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='prepaid_window_retained';
