#!/usr/bin/env bash
# Verifies prisma/rollback/20261218_rollback_llm_spend_budget_currency.sql against a real MySQL server.
#
# Every case migrates its own empty database with `prisma migrate deploy` (no rows from other suites), seeds its own
# rows, runs the rollback whole through a stop-on-error client and checks what it leaves. A completed rollback must
# match, column for column, constraint for constraint, a baseline database migrated without this migration.
# The currency triggers of the next migration read the counter column, so every case first runs their rollback
# (twice: it must be rerunnable) and the baseline leaves out both migrations.
#   triggers_first  with the triggers still there, the rollback refuses and nothing changes.
#   ok            USD rows only, run through a latin1 client: the rollback completes and matches the baseline;
#                 `prisma migrate deploy` then re-applies both migrations and the schema matches the fully
#                 migrated one.
#   cut_ledger    interrupted by a lock wait timeout after its first ALTER: the migration record is still there, so
#                 `prisma migrate deploy` re-applies nothing of it (only the rolled-back trigger migration, which makes
#                 the rollback refuse until the triggers are rolled back again); a rerun completes.
#   cut_record    interrupted after every ALTER, before the migration record is removed: deploy fails on the
#                 trigger migration (no counter column, 1054) and re-applies nothing else; after the trigger rollback a
#                 rerun, which finds no counter column, completes.
#   race_ledger   a CNY ledger row committed after the pre-checks: the ledger copy refuses it (3819); a rerun
#                 refuses on the row and changes nothing; re-running the migration's two widening statements restores
#                 the migrated schema; without the row a rerun completes.
#   race_counter  the same with a CNY counter: the counter's USD-only copy refuses it (3819), so the column and its
#                 amounts survive.
#   nocheck_counter  the counter CHECK dropped by hand: a CNY counter is refused by the pre-check; one committed after
#                 the pre-checks is refused by the USD-only CHECK the rollback adds before dropping the column (3819);
#                 without it a rerun completes.
#   ref_workspace, ref_ledger, ref_counter
#                 only a CNY workspace, only a CNY ledger row or only a CNY counter: refused with its own message
#                 and nothing changes (after removing the procedure a failed run leaves behind, as documented).
#
# Environment:
#   CCY_DB_PREFIX     prefix of the case databases; the user must be allowed to create and drop <prefix><case> for
#                     every case above and <prefix>baseline
#   CCY_USER          MySQL user; MYSQL_PWD must be exported by the caller when the user has a password
#   CCY_DATABASE_URL  a Prisma URL of any database on the server, with or without a query string, e.g.
#                     mysql://user:pass@127.0.0.1:3306/app?charset=utf8mb4; each case uses it with its own database name
#   CCY_CONTAINER     run the mysql client inside this container (CI), or
#   CCY_SOCKET        run the mysql client on PATH over this local socket
#
# `--self-test` checks only how case URLs are built from CCY_DATABASE_URL, with no database. Every run checks it first.
set -uo pipefail

# db_url <base URL> <database>: the base URL with its database replaced, its query string (if any) kept. The query is
# split off first, so a '/' inside it (a socket path) is not taken for the database separator; with no query there is
# nothing to append.
db_url() {
  local base="${1%%\?*}" query=""
  [[ "$1" == *\?* ]] && query="?${1#*\?}"
  printf '%s/%s%s' "${base%/*}" "$2" "${query}"
}
# expect_url <base URL> <URL expected for the database helm_ccy_x>
expect_url() {
  local got
  got="$(db_url "$1" helm_ccy_x)"
  [[ "${got}" == "$2" ]] || { echo "FAIL url: $1 -> ${got}, want $2" >&2; exit 1; }
}
url_self_test() {
  expect_url 'mysql://user:pass@127.0.0.1:3306/app?charset=utf8mb4' 'mysql://user:pass@127.0.0.1:3306/helm_ccy_x?charset=utf8mb4'
  expect_url 'mysql://user:pass@127.0.0.1:3306/app' 'mysql://user:pass@127.0.0.1:3306/helm_ccy_x'
  expect_url 'mysql://user:pass@localhost/app?socket=/tmp/a/m.sock&connect_timeout=5' \
    'mysql://user:pass@localhost/helm_ccy_x?socket=/tmp/a/m.sock&connect_timeout=5'
  expect_url 'mysql://user:pass@localhost/app?' 'mysql://user:pass@localhost/helm_ccy_x?'
}
url_self_test
if [[ "${1:-}" == --self-test ]]; then echo "url self-test passed"; exit 0; fi

