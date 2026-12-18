-- Database backstop for per-currency LLM spend budgets.
--
-- The runtime keeps a month in one currency: it creates the monthly counter in
-- the reservation's budget currency, matches on it in every counter update and
-- refuses a reservation whose currency differs from the month's counter. These
-- triggers refuse the same mixtures from any other writer, including an
-- identity with table-level write only:
--   * a counter's budgetCurrency never changes once the row exists;
--   * a v2 ledger row is written only in the currency of its month's counter,
--     when that counter exists;
--   * a v2 ledger row stays v2: turned into a v1 row it would escape both the
--     check above and the v2 shape CHECK.
-- A v1 ledger row has no budget currency and is not checked.
--
-- Known limit: a v2 ledger row written in a month that has no counter yet is
-- not checked, so an identity that can write both tables directly could write
-- a CNY ledger row and then a USD counter for that month. The store never
-- writes in that order (it creates and locks the counter before any ledger
-- row), and the runtime ACL grants no DELETE. A trigger on counter insert that
-- read the ledger would close it, but a read in a trigger is a locking read:
-- it takes shared gap locks on the ledger index and deadlocks concurrent
-- reservations of neighbouring months.
--
-- Release order: application code first, then this migration, in a later
-- window. The previous store writes the ledger row before it locks the
-- counter; with these triggers its concurrent reservations of one month
-- deadlock (each holds a shared lock on the counter from the ledger trigger
-- and waits for the other's).
--
-- Creating a trigger needs the TRIGGER privilege, and on a server with binary
-- logging either SUPER or log_bin_trust_function_creators: the same
-- precondition earlier spend migrations already carry. No table is rebuilt and
-- no row is changed.
--
-- Rollback: prisma/rollback/20261218_rollback_llm_spend_currency_triggers.sql
CREATE TRIGGER `LLMSpendPeriodCounter_currency_immutable` BEFORE UPDATE ON `LLMSpendPeriodCounter`
FOR EACH ROW BEGIN
 IF NOT (BINARY NEW.`budgetCurrency` <=> BINARY OLD.`budgetCurrency`) THEN
 SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='llm_spend_counter_currency_immutable'; END IF;
END;
CREATE TRIGGER `LLMSpendLedgerEntry_currency_matches_counter_insert` BEFORE INSERT ON `LLMSpendLedgerEntry`
FOR EACH ROW BEGIN
 IF NEW.`contractVersion` = 2 AND EXISTS (SELECT 1 FROM `LLMSpendPeriodCounter` AS c
   WHERE c.`workspaceId` = NEW.`workspaceId` AND c.`periodKey` = NEW.`periodKey`
     AND NOT (BINARY c.`budgetCurrency` <=> BINARY NEW.`budgetCurrency`)) THEN
 SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='llm_spend_ledger_currency_mismatch'; END IF;
END;
CREATE TRIGGER `LLMSpendLedgerEntry_currency_matches_counter_update` BEFORE UPDATE ON `LLMSpendLedgerEntry`
FOR EACH ROW BEGIN
 IF OLD.`contractVersion` = 2 AND NOT (NEW.`contractVersion` <=> 2) THEN
 SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='llm_spend_ledger_contract_version_immutable'; END IF;
 IF NEW.`contractVersion` = 2 AND (NOT (BINARY NEW.`budgetCurrency` <=> BINARY OLD.`budgetCurrency`)
     OR NOT (BINARY NEW.`workspaceId` <=> BINARY OLD.`workspaceId`) OR NOT (BINARY NEW.`periodKey` <=> BINARY OLD.`periodKey`)
     OR NOT (NEW.`contractVersion` <=> OLD.`contractVersion`))
   AND EXISTS (SELECT 1 FROM `LLMSpendPeriodCounter` AS c
     WHERE c.`workspaceId` = NEW.`workspaceId` AND c.`periodKey` = NEW.`periodKey`
       AND NOT (BINARY c.`budgetCurrency` <=> BINARY NEW.`budgetCurrency`)) THEN
 SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='llm_spend_ledger_currency_mismatch'; END IF;
END;
