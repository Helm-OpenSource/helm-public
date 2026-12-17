-- Rollback of 20261218100000_llm_spend_currency_triggers. Roll the application back to a runtime that admits USD
-- budgets only first: these triggers are the database backstop for a runtime that admits CNY.
-- Every statement can be rerun; the final DELETE lets `prisma migrate deploy` re-apply the migration.
DROP TRIGGER IF EXISTS `LLMSpendPeriodCounter_currency_immutable`;
DROP TRIGGER IF EXISTS `LLMSpendPeriodCounter_currency_matches_ledger`;
DROP TRIGGER IF EXISTS `LLMSpendLedgerEntry_currency_matches_counter_insert`;
DROP TRIGGER IF EXISTS `LLMSpendLedgerEntry_currency_matches_counter_update`;
DELETE FROM `_prisma_migrations` WHERE `migration_name` = '20261218100000_llm_spend_currency_triggers';