MIGRATION=20261218090000_llm_spend_budget_currency
ROLLBACK=prisma/rollback/20261218_rollback_llm_spend_budget_currency.sql
TRIGGERS_MIGRATION=20261218100000_llm_spend_currency_triggers
TRIGGERS_ROLLBACK=prisma/rollback/20261218_rollback_llm_spend_currency_triggers.sql
: "${CCY_DB_PREFIX:?}" "${CCY_USER:?}" "${CCY_DATABASE_URL:?}"
[[ -f "${ROLLBACK}" ]] && [[ -d "prisma/migrations/${MIGRATION}" ]] || { echo "run from the repository root" >&2; exit 2; }

# The client character set is pinned: string literals in DDL sent through it take the connection character set, and
# a client defaulting to latin1 (as the mysql client in the CI container does) would write _latin1 literals. The ok
# case still runs the rollback once through a latin1 client, to prove the file pins its own character set.
if [[ -n "${CCY_CONTAINER:-}" ]]; then
  my() { docker exec -e MYSQL_PWD -i "${CCY_CONTAINER}" mysql --host=127.0.0.1 --protocol=tcp --user="${CCY_USER}" --batch \
    --default-character-set=utf8mb4 "$@"; }
else
  : "${CCY_SOCKET:?}"
  my() { mysql --no-defaults --protocol=SOCKET --socket="${CCY_SOCKET}" --user="${CCY_USER}" --batch \
    --default-character-set=utf8mb4 "$@"; }
fi

WORK="$(mktemp -d)"
LOCKER=""
cleanup() { [[ -n "${LOCKER}" ]] && kill "${LOCKER}" 2>/dev/null; rm -rf "${WORK}"; }
trap cleanup EXIT
fail() { echo "FAIL ${CASE:-setup}: $*" >&2; exit 1; }
HASH="sha256:$(printf 'a%.0s' {1..64})"
LEDGER_FORWARD="%\`providerCurrency\`%\`budgetCurrency\`%"

