#!/usr/bin/env bash
# Verifies prisma/migrations/20261222090000_model_egress_cost_currency and its rollback against a real MySQL server.
#
# Every case migrates its own empty database with `prisma migrate deploy` and seeds its own synthetic receipt rows
# (foreign key checks off for the seeding session only; every CHECK constraint still applies).
#   ok       USD receipts only: the widened constraints admit a CNY terminal receipt and refuse any other currency;
#            after it is removed (the case drops the append-only delete trigger to do so, then puts it back) the
#            rollback runs twice through a latin1 client and leaves a schema identical, constraint for constraint, to
#            a baseline migrated without this migration; a CNY terminal receipt is then refused (3819); `prisma migrate
#            deploy` re-applies the migration and the schema matches the fully migrated one.
#   refused  a CNY terminal receipt exists: the rollback refuses with its own message and nothing changes.
#   late     the same row, with the rollback's pre-check removed (as when the row commits after the pre-check): the
#            copy itself refuses the row (3819) and the widened constraints stay.
#
# Environment:
#   EGC_DB_PREFIX     prefix of the case databases; the user must be allowed to create and drop <prefix><case> for
#                     every case above and <prefix>baseline
#   EGC_USER          MySQL user; MYSQL_PWD must be exported by the caller when the user has a password
#   EGC_DATABASE_URL  a Prisma URL of any database on the server, with or without a query string; each case uses it
#                     with its own database name
#   EGC_CONTAINER     run the mysql client inside this container (CI), or
#   EGC_SOCKET        run the mysql client on PATH over this local socket
set -uo pipefail

# db_url <base URL> <database>: the base URL with its database replaced and its query string (if any) kept.
db_url() {
  local base="${1%%\?*}" query=""
  [[ "$1" == *\?* ]] && query="?${1#*\?}"
  printf '%s/%s%s' "${base%/*}" "$2" "${query}"
}

MIGRATION=20261222090000_model_egress_cost_currency
ROLLBACK=prisma/rollback/20261222_rollback_model_egress_cost_currency.sql
: "${EGC_DB_PREFIX:?}" "${EGC_USER:?}" "${EGC_DATABASE_URL:?}"
[[ -f "${ROLLBACK}" ]] && [[ -d "prisma/migrations/${MIGRATION}" ]] || { echo "run from the repository root" >&2; exit 2; }

# client_charset defaults to utf8mb4; the ok case runs the rollback through latin1 to prove the file pins its own.
CLIENT_CHARSET=utf8mb4
if [[ -n "${EGC_CONTAINER:-}" ]]; then
  my() { docker exec -e MYSQL_PWD -i "${EGC_CONTAINER}" mysql --host=127.0.0.1 --protocol=tcp --user="${EGC_USER}" --batch \
    --default-character-set="${CLIENT_CHARSET}" "$@"; }
else
  : "${EGC_SOCKET:?}"
  my() { mysql --no-defaults --protocol=SOCKET --socket="${EGC_SOCKET}" --user="${EGC_USER}" --batch \
    --default-character-set="${CLIENT_CHARSET}" "$@"; }
fi

WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT
fail() { echo "FAIL ${CASE:-setup}: $*" >&2; exit 1; }
HASH="sha256:$(printf 'a%.0s' {1..64})"

