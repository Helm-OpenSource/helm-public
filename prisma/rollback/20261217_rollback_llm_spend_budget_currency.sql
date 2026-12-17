-- Rollback of 20261217120000_llm_spend_budget_currency. Run as the migration identity.
-- Restores the USD-only budget constraints and drops the counter's currency column. Refuses while any workspace
-- declares a CNY budget, any ledger row is denominated in CNY or any monthly counter is in CNY: those rows are spend
-- records, not a cache, and the old schema cannot hold them, so a used CNY budget only fixes forward. Roll the application back first so no new CNY row is admitted while this runs.
-- The final DELETE lets `prisma migrate deploy` re-apply the migration afterwards.
DROP PROCEDURE IF EXISTS `rollback_llm_spend_budget_currency`;

DELIMITER $$

CREATE PROCEDURE `rollback_llm_spend_budget_currency`()
BEGIN
  IF (SELECT COUNT(*) FROM `Workspace` WHERE BINARY `llmBudgetCurrency` = BINARY 'CNY') > 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: a workspace declares a CNY LLM budget';
  END IF;
  IF (SELECT COUNT(*) FROM `LLMSpendLedgerEntry` WHERE BINARY `budgetCurrency` = BINARY 'CNY') > 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: LLM spend ledger holds CNY-budget rows';
  END IF;
  IF (SELECT COUNT(*) FROM `LLMSpendPeriodCounter` WHERE BINARY `budgetCurrency` <> BINARY 'USD') > 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: an LLM spend period counter is not in USD';
  END IF;

  ALTER TABLE `LLMSpendPeriodCounter`
    DROP CHECK `LLMSpendPeriodCounter_budget_currency_check`,
    DROP COLUMN `budgetCurrency`;

  ALTER TABLE `Workspace`
    DROP CHECK `Workspace_llm_budget_currency_check`,
    ADD CONSTRAINT `Workspace_llm_budget_currency_check`
      CHECK (`llmBudgetCurrency` IS NULL OR BINARY `llmBudgetCurrency` = BINARY 'USD');
  ALTER TABLE `LLMSpendLedgerEntry`
    DROP CHECK `LLMSpendLedgerEntry_v2_shape_check`,
    ADD CONSTRAINT `LLMSpendLedgerEntry_v2_shape_check`
      CHECK (`contractVersion` <> 2 OR (
        `operationRef` IS NOT NULL AND
        `maximumChargeMicros` IS NOT NULL AND
        `maximumChargeMicros` = `reservedMicros` AND
        BINARY `state` IN
          (BINARY 'reserved', BINARY 'settled', BINARY 'released', BINARY 'unknown', BINARY 'invariant_breach') AND
        (`usageState` IS NULL OR BINARY `usageState` IN
          (BINARY 'known', BINARY 'unknown', BINARY 'not_consumed')) AND
        `budgetCurrency` IS NOT NULL AND BINARY `budgetCurrency` = BINARY 'USD' AND
        `providerCurrency` IS NOT NULL AND
          BINARY `providerCurrency` IN (BINARY 'USD', BINARY 'CNY') AND
        `budgetConfigVersion` IS NOT NULL AND `budgetConfigVersion` > 0 AND
        `budgetMode` IS NOT NULL AND BINARY `budgetMode` IN (BINARY 'limited', BINARY 'unlimited') AND
        ((BINARY `budgetMode` = BINARY 'limited' AND `budgetLimitMicros` IS NOT NULL AND `budgetLimitMicros` >= 0) OR
         (BINARY `budgetMode` = BINARY 'unlimited' AND `budgetLimitMicros` IS NULL)) AND
        `quoteRef` IS NOT NULL AND `quoteHash` IS NOT NULL AND
        REGEXP_LIKE(`quoteHash`, '^sha256:[0-9a-f]{64}$', 'c') AND
        `priceBookRef` IS NOT NULL AND `priceBookVersion` IS NOT NULL AND
        `priceBookHash` IS NOT NULL AND REGEXP_LIKE(`priceBookHash`, '^sha256:[0-9a-f]{64}$', 'c') AND
        `policyApprovalRef` IS NOT NULL AND
        `provenanceState` IS NOT NULL AND BINARY `provenanceState` = BINARY 'complete' AND
        ((BINARY `providerCurrency` = BINARY 'USD' AND `fxSnapshotRef` IS NULL AND `fxSnapshotHash` IS NULL) OR
         (BINARY `providerCurrency` = BINARY 'CNY' AND `fxSnapshotRef` IS NOT NULL AND
          `fxSnapshotHash` IS NOT NULL AND REGEXP_LIKE(`fxSnapshotHash`, '^sha256:[0-9a-f]{64}$', 'c'))) AND
        ((BINARY `state` = BINARY 'reserved' AND `usageState` IS NULL AND
            `settledMicros` IS NULL AND `observedActualMicros` IS NULL AND `settledAt` IS NULL AND
            `invariantBreachReason` IS NULL) OR
         (BINARY `state` = BINARY 'settled' AND `usageState` IS NOT NULL AND
            BINARY `usageState` = BINARY 'known' AND
            `settledMicros` IS NOT NULL AND `observedActualMicros` IS NOT NULL AND
            `settledMicros` = `observedActualMicros` AND `settledMicros` <= `maximumChargeMicros` AND
            `settledAt` IS NOT NULL AND `invariantBreachReason` IS NULL) OR
         (BINARY `state` = BINARY 'released' AND `usageState` IS NOT NULL AND
            BINARY `usageState` = BINARY 'not_consumed' AND
            `settledMicros` IS NULL AND `observedActualMicros` IS NULL AND `settledAt` IS NULL AND
            `invariantBreachReason` IS NULL) OR
         (BINARY `state` = BINARY 'unknown' AND `usageState` IS NOT NULL AND
            BINARY `usageState` = BINARY 'unknown' AND
            `settledMicros` IS NULL AND `observedActualMicros` IS NULL AND `settledAt` IS NULL AND
            `invariantBreachReason` IS NULL) OR
         (BINARY `state` = BINARY 'invariant_breach' AND `usageState` IS NOT NULL AND
            BINARY `usageState` = BINARY 'known' AND
            `settledMicros` IS NULL AND `observedActualMicros` IS NOT NULL AND
            `observedActualMicros` > `maximumChargeMicros` AND `settledAt` IS NOT NULL AND
            BINARY `invariantBreachReason` = BINARY 'actual_exceeds_maximum'))
      ));
  DELETE FROM `_prisma_migrations` WHERE `migration_name` = '20261217120000_llm_spend_budget_currency';
END$$

DELIMITER ;

CALL `rollback_llm_spend_budget_currency`();
DROP PROCEDURE `rollback_llm_spend_budget_currency`;