# migrate <database> [schema]: prisma migrate deploy; prints its output
migrate() {
  DATABASE_URL="$(db_url "${CCY_DATABASE_URL}" "$1")" npx prisma migrate deploy --schema "${2:-prisma/schema.prisma}" 2>&1
}
# fresh <case> [keep-triggers]: an empty database migrated to the current schema; FULL holds its schema. Unless
# asked to keep them, the currency triggers are then rolled back, twice.
fresh() {
  CASE=$1; DB="${CCY_DB_PREFIX}$1"
  my -e "DROP DATABASE IF EXISTS \`${DB}\`; CREATE DATABASE \`${DB}\`" || fail "create ${DB}"
  local log; log="$(migrate "${DB}")" || { echo "${log}" | tail -20 >&2; fail "migrate ${DB}"; }
  snap FULL "${DB}"
  [[ "${2:-}" == keep-triggers ]] && return 0
  q <"${TRIGGERS_ROLLBACK}" || fail "roll back the currency triggers"
  q <"${TRIGGERS_ROLLBACK}" || fail "rerun the currency trigger rollback"
  [[ "$(one "SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME LIKE '%currency%'")" == 0 ]] \
    || fail "currency triggers left after their rollback"
  [[ "$(one "SELECT COUNT(*) FROM _prisma_migrations WHERE migration_name = '${TRIGGERS_MIGRATION}'")" == 0 ]] \
    || fail "the currency trigger migration record is still there"
}
q() { my "${DB}" "$@"; }
one() { q -N -e "$1"; }
# The schema in one comparable text: columns, CHECK constraints, indexes, triggers and routines of every table, and
# the full definition of the three tables this migration changes. Rows (and AUTO_INCREMENT) are left out.
fingerprint() {
  my "$1" -N -e "SELECT TABLE_NAME, COLUMN_NAME, ORDINAL_POSITION, COLUMN_TYPE, IS_NULLABLE, COALESCE(COLUMN_DEFAULT, 'none'),
      EXTRA, COALESCE(COLLATION_NAME, '') FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
      ORDER BY TABLE_NAME, ORDINAL_POSITION;
    SELECT CONSTRAINT_NAME, CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()
      ORDER BY CONSTRAINT_NAME;
    SELECT TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX, COLUMN_NAME, NON_UNIQUE FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX;
    SELECT TRIGGER_NAME, EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_STATEMENT
      FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() ORDER BY TRIGGER_NAME;
    SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE() ORDER BY ROUTINE_NAME;" \
    || fail "fingerprint $1"
  local t
  for t in Workspace LLMSpendLedgerEntry LLMSpendPeriodCounter; do
    my "$1" -N -e "SHOW CREATE TABLE \`${t}\`" | sed -E 's/ AUTO_INCREMENT=[0-9]+//' || fail "show create ${t} in $1"
  done
}
# snap <variable> <database>: the fingerprint of <database>, into <variable>. Called in the main shell, never inside
# $(...) or <(...): there fail would leave only the subshell, and an empty fingerprint would compare equal to another.
snap() {
  local out
  out="$(fingerprint "$2")" || fail "fingerprint $2"
  [[ -n "${out}" ]] || fail "empty fingerprint of $2"
  printf -v "$1" '%s' "${out}"
}
counter_column() { one "SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'LLMSpendPeriodCounter' AND COLUMN_NAME = 'budgetCurrency'"; }
# check_like <constraint> <pattern>: 1 when the constraint clause matches
check_like() {
  one "SELECT COUNT(*) FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()
    AND CONSTRAINT_NAME = '$1' AND CHECK_CLAUSE LIKE '$2'"
}
record() { one "SELECT COUNT(*) FROM _prisma_migrations WHERE migration_name = '${MIGRATION}'"; }
routines() { one "SELECT GROUP_CONCAT(ROUTINE_NAME) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE()"; }
drop_procedure() { q -e "DROP PROCEDURE IF EXISTS \`rollback_llm_spend_budget_currency\`" || fail "drop procedure"; }
# rollback [lock_wait_timeout]: the whole file through one stop-on-error session
rollback() {
  { [[ -n "${1:-}" ]] && echo "SET SESSION lock_wait_timeout = $1;"; cat "${ROLLBACK}"; } | q 2>&1
}

# wait_for <description> <SQL returning a count>: poll until it is positive, at most 60 seconds
wait_for() {
  local i
  for i in $(seq 1 120); do [[ "$(one "$2")" -gt 0 ]] && return 0; sleep 0.5; done
  fail "timed out waiting for $1"
}
# hold <LOCK TABLES clause>: a background session keeps the lock until release()
hold() {
  q -e "LOCK TABLES $1; DO SLEEP(600.125)" >/dev/null 2>&1 & LOCKER=$!
  wait_for "the lock on $1" "SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE DB = DATABASE()
    AND INFO LIKE 'DO SLEEP(600.125)%' AND STATE = 'User sleep'"
}
release() {
  local id; id="$(one "SELECT ID FROM information_schema.PROCESSLIST WHERE DB = DATABASE()
    AND INFO LIKE 'DO SLEEP(600.125)%'")"
  [[ -n "${id}" ]] || fail "no locker session to release"
  q -e "KILL ${id}" || fail "kill the locker session"
  wait "${LOCKER}" 2>/dev/null; LOCKER=""
}
wait_for_blocked_rollback() {
  wait_for "the rollback to wait on a metadata lock" "SELECT COUNT(*) FROM information_schema.PROCESSLIST
    WHERE DB = DATABASE() AND STATE = 'Waiting for table metadata lock'"
}

