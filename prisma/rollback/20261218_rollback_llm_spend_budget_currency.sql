-- Rollback of 20261218090000_llm_spend_budget_currency. Run as the migration identity, whole, with a stop-on-error
-- client (`mysql --batch --default-character-set=utf8mb4`, never `--force`). Roll the application back first so no
-- new CNY row is admitted meanwhile.
--
-- Privileges of the identity running it, on this database: SELECT, DELETE, ALTER, CREATE ROUTINE and ALTER ROUTINE.
-- It also relies on automatic_sp_privileges=1 (the default), which grants the creator EXECUTE on the procedure;
-- otherwise grant EXECUTE explicitly. Without ALTER ROUTINE the leading DROP PROCEDURE IF EXISTS fails with 1370 on
-- every run, the first run on a database without the procedure included.
--
-- The character set is pinned below: string literals in the re-created CHECK clauses take the connection's
-- character set, and a latin1 client would leave _latin1 literals where the schema before the migration has
-- _utf8mb4 ones.
--
-- Refuses while the currency triggers of 20261218100000_llm_spend_currency_triggers exist: they read the counter
-- column this rollback drops, so roll that migration back first.
--
-- Refuses while any workspace declares a CNY budget, any ledger row is in a CNY budget or any monthly counter is in
-- CNY: those rows are spend records, not a cache, and the old schema cannot hold them, so a used CNY budget only
-- fixes forward, by re-running the migration's two widening statements through
-- `mysql --batch --default-character-set=utf8mb4` (the migration SQL has no SET NAMES).
--
-- Order: narrow first, with each copy validating every row, then drop. Workspace and the ledger go back to USD-only;
-- the counter's CHECK becomes USD-only (its copy refuses a CNY counter written after the checks); only then are the
-- counter CHECK and column dropped, and the migration record is removed last. Each step first reads
-- information_schema and is skipped when already done, and the pre-checks do not read a counter column that is gone,
-- so a run interrupted at any point (a lock wait timeout, a killed session, a CNY row committed after the checks)
-- is rerun as is. A failed run leaves the procedure behind: remove it with
--   DROP PROCEDURE IF EXISTS `rollback_llm_spend_budget_currency`;
-- (the next run also drops it first). The final DELETE lets `prisma migrate deploy` re-apply the migration.
SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;
DROP PROCEDURE IF EXISTS `rollback_llm_spend_budget_currency`;

DELIMITER $$

CREATE PROCEDURE `rollback_llm_spend_budget_currency`()
  SQL SECURITY INVOKER
BEGIN
  DECLARE counter_column INT DEFAULT 0;
  DECLARE counter_check INT DEFAULT 0;
  SELECT COUNT(*) INTO counter_column FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'LLMSpendPeriodCounter' AND COLUMN_NAME = 'budgetCurrency';

  IF EXISTS (SELECT 1 FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN
      ('LLMSpendPeriodCounter_currency_immutable', 'LLMSpendLedgerEntry_currency_matches_counter_insert',
       'LLMSpendLedgerEntry_currency_matches_counter_update')) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: roll back 20261218100000_llm_spend_currency_triggers first';
  END IF;
  IF (SELECT COUNT(*) FROM `Workspace` WHERE BINARY `llmBudgetCurrency` = BINARY 'CNY') > 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: a workspace declares a CNY LLM budget';
  END IF;
  IF (SELECT COUNT(*) FROM `LLMSpendLedgerEntry` WHERE BINARY `budgetCurrency` = BINARY 'CNY') > 0 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: LLM spend ledger holds CNY-budget rows';
  END IF;
  IF counter_column > 0 THEN
    -- Prepared, so no statement naming the column is parsed once the column is gone.
    SET @rollback_llm_budget_non_usd_counters = 0;
    PREPARE counter_probe FROM
      'SELECT COUNT(*) INTO @rollback_llm_budget_non_usd_counters FROM `LLMSpendPeriodCounter` WHERE BINARY `budgetCurrency` <> BINARY ''USD''';
    EXECUTE counter_probe;
    DEALLOCATE PREPARE counter_probe;
    IF @rollback_llm_budget_non_usd_counters > 0 THEN
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'rollback refused: an LLM spend period counter is not in USD';
    END IF;
  END IF;

  -- 1. Workspace back to USD-only, unless its CHECK no longer names CNY.
  IF EXISTS (SELECT 1 FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND CONSTRAINT_NAME = 'Workspace_llm_budget_currency_check' AND CHECK_CLAUSE LIKE '%CNY%') THEN
    ALTER TABLE `Workspace`
      DROP CHECK `Workspace_llm_budget_currency_check`,
      ADD CONSTRAINT `Workspace_llm_budget_currency_check`
        CHECK (`llmBudgetCurrency` IS NULL OR BINARY `llmBudgetCurrency` = BINARY 'USD');
  END IF;

  -- 2. Ledger v2 shape back to a USD budget, unless already done. Only the widened clause compares
  --    providerCurrency with budgetCurrency, so only it names budgetCurrency after providerCurrency.
  IF EXISTS (SELECT 1 FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND CONSTRAINT_NAME = 'LLMSpendLedgerEntry_v2_shape_check'
      AND CHECK_CLAUSE LIKE '%`providerCurrency`%`budgetCurrency`%') THEN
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
  END IF;

  SELECT COUNT(*) INTO counter_check FROM information_schema.CHECK_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() AND CONSTRAINT_NAME = 'LLMSpendPeriodCounter_budget_currency_check';
  -- 3. While the column is there, its CHECK becomes USD-only (added if it is missing, for instance dropped by hand):
  --    the copy refuses any CNY counter before anything is dropped.
  IF counter_column > 0 AND counter_check = 0 THEN
    ALTER TABLE `LLMSpendPeriodCounter`
      ADD CONSTRAINT `LLMSpendPeriodCounter_budget_currency_check`
        CHECK (BINARY `budgetCurrency` = BINARY 'USD');
    SET counter_check = 1;
  ELSEIF counter_column > 0 AND EXISTS (SELECT 1 FROM information_schema.CHECK_CONSTRAINTS
      WHERE CONSTRAINT_SCHEMA = DATABASE() AND CONSTRAINT_NAME = 'LLMSpendPeriodCounter_budget_currency_check'
      AND CHECK_CLAUSE LIKE '%CNY%') THEN
    ALTER TABLE `LLMSpendPeriodCounter`
      DROP CHECK `LLMSpendPeriodCounter_budget_currency_check`,
      ADD CONSTRAINT `LLMSpendPeriodCounter_budget_currency_check`
        CHECK (BINARY `budgetCurrency` = BINARY 'USD');
  END IF;

  -- 4. Drop whichever of the counter CHECK and column is still there (with the column, the CHECK now always is).
  IF counter_column > 0 THEN
    ALTER TABLE `LLMSpendPeriodCounter`
      DROP CHECK `LLMSpendPeriodCounter_budget_currency_check`,
      DROP COLUMN `budgetCurrency`;
  ELSEIF counter_check > 0 THEN
    ALTER TABLE `LLMSpendPeriodCounter` DROP CHECK `LLMSpendPeriodCounter_budget_currency_check`;
  END IF;

  -- 5. Last, the migration record.
  DELETE FROM `_prisma_migrations` WHERE `migration_name` = '20261218090000_llm_spend_budget_currency';
END$$

DELIMITER ;

CALL `rollback_llm_spend_budget_currency`();
DROP PROCEDURE `rollback_llm_spend_budget_currency`;
