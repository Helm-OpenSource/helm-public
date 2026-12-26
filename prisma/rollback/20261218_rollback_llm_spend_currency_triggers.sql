-- Rollback of 20261218100000_llm_spend_currency_triggers. Run it before rolling the application back: the previous
-- store's lock order deadlocks against these triggers (see the migration).
-- Every statement can be rerun; the final DELETE lets `prisma migrate deploy` re-apply the migration.
DROP TRIGGER IF EXISTS `LLMSpendPeriodCounter_currency_immutable`;
DROP TRIGGER IF EXISTS `LLMSpendLedgerEntry_currency_matches_counter_insert`;
DROP TRIGGER IF EXISTS `LLMSpendLedgerEntry_currency_matches_counter_update`;
DELETE FROM `_prisma_migrations` WHERE `migration_name` = '20261218100000_llm_spend_currency_triggers';