# workspace <id> <currency>
workspace() {
  q -e "INSERT INTO Workspace (id,name,slug,updatedAt,llmBudgetCurrency) VALUES ('$1','synthetic','$1',NOW(3),'$2')"
}
# ledger <id> <workspace> <budget currency> <provider currency>: one reserved v2 row, no FX record
ledger() {
  q -e "INSERT INTO LLMSpendLedgerEntry (id,workspaceId,periodKey,periodPolicyVersion,attemptRef,contractVersion,operationRef,
      state,reservedMicros,maximumChargeMicros,budgetCurrency,providerCurrency,budgetConfigVersion,budgetMode,budgetLimitMicros,
      quoteRef,quoteHash,priceBookRef,priceBookVersion,priceBookHash,policyApprovalRef,provenanceState,provider,model,expiresAt,updatedAt)
    VALUES ('$1','$2','2027-01','v1','a-$1',2,'op','reserved',100,100,'$3','$4',1,'limited',1000,'q','${HASH}','p','v','${HASH}',
      'ap','complete','synthetic','synthetic',NOW(3),NOW(3))"
}
# cny_counter <id>: a CNY counter holding 300 reserved micros, in its own month
cny_counter() {
  q -e "INSERT INTO LLMSpendPeriodCounter (id,workspaceId,periodKey,periodPolicyVersion,contractVersion,budgetCurrency,
      reservedMicros,budgetConfigVersion,budgetMode,policyApprovalRef,admissionState,updatedAt)
    VALUES ('$1','w-usd','2027-02','v1',2,'CNY',300,1,'unlimited','ap','open',NOW(3))"
}
seed_usd() {
  workspace w-usd USD || fail "seed USD workspace"
  # A writer that does not know the column: the row must read back USD.
  q -e "INSERT INTO LLMSpendPeriodCounter (id,workspaceId,periodKey,periodPolicyVersion,contractVersion,budgetConfigVersion,
      budgetMode,policyApprovalRef,admissionState,updatedAt) VALUES ('c-usd','w-usd','2027-01','v1',2,1,'unlimited','ap','open',NOW(3))" \
    || fail "seed a counter without budgetCurrency"
  [[ "$(one "SELECT budgetCurrency FROM LLMSpendPeriodCounter WHERE id = 'c-usd'")" == USD ]] \
    || fail "a counter written without budgetCurrency does not read back USD"
  ledger l-usd w-usd USD USD || fail "seed USD ledger row"
}
# the schema the migration leaves, before any rollback
expect_forward() {
  [[ "$(one "SELECT CONCAT(COLUMN_DEFAULT, '|', IS_NULLABLE, '|', COLUMN_TYPE) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'LLMSpendPeriodCounter' AND COLUMN_NAME = 'budgetCurrency'")" == "USD|NO|varchar(3)" ]] \
    || fail "the counter column is not VARCHAR(3) NOT NULL DEFAULT 'USD'"
  [[ "$(check_like Workspace_llm_budget_currency_check '%CNY%')" == 1 ]] || fail "Workspace CHECK does not admit CNY"
  [[ "$(check_like LLMSpendLedgerEntry_v2_shape_check "${LEDGER_FORWARD}")" == 1 ]] || fail "ledger CHECK is not the widened one"
  [[ "$(check_like LLMSpendPeriodCounter_budget_currency_check '%CNY%')" == 1 ]] || fail "counter CHECK does not admit CNY"
  [[ "$(record)" == 1 ]] || fail "migration record missing"
}
# a completed rollback: identical to the baseline, and the old constraints are enforced
expect_baseline() {
  [[ "$(record)" == 0 ]] || fail "migration record still present"
  left="$(routines)" || fail "read the routines"
  [[ "${left}" == NULL ]] || [[ -z "${left}" ]] || fail "routine left behind: ${left}"
  # The skip predicates of the rollback must not match the narrowed clauses, or a rerun would copy the tables again.
  [[ "$(check_like Workspace_llm_budget_currency_check '%CNY%')" == 0 ]] || fail "Workspace skip predicate matches the narrowed CHECK"
  [[ "$(check_like LLMSpendLedgerEntry_v2_shape_check "${LEDGER_FORWARD}")" == 0 ]] || fail "ledger skip predicate matches the narrowed CHECK"
  local base now; snap base "${CCY_DB_PREFIX}baseline"; snap now "${DB}"
  diff <(printf '%s\n' "${base}") <(printf '%s\n' "${now}") >"${WORK}/diff" \
    || { cat "${WORK}/diff" >&2; fail "the rolled-back schema differs from the baseline"; }
  workspace w-cny-after CNY 2>/dev/null && fail "Workspace accepts CNY after the rollback"
  ledger l-cny-after w-usd CNY CNY 2>/dev/null && fail "the ledger accepts a CNY budget after the rollback"
  ledger l-usd-after w-usd USD USD || fail "the ledger refuses a USD row after the rollback"
}
# expect_refused <message> <output>: refused, procedure left behind, nothing else changed
expect_refused() {
  grep -q "$1" <<<"$2" || fail "expected refusal '$1', got: $2"
  [[ "$(routines)" == rollback_llm_spend_budget_currency ]] || fail "the failed run did not leave the procedure as documented"
  drop_procedure
  local now; snap now "${DB}"
  [[ "${now}" == "${BEFORE}" ]] || fail "the refused rollback changed the schema"
}
# the documented path after a late CNY row: re-run the two widening statements of the migration
fix_forward() {
  sed '/^--/d' "prisma/migrations/${MIGRATION}/migration.sql" | awk 'BEGIN { RS = ";" } NR <= 2 { print $0 ";" }' | q \
    || fail "re-run the widening statements"
  local now; snap now "${DB}"
  [[ "${now}" == "${FORWARD}" ]] || fail "fixing forward did not restore the migrated schema"
}
# the migration record survives an interrupted run: deploy reports nothing and changes nothing
# expect_nothing_pending <column|no-column>: deploy after an interruption re-applies nothing of this migration; only
# the trigger migration, rolled back first, is pending. While the counter column is there deploy re-creates the
# triggers and the rollback refuses until they are rolled back again; once the column is gone deploy fails on the
# trigger migration (1054) and records it as failed. Either way the trigger rollback (whose DELETE also removes a
# failed record) brings back the interrupted schema.
expect_nothing_pending() {
  local before after log out; snap before "${DB}"
  if [[ "$1" == column ]]; then
    log="$(migrate "${DB}")" || { echo "${log}" >&2; fail "migrate deploy after the interruption"; }
    grep -q "${TRIGGERS_MIGRATION}" <<<"${log}" || { echo "${log}" >&2; fail "deploy did not re-apply the trigger migration"; }
    snap BEFORE "${DB}"
    if out="$(rollback)"; then fail "the rollback ran over the re-applied triggers"; fi
    expect_refused 'rollback refused: roll back 20261218100000_llm_spend_currency_triggers first' "${out}"
  else
    if log="$(migrate "${DB}")"; then echo "${log}" >&2; fail "deploy applied the trigger migration without the counter column"; fi
    grep -q "Migration name: ${TRIGGERS_MIGRATION}" <<<"${log}" && grep -q "Database error code: 1054" <<<"${log}" \
      || { echo "${log}" >&2; fail "deploy failed for another reason"; }
  fi
  grep -q "${MIGRATION}" <<<"${log}" && { echo "${log}" >&2; fail "deploy re-applied the interrupted migration"; }
  q <"${TRIGGERS_ROLLBACK}" || fail "roll back the re-applied triggers"
  [[ "$(one "SELECT COUNT(*) FROM _prisma_migrations WHERE migration_name = '${TRIGGERS_MIGRATION}'")" == 0 ]] \
    || fail "the trigger migration record survived its rollback"
  snap after "${DB}"
  [[ "${after}" == "${before}" ]] || fail "deploy and the trigger rollback changed the interrupted schema"
}