migrate() {
  DATABASE_URL="$(db_url "${EGC_DATABASE_URL}" "$1")" npx prisma migrate deploy --schema "${2:-prisma/schema.prisma}" 2>&1
}
q() { my "${DB}" "$@"; }
one() { q -N -e "$1"; }
# The schema in one comparable text: columns, CHECK constraints, indexes, triggers and routines of every table, and
# the full definition of the receipt table.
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
  my "$1" -N -e "SHOW CREATE TABLE \`ModelEgressReceipt\`" || fail "show create in $1"
}
# snap <variable> <database>, in the main shell so a failure exits the script.
snap() {
  local out
  out="$(fingerprint "$2")" || fail "fingerprint $2"
  [[ -n "${out}" ]] || fail "empty fingerprint of $2"
  printf -v "$1" '%s' "${out}"
}
fresh() {
  CASE=$1; DB="${EGC_DB_PREFIX}$1"
  my -e "DROP DATABASE IF EXISTS \`${DB}\`; CREATE DATABASE \`${DB}\`" || fail "create ${DB}"
  local log; log="$(migrate "${DB}")" || { echo "${log}" | tail -20 >&2; fail "migrate ${DB}"; }
  snap FULL "${DB}"
}
record() { one "SELECT COUNT(*) FROM _prisma_migrations WHERE migration_name = '${MIGRATION}'"; }
cny_clauses() { one "SELECT COUNT(*) FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()
  AND CONSTRAINT_NAME IN ('ModelEgressReceipt_state_chk', 'ModelEgressReceipt_phase_shape_chk') AND CHECK_CLAUSE LIKE '%CNY%'"; }
routines() { one "SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE()"; }

# terminal <id> <currency>: one synthetic SUCCESS terminal receipt that satisfies every receipt constraint
terminal() {
  q -e "SET SESSION foreign_key_checks = 0;
    INSERT INTO ModelEgressReceipt (id,workspaceId,decisionId,previousReceiptId,previousReceiptHash,sequence,idempotencyKey,
      phase,outcome,resolutionSource,provider,modelId,modelVersion,deploymentForm,jurisdiction,region,policyHash,
      readinessReceiptHash,projectedPayloadHash,selectedEvidenceRefs,droppedEvidenceRefs,dispatchGatewayRef,
      dispatchRuntimeHash,dispatchClaimHash,requestDisposition,providerRequestRefHash,startedAt,finishedAt,latencyMs,
      promptTokens,completionTokens,actualCostUsdMicros,costCurrency,pricingVersion,costBand,auditRef,receiptJson,
      contentHash,recordedAt)
    VALUES ('$1','w-egc','d-$1','s-$1','${HASH}',2,'k-$1','TERMINAL','SUCCESS','INVOKE','synthetic','synthetic','v1',
      'DOMESTIC_CLOUD','DOMESTIC','r1','${HASH}','${HASH}','${HASH}','[]','[]','g1','${HASH}','${HASH}','ACCEPTED',
      '${HASH}',NOW(3),NOW(3),10,10,10,100,'$2','p1','LOW','a1','{}',CONCAT('sha256:', SHA2('$1', 256)),NOW(3))"
}
# remove <id>: the table is append-only; the delete trigger is dropped, the row removed and the trigger re-created
# from its own definition, which the fingerprint comparison then checks.
remove() {
  local body; body="$(one "SELECT ACTION_STATEMENT FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()
    AND TRIGGER_NAME = 'ModelEgressReceipt_append_only_delete'")" || fail "read the delete trigger"
  [[ -n "${body}" ]] || fail "no append-only delete trigger"
  q -e "DROP TRIGGER \`ModelEgressReceipt_append_only_delete\`; DELETE FROM ModelEgressReceipt WHERE id = '$1';
    CREATE TRIGGER \`ModelEgressReceipt_append_only_delete\` BEFORE DELETE ON \`ModelEgressReceipt\` FOR EACH ROW ${body}" \
    || fail "remove receipt $1"
}
rollback() { q <"${ROLLBACK}" 2>&1; }

# Baseline: every migration except this one.
CASE=baseline; mkdir -p "${WORK}/prisma/migrations"
cp prisma/schema.prisma "${WORK}/prisma/schema.prisma" || fail "copy schema"
for m in prisma/migrations/*; do
  [[ "$(basename "${m}")" == "${MIGRATION}" ]] && continue
  cp -R "${m}" "${WORK}/prisma/migrations/" || fail "copy ${m}"
done
BASE_DB="${EGC_DB_PREFIX}baseline"
my -e "DROP DATABASE IF EXISTS \`${BASE_DB}\`; CREATE DATABASE \`${BASE_DB}\`" || fail "create ${BASE_DB}"
log="$(migrate "${BASE_DB}" "${WORK}/prisma/schema.prisma")" || { echo "${log}" | tail -20 >&2; fail "migrate baseline"; }
snap BASE "${BASE_DB}"
DB="${BASE_DB}"; [[ "$(cny_clauses)" == 0 ]] || fail "the baseline constraints already admit CNY"

# ok
fresh ok
[[ "$(cny_clauses)" == 2 ]] || fail "the migration did not widen both constraints"
terminal r-usd USD || fail "a USD terminal receipt is refused"
terminal r-cny CNY || fail "a CNY terminal receipt is refused by the widened constraints"
if terminal r-eur EUR 2>"${WORK}/eur"; then fail "an EUR terminal receipt was accepted"; fi
grep -q 3819 "${WORK}/eur" || { cat "${WORK}/eur" >&2; fail "EUR refused for another reason"; }
remove r-cny
CLIENT_CHARSET=latin1
out="$(rollback)" || { echo "${out}" >&2; fail "rollback"; }
out="$(rollback)" || { echo "${out}" >&2; fail "rerun of the rollback"; }
CLIENT_CHARSET=utf8mb4
[[ "$(record)" == 0 ]] || fail "migration record still present"
[[ "$(routines)" == 0 ]] || fail "routine left behind"
snap NOW "${DB}"
diff <(printf '%s\n' "${BASE}") <(printf '%s\n' "${NOW}") >"${WORK}/diff" \
  || { cat "${WORK}/diff" >&2; fail "the rolled-back schema differs from the baseline"; }
if terminal r-cny-after CNY 2>"${WORK}/after"; then fail "a CNY terminal receipt was accepted after the rollback"; fi
grep -q 3819 "${WORK}/after" || { cat "${WORK}/after" >&2; fail "CNY refused for another reason after the rollback"; }
[[ "$(one "SELECT COUNT(*) FROM ModelEgressReceipt WHERE id = 'r-usd'")" == 1 ]] || fail "the USD receipt was lost"
log="$(migrate "${DB}")" || { echo "${log}" >&2; fail "re-apply"; }
grep -q "${MIGRATION}" <<<"${log}" || { echo "${log}" >&2; fail "deploy did not re-apply the migration"; }
snap NOW "${DB}"
[[ "${NOW}" == "${FULL}" ]] || fail "the re-applied schema differs from the fully migrated one"
echo "ok: passed"

# refused
fresh refused
terminal r-cny CNY || fail "seed a CNY terminal receipt"
snap BEFORE "${DB}"
if out="$(rollback)"; then fail "the rollback ran with a CNY receipt present"; fi
grep -q 'rollback refused: model egress receipts record a non-USD cost; fix forward' <<<"${out}" \
  || { echo "${out}" >&2; fail "refused for another reason"; }
[[ "$(routines)" == 1 ]] || fail "the failed run did not leave the procedure behind as documented"
q -e 'DROP PROCEDURE IF EXISTS `rollback_model_egress_cost_currency`' || fail "drop the procedure"
snap NOW "${DB}"
[[ "${NOW}" == "${BEFORE}" ]] || fail "the refused rollback changed the schema"
[[ "$(record)" == 1 ]] || fail "the refused rollback removed the migration record"
echo "refused: passed"

# late
fresh late
terminal r-cny CNY || fail "seed a CNY terminal receipt"
snap BEFORE "${DB}"
sed '/-- precheck:start/,/-- precheck:end/d' "${ROLLBACK}" >"${WORK}/no-precheck.sql"
[[ "$(grep -c 'non-USD cost' "${WORK}/no-precheck.sql")" == 0 ]] || fail "the pre-check was not removed"
if out="$(q <"${WORK}/no-precheck.sql" 2>&1)"; then fail "the copy accepted a CNY receipt under USD-only constraints"; fi
grep -q 3819 <<<"${out}" || { echo "${out}" >&2; fail "the copy failed for another reason"; }
q -e 'DROP PROCEDURE IF EXISTS `rollback_model_egress_cost_currency`' || fail "drop the procedure"
snap NOW "${DB}"
[[ "${NOW}" == "${BEFORE}" ]] || fail "the failed copy changed the schema"
[[ "$(cny_clauses)" == 2 ]] || fail "the widened constraints did not stay"
echo "late: passed"

echo "all model egress cost currency cases passed"
