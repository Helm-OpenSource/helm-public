-- Per-currency LLM spend budgets.
--
-- A budget may now be denominated in USD or CNY. Every micro amount on a ledger
-- row stays in that row's `budgetCurrency`. A row whose price currency equals
-- the budget currency carries no FX record. The one cross-currency shape is the
-- existing one, a CNY price in a USD budget with the FX record locked at
-- issuance; a CNY budget is never converted into.
--
-- The monthly counter gains `budgetCurrency`, fixed when the row is created, so
-- a period never adds micro-dollars and micro-yuan together. Existing rows, and
-- rows a writer that predates this column creates, take the default USD: that
-- writer refuses any workspace whose budget is not USD. Application code that
-- admits CNY sets the column when it creates a row, matches on it in its
-- reservation update, and moves micros on settlement only between a ledger row
-- and a counter of the same currency. No trigger is added: creating one would
-- add a privilege precondition to the release on a binlog-enabled server.
--
-- Each CHECK is dropped and re-added in ONE statement, so the table is never
-- without it. Both widen: every row that satisfied the old definitions
-- satisfies the new ones. No existing row is changed. Adding a CHECK makes
-- MySQL 8 validate existing rows with ALGORITHM=COPY, so each of the three
-- tables is copied once and writes to it wait for the copy.
--
-- Rollback: prisma/rollback/20261217_rollback_llm_spend_budget_currency.sql
-- (refuses while any CNY budget, CNY ledger row or CNY counter exists).

ALTER TABLE `Workspace`
  DROP CHECK `Workspace_llm_budget_currency_check`,
  ADD CONSTRAINT `Workspace_llm_budget_currency_check`
    CHECK (`llmBudgetCurrency` IS NULL OR BINARY `llmBudgetCurrency` IN (BINARY 'USD', BINARY 'CNY'));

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
      `budgetCurrency` IS NOT NULL AND BINARY `budgetCurrency` IN (BINARY 'USD', BINARY 'CNY') AND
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
      ((BINARY `providerCurrency` = BINARY `budgetCurrency` AND `fxSnapshotRef` IS NULL AND `fxSnapshotHash` IS NULL) OR
       (BINARY `budgetCurrency` = BINARY 'USD' AND BINARY `providerCurrency` = BINARY 'CNY' AND `fxSnapshotRef` IS NOT NULL AND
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

ALTER TABLE `LLMSpendPeriodCounter`
  ADD COLUMN `budgetCurrency` VARCHAR(3) NOT NULL DEFAULT 'USD' AFTER `contractVersion`,
  ADD CONSTRAINT `LLMSpendPeriodCounter_budget_currency_check`
    CHECK (BINARY `budgetCurrency` IN (BINARY 'USD', BINARY 'CNY'));