# Baseline: the migrations without this one and the trigger migration after it.
CASE=baseline; mkdir -p "${WORK}/prisma/migrations"
cp prisma/schema.prisma "${WORK}/prisma/schema.prisma" || fail "copy schema"
for m in prisma/migrations/*; do
  name="${m##*/}"
  [[ "${name}" == "${MIGRATION}" ]] && continue
  [[ "${name}" == "${TRIGGERS_MIGRATION}" ]] && continue
  cp -R "${m}" "${WORK}/prisma/migrations/" || fail "copy ${name}"
done
DB="${CCY_DB_PREFIX}baseline"
my -e "DROP DATABASE IF EXISTS \`${DB}\`; CREATE DATABASE \`${DB}\`" || fail "create ${DB}"
log="$(migrate "${DB}" "${WORK}/prisma/schema.prisma")" || { echo "${log}" | tail -20 >&2; fail "migrate the baseline"; }
[[ "$(record)" == 0 ]] && [[ "$(counter_column)" == 0 ]] || fail "the baseline holds the migration"
echo "baseline: migrated without ${MIGRATION}"

# triggers_first
fresh triggers_first keep-triggers; seed_usd
snap BEFORE "${DB}"
if out="$(rollback)"; then fail "the rollback completed although the currency triggers exist"; fi
expect_refused 'rollback refused: roll back 20261218100000_llm_spend_currency_triggers first' "${out}"
echo "triggers_first: refused while the currency triggers exist, nothing changed"

