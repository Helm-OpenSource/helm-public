-- Rollback of 20261222090000_model_egress_cost_currency. Run as the migration identity, whole, with a stop-on-error
-- client (`mysql --batch --default-character-set=utf8mb4`, never `--force`).
--
-- Order: first roll back the application that writes CNY receipts, so no new one is written while this runs; then
-- this script. The migration before this one (the spend currency triggers) is independent of it.
--
-- Privileges of the identity running it, on this database: SELECT, DELETE (on _prisma_migrations), ALTER, CREATE
-- ROUTINE and ALTER ROUTINE. It relies on automatic_sp_privileges=1 (the default), which grants the creator EXECUTE
-- on the procedure; otherwise grant EXECUTE explicitly.
--
-- The character set is pinned below: string literals in the re-created CHECK clauses take the connection's
-- character set, and a latin1 client would leave _latin1 literals where the schema before the migration has
-- _utf8mb4 ones.
--
-- Refuses while any receipt records a cost in a currency other than USD: receipts are append-only evidence, not a
-- cache, and the old constraints cannot hold them, so once a CNY receipt exists the only path is forward. A CNY
-- receipt committed after the pre-check is refused by the copy itself (error 3819) and the table keeps the widened
-- constraints. The ALTER is skipped when both constraints are already USD-only, so a rerun does not copy the table
-- again. A failed run leaves the procedure behind: remove it with
--   DROP PROCEDURE IF EXISTS `rollback_model_egress_cost_currency`;
-- (the next run also drops it first). The final DELETE lets `prisma migrate deploy` re-apply the migration.
SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;
DROP PROCEDURE IF EXISTS `rollback_model_egress_cost_currency`;

DELIMITER $$

CREATE PROCEDURE `rollback_model_egress_cost_currency`()
BEGIN
  -- precheck:start
  IF EXISTS (SELECT 1 FROM `ModelEgressReceipt` WHERE `costCurrency` IS NOT NULL AND `costCurrency` <> 'USD') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: model egress receipts record a non-USD cost; fix forward';
  END IF;
  -- precheck:end
  IF EXISTS (SELECT 1 FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND CONSTRAINT_NAME IN ('ModelEgressReceipt_state_chk', 'ModelEgressReceipt_phase_shape_chk')
      AND CHECK_CLAUSE LIKE '%CNY%') THEN
    ALTER TABLE `ModelEgressReceipt`
      DROP CHECK `ModelEgressReceipt_state_chk`,
      ADD CONSTRAINT `ModelEgressReceipt_state_chk`
        CHECK (
          `sequence` IN (1, 2)
          AND `phase` IN ('DISPATCH_STARTED', 'TERMINAL')
          AND `outcome` IN ('UNKNOWN', 'SUCCESS', 'FAILURE', 'PARTIAL')
          AND `resolutionSource` IN ('NONE', 'INVOKE', 'RECONCILE')
          AND `requestDisposition` IN ('NOT_ACCEPTED', 'ACCEPTED', 'UNKNOWN')
          AND `deploymentForm` IN ('LOCAL', 'PRIVATE_DEPLOYMENT', 'DOMESTIC_CLOUD', 'FOREIGN_CLOUD')
          AND `jurisdiction` IN ('CUSTOMER_PREMISES', 'DOMESTIC', 'FOREIGN')
          AND `costBand` IN ('UNKNOWN', 'ZERO', 'LOW', 'MEDIUM', 'HIGH')
          AND (`latencyMs` IS NULL OR `latencyMs` >= 0)
          AND (`promptTokens` IS NULL OR `promptTokens` >= 0)
          AND (`completionTokens` IS NULL OR `completionTokens` >= 0)
          AND (`actualCostUsdMicros` IS NULL OR `actualCostUsdMicros` >= 0)
          AND (`costCurrency` IS NULL OR `costCurrency` = 'USD')
          AND (`finishedAt` IS NULL OR `finishedAt` >= `startedAt`)
          AND `recordedAt` >= `startedAt`
        ),
      DROP CHECK `ModelEgressReceipt_phase_shape_chk`,
      ADD CONSTRAINT `ModelEgressReceipt_phase_shape_chk`
        CHECK (
          (
            `sequence` = 1
            AND `phase` = 'DISPATCH_STARTED'
            AND `outcome` = 'UNKNOWN'
            AND `previousReceiptId` IS NULL
            AND `previousReceiptHash` IS NULL
            AND `dispatchGatewayRef` IS NULL
            AND `dispatchRuntimeHash` IS NULL
            AND `dispatchClaimHash` IS NULL
            AND `resolutionSource` = 'NONE'
            AND `requestDisposition` = 'UNKNOWN'
            AND `providerRequestRefHash` IS NULL
            AND `finishedAt` IS NULL
            AND `latencyMs` IS NULL
            AND `promptTokens` IS NULL
            AND `completionTokens` IS NULL
            AND `actualCostUsdMicros` IS NULL
            AND `costCurrency` IS NULL
            AND `pricingVersion` IS NULL
            AND `costBand` = 'UNKNOWN'
            AND `errorCode` IS NULL
            AND `fallbackTargetRouteRef` IS NULL
            AND `fallbackReason` IS NULL
          )
          OR
          (
            `sequence` = 2
            AND `phase` = 'TERMINAL'
            AND `outcome` IN ('SUCCESS', 'FAILURE', 'PARTIAL')
            AND `previousReceiptId` IS NOT NULL
            AND `previousReceiptHash` IS NOT NULL
            AND `dispatchGatewayRef` IS NOT NULL
            AND `dispatchRuntimeHash` IS NOT NULL
            AND `dispatchClaimHash` IS NOT NULL
            AND `resolutionSource` IN ('INVOKE', 'RECONCILE')
            AND `requestDisposition` IN ('ACCEPTED', 'NOT_ACCEPTED')
            AND `finishedAt` IS NOT NULL
            AND `actualCostUsdMicros` IS NOT NULL
            AND `costCurrency` = 'USD'
            AND `pricingVersion` IS NOT NULL
          )
        );
  END IF;
  DELETE FROM `_prisma_migrations` WHERE `migration_name` = '20261222090000_model_egress_cost_currency';
END$$

DELIMITER ;

CALL `rollback_model_egress_cost_currency`();
DROP PROCEDURE `rollback_model_egress_cost_currency`;
