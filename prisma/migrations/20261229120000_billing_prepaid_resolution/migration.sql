-- No balance or entitlement is created by the migration. One lock row per risk scope.
CREATE TABLE BillingPrepaidScope (
  scopeKey VARCHAR(191) NOT NULL PRIMARY KEY
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

-- Each row replaces the previous exposure snapshot for this operation. Preserve every observation.
CREATE TABLE BillingPrepaidEvent (
  seq BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspaceId VARCHAR(191) NOT NULL,
  payerAccountId VARCHAR(191) NOT NULL,
  operationRef VARCHAR(191) NOT NULL,
  holdRef VARCHAR(191) NOT NULL,
  actionKey VARCHAR(191) NOT NULL,
  kind ENUM('opened','started','priced','refused','estimate','pending','settled','released') NOT NULL,
  singleton VARCHAR(16) GENERATED ALWAYS AS
    (CASE WHEN kind IN ('settled','released') THEN 'final' WHEN kind IN ('opened','started','priced','refused') THEN kind ELSE NULL END) STORED,
  requestHash CHAR(64) NOT NULL,
  evidenceRef VARCHAR(191) NOT NULL,
  dayKey CHAR(10) NOT NULL,
  grossFen BIGINT NOT NULL,
  personalFen BIGINT NOT NULL,
  companyFen BIGINT NOT NULL,
  unresolvedFen BIGINT NOT NULL,
  releasedFen BIGINT NOT NULL,
  details JSON NOT NULL,
  recordedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY prepaid_action (workspaceId,actionKey),
  UNIQUE KEY prepaid_once (holdRef,singleton),
  KEY prepaid_latest (holdRef,seq),
  KEY prepaid_day (dayKey,payerAccountId),
  CONSTRAINT prepaid_allocation CHECK (
    grossFen BETWEEN 0 AND 9007199254740991 AND personalFen >= 0 AND companyFen >= 0 AND
    unresolvedFen >= 0 AND releasedFen >= 0 AND grossFen = personalFen + companyFen + unresolvedFen AND
    (kind='pending' OR unresolvedFen=0) AND (kind NOT IN ('opened','started','priced','refused','released') OR grossFen=0))
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
CREATE TRIGGER BillingPrepaidEvent_no_update BEFORE UPDATE ON BillingPrepaidEvent
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='prepaid_event_immutable';
CREATE TRIGGER BillingPrepaidEvent_no_delete BEFORE DELETE ON BillingPrepaidEvent
FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='prepaid_event_retained';