# ok
fresh ok; seed_usd; expect_forward
snap FORWARD "${DB}"; MIGRATED="${FULL}"
out="$(q --default-character-set=latin1 <"${ROLLBACK}" 2>&1)" || fail "rollback through a latin1 client failed: ${out}"
expect_baseline
log="$(migrate "${DB}")" || { echo "${log}" >&2; fail "re-apply the migrations"; }
grep -q "${MIGRATION}" <<<"${log}" || { echo "${log}" >&2; fail "deploy did not re-apply the migration"; }
grep -q "${TRIGGERS_MIGRATION}" <<<"${log}" || { echo "${log}" >&2; fail "deploy did not re-apply the trigger migration"; }
snap REAPPLIED "${DB}"
[[ "${REAPPLIED}" == "${MIGRATED}" ]] || fail "the re-applied schema differs from the first application"
echo "ok: completed through a latin1 client, matches the baseline; migrate deploy re-applied both migrations"

# cut_ledger: another session holds the ledger, so the ledger ALTER times out after the Workspace ALTER.
fresh cut_ledger; seed_usd
hold "LLMSpendLedgerEntry READ"
if out="$(rollback 2)"; then fail "the rollback completed although the ledger was held"; fi
release
grep -q "ERROR 1205" <<<"${out}" || fail "expected a lock wait timeout, got: ${out}"
[[ "$(check_like Workspace_llm_budget_currency_check '%CNY%')" == 0 ]] || fail "Workspace was not narrowed before the interruption"
[[ "$(check_like LLMSpendLedgerEntry_v2_shape_check "${LEDGER_FORWARD}")" == 1 ]] || fail "the ledger changed"
[[ "$(check_like LLMSpendPeriodCounter_budget_currency_check '%CNY%')" == 1 ]] && [[ "$(counter_column)" == 1 ]] || fail "the counter changed"
[[ "$(record)" == 1 ]] || fail "the migration record was removed"
drop_procedure; expect_nothing_pending column
out="$(rollback)" || fail "the rerun failed: ${out}"
expect_baseline
echo "cut_ledger: 1205 after the Workspace ALTER; deploy re-applied only the trigger migration and the rollback refused; after the trigger rollback the rerun completed, matches the baseline"

# cut_record: every ALTER runs, then removing the migration record times out.
fresh cut_record; seed_usd
hold "_prisma_migrations WRITE"
if out="$(rollback 2)"; then fail "the rollback completed although the migration record was held"; fi
release
grep -q "ERROR 1205" <<<"${out}" || fail "expected a lock wait timeout, got: ${out}"
[[ "$(counter_column)" == 0 ]] || fail "the counter column survived the interrupted run"
[[ "$(record)" == 1 ]] || fail "the migration record was removed before the interruption"
drop_procedure; expect_nothing_pending no-column
out="$(rollback)" || fail "the rerun without the counter column failed: ${out}"
expect_baseline
echo "cut_record: 1205 after every ALTER; deploy failed on the trigger migration (1054) and re-applied nothing; after the trigger rollback the rerun without the column completed, matches the baseline"

# race_ledger: the pre-checks pass, then a CNY ledger row commits before the ledger is narrowed.
fresh race_ledger; seed_usd
hold "Workspace READ"
rollback 120 >"${WORK}/race.out" & runner=$!
wait_for_blocked_rollback
ledger l-cny-late w-usd CNY CNY || fail "insert the late CNY ledger row"
release
if wait "${runner}"; then fail "the rollback completed over a CNY ledger row"; fi
out="$(cat "${WORK}/race.out")"
grep -q "ERROR 3819" <<<"${out}" || fail "expected the ledger copy to refuse the row, got: ${out}"
[[ "$(check_like Workspace_llm_budget_currency_check '%CNY%')" == 0 ]] || fail "Workspace was not narrowed before the ledger"
[[ "$(check_like LLMSpendLedgerEntry_v2_shape_check "${LEDGER_FORWARD}")" == 1 ]] || fail "the ledger was narrowed over a CNY row"
[[ "$(counter_column)" == 1 ]] && [[ "$(record)" == 1 ]] || fail "the counter or the record changed although the ledger failed"
drop_procedure; snap BEFORE "${DB}"
if out="$(rollback)"; then fail "the rerun completed over a CNY ledger row"; fi
expect_refused 'rollback refused: LLM spend ledger holds CNY-budget rows' "${out}"
fix_forward
q -e "DELETE FROM LLMSpendLedgerEntry WHERE id = 'l-cny-late'" || fail "remove the synthetic CNY ledger row"
out="$(rollback)" || fail "the rerun without the CNY row failed: ${out}"
expect_baseline
echo "race_ledger: the ledger copy refused the late CNY row (3819); rerun refused, changed nothing; fixing forward restored the migrated schema; without the row it completed"

# race_counter: the pre-checks pass, then a CNY counter commits before the counter is narrowed.
fresh race_counter; seed_usd
hold "LLMSpendLedgerEntry READ"
rollback 120 >"${WORK}/race.out" & runner=$!
wait_for_blocked_rollback
cny_counter c-cny-late || fail "insert the late CNY counter"
release
if wait "${runner}"; then fail "the rollback completed over a CNY counter"; fi
out="$(cat "${WORK}/race.out")"
grep -q "ERROR 3819" <<<"${out}" || fail "expected the counter copy to refuse the row, got: ${out}"
[[ "$(check_like LLMSpendLedgerEntry_v2_shape_check "${LEDGER_FORWARD}")" == 0 ]] || fail "the ledger was not narrowed before the counter"
[[ "$(check_like LLMSpendPeriodCounter_budget_currency_check '%CNY%')" == 1 ]] || fail "the counter CHECK changed over a CNY row"
[[ "$(one "SELECT CONCAT(budgetCurrency, '/', reservedMicros) FROM LLMSpendPeriodCounter WHERE id = 'c-cny-late'")" == CNY/300 ]] \
  || fail "the CNY counter lost its currency or amount"
[[ "$(record)" == 1 ]] || fail "the migration record was removed"
drop_procedure; snap BEFORE "${DB}"
if out="$(rollback)"; then fail "the rerun completed over a CNY counter"; fi
expect_refused 'rollback refused: an LLM spend period counter is not in USD' "${out}"
fix_forward
q -e "DELETE FROM LLMSpendPeriodCounter WHERE id = 'c-cny-late'" || fail "remove the synthetic CNY counter"
out="$(rollback)" || fail "the rerun without the CNY counter failed: ${out}"
expect_baseline
echo "race_counter: the counter copy refused the late CNY counter (3819), column and amount kept; rerun refused, changed nothing; fixing forward restored the migrated schema; without the row it completed"

# nocheck_counter: the counter CHECK was dropped by hand, the column is still there.
fresh nocheck_counter; seed_usd
q -e "ALTER TABLE LLMSpendPeriodCounter DROP CHECK LLMSpendPeriodCounter_budget_currency_check" || fail "drop the counter CHECK"
cny_counter c-cny-nocheck || fail "insert a CNY counter without the CHECK"
drop_procedure; snap BEFORE "${DB}"
if out="$(rollback)"; then fail "the rollback completed over a CNY counter without the CHECK"; fi
expect_refused 'rollback refused: an LLM spend period counter is not in USD' "${out}"
q -e "DELETE FROM LLMSpendPeriodCounter WHERE id = 'c-cny-nocheck'" || fail "remove the synthetic CNY counter"
hold "LLMSpendLedgerEntry READ"
rollback 120 >"${WORK}/race.out" & runner=$!
wait_for_blocked_rollback
cny_counter c-cny-nocheck-late || fail "insert the late CNY counter"
release
if wait "${runner}"; then fail "the rollback dropped the column over a late CNY counter without the CHECK"; fi
out="$(cat "${WORK}/race.out")"
grep -q "ERROR 3819" <<<"${out}" || fail "expected the added USD-only CHECK to refuse the row, got: ${out}"
[[ "$(counter_column)" == 1 ]] || fail "the counter column was dropped over a CNY counter"
[[ "$(one "SELECT CONCAT(budgetCurrency, '/', reservedMicros) FROM LLMSpendPeriodCounter WHERE id = 'c-cny-nocheck-late'")" == CNY/300 ]] \
  || fail "the CNY counter lost its currency or amount"
[[ "$(record)" == 1 ]] || fail "the migration record was removed"
q -e "DELETE FROM LLMSpendPeriodCounter WHERE id = 'c-cny-nocheck-late'" || fail "remove the late CNY counter"
drop_procedure
out="$(rollback)" || fail "the rerun without the CNY counter failed: ${out}"
expect_baseline
echo "nocheck_counter: without the counter CHECK a CNY counter is refused up front, a late one by the USD-only CHECK the rollback adds (3819) with the column kept; without the row it completed"

# One refusal branch at a time, each with only its own CNY row.
for c in workspace ledger counter; do
  fresh "ref_${c}"; seed_usd
  case "${c}" in
    workspace) q -e "UPDATE Workspace SET llmBudgetCurrency = 'CNY' WHERE id = 'w-usd'" || fail "seed"
      msg='rollback refused: a workspace declares a CNY LLM budget' ;;
    ledger) ledger l-cny w-usd CNY CNY || fail "seed"
      msg='rollback refused: LLM spend ledger holds CNY-budget rows' ;;
    counter) cny_counter c-cny || fail "seed"
      msg='rollback refused: an LLM spend period counter is not in USD' ;;
  esac
  snap BEFORE "${DB}"
  if out="$(rollback)"; then fail "the rollback completed over a CNY ${c}"; fi
  expect_refused "${msg}" "${out}"
  echo "ref_${c}: refused with its own message, nothing changed"
done

for c in baseline triggers_first ok nocheck_counter cut_ledger cut_record race_ledger race_counter ref_workspace ref_ledger ref_counter; do
  my -e "DROP DATABASE IF EXISTS \`${CCY_DB_PREFIX}${c}\`"
done
echo "all rollback cases passed"
