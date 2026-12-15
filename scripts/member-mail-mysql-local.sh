#!/usr/bin/env bash
# Runs one command against a throwaway local MySQL 8.4 for the member mail tests, then removes it.
#
#   MAIL_MYSQL_LAYOUT=separate scripts/member-mail-mysql-local.sh -- sh -c 'npx tsx prisma/setup-db.ts prepare && npm run test:mail:mysql'
#
# MAIL_MYSQL_LAYOUT picks where the mail tables live, as HELM_MEMBER_MAIL_DATABASE does in a deployment: `separate`
# (the default) creates a second database for them on the same server; `same` keeps them in the main database. Run it
# once per layout: every test runs in both.
#
# Mirrors the bootstrap of the caio-goal-ledger-mysql CI job on a private mysqld instead of a container:
# loopback only (127.0.0.1, a free port, X Protocol off), random passwords, datadir and socket under a fresh
# mktemp directory, binary log off (older migrations create triggers; CI sets log_bin_trust_function_creators
# instead). It creates a helm_member_mail_* main database and, in the separate layout, a helm_member_mail_*_store
# database for the mail tables; a migration identity with all privileges on both; the fixture identities mail_web and
# mail_worker with no privilege at all (their grant matrix is applied later); and mail_bystander with SELECT on the
# whole main database and nothing else, which must not reach the mail tables in the separate layout.
#
# The command sees DATABASE_URL = MAIL_DATABASE_URL (migration identity, main database), HELM_MEMBER_MAIL_DATABASE,
# MAIL_MYSQL_LAYOUT, MAIL_MYSQL_MAIN_DATABASE, MAIL_WEB_DATABASE_URL, MAIL_WORKER_DATABASE_URL,
# MAIL_BYSTANDER_DATABASE_URL, DB_RESET_ALLOWLIST (both database names) and MAIL_MYSQL_ROOT_DEFAULTS_FILE (a 0600
# mysql option file for root over the socket, for applying fixture grants). Nothing is printed: the URLs carry
# passwords.
#
# The EXIT trap stops only the mysqld this script started (its command line must name our datadir) and deletes
# the directory. If mysqld outlives TERM by 30 s it is SIGKILLed only after the PID is checked again (our user, our
# datadir or socket, our pid file); on any mismatch nothing is killed, the directory stays and the exit status is
# non-zero. MAIL_MYSQL_MAX_SECONDS (default 900) caps the lifetime so a hung command cannot leave mysqld
# behind. MAIL_MYSQL_BIN_DIR selects the MySQL binaries; otherwise they come from PATH.
set -euo pipefail

[[ "${1:-}" == "--" ]] && shift
if [[ $# -eq 0 ]]; then
  echo "usage: $0 -- <command> [args...]" >&2
  exit 2
fi

bin() { if [[ -n "${MAIL_MYSQL_BIN_DIR:-}" ]]; then printf '%s/%s' "${MAIL_MYSQL_BIN_DIR}" "$1"; else command -v "$1"; fi; }
mysqld_bin="$(bin mysqld)"
mysql_bin="$(bin mysql)"
mysqladmin_bin="$(bin mysqladmin)"
max_seconds="${MAIL_MYSQL_MAX_SECONDS:-900}"
layout="${MAIL_MYSQL_LAYOUT:-separate}"
if [[ "${layout}" != "same" && "${layout}" != "separate" ]]; then
  echo "MAIL_MYSQL_LAYOUT must be same or separate" >&2
  exit 2
fi

umask 077
# Short root: a unix socket path must stay under ~104 bytes on macOS.
workdir="$(mktemp -d "${TMPDIR:-/tmp}/helm-mail.XXXXXX")"
mysqld_pid=""
watchdog_pid=""
command_pid=""

# Prints why ${mysqld_pid} is not the mysqld this script started, or nothing when it is: it runs as the current
# user, its command line names our datadir or socket, and it is the PID mysqld wrote to our pid file (a missing or
# empty pid file counts as a mismatch). A process that is gone meanwhile prints nothing.
not_our_mysqld() {
  local uid command recorded
  uid="$(ps -p "${mysqld_pid}" -o uid= 2>/dev/null | tr -d ' ' || true)"
  command="$(ps -ww -p "${mysqld_pid}" -o command= 2>/dev/null || true)"
  recorded="$(tr -d '[:space:]' <"${workdir}/mysqld.pid" 2>/dev/null || true)"
  kill -0 "${mysqld_pid}" 2>/dev/null || return 0
  if [[ "${uid}" != "$(id -u)" ]]; then
    echo "it runs as uid ${uid:-unknown}, not $(id -u)"
  elif [[ "${command}" != *"--datadir=${workdir}/data"* && "${command}" != *"--socket=${workdir}/s.sock"* ]]; then
    echo "its command line names neither ${workdir}/data nor ${workdir}/s.sock"
  elif [[ "${recorded}" != "${mysqld_pid}" ]]; then
    echo "${workdir}/mysqld.pid holds '${recorded}', not ${mysqld_pid}"
  fi
}

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  [[ -n "${command_pid}" ]] && kill -TERM -- "-${command_pid}" 2>/dev/null || true
  [[ -n "${watchdog_pid}" ]] && kill -TERM "${watchdog_pid}" 2>/dev/null || true
  if [[ -n "${mysqld_pid}" ]] && ps -p "${mysqld_pid}" -o command= 2>/dev/null | grep -qF -- "--datadir=${workdir}/data"; then
    kill -TERM "${mysqld_pid}" 2>/dev/null || true
    for _ in $(seq 1 60); do
      kill -0 "${mysqld_pid}" 2>/dev/null || break
      sleep 0.5
    done
    if kill -0 "${mysqld_pid}" 2>/dev/null; then
      # 30 s after TERM the PID may already belong to someone else; SIGKILL only our own mysqld.
      local refusal
      refusal="$(not_our_mysqld || true)"
      if [[ -n "${refusal}" ]]; then
        echo "member-mail-mysql-local: not killing PID ${mysqld_pid}: ${refusal}; leaving ${workdir} in place" >&2
        [[ "${status}" -ne 0 ]] || status=1
        exit "${status}"
      fi
      kill -KILL "${mysqld_pid}" 2>/dev/null || true
    fi
  fi
  case "${workdir}" in
    */helm-mail.*) rm -rf "${workdir}" ;;
  esac
  exit "${status}"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir "${workdir}/tmp"
"${mysqld_bin}" --no-defaults --initialize-insecure --datadir="${workdir}/data" \
  --log-error="${workdir}/init.log" >/dev/null 2>&1 || {
  echo "mysqld --initialize-insecure failed; last lines of its log:" >&2
  tail -n 20 "${workdir}/init.log" >&2 || true
  exit 1
}

port="$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close()})')"
socket="${workdir}/s.sock"
"${mysqld_bin}" --no-defaults --datadir="${workdir}/data" --tmpdir="${workdir}/tmp" \
  --socket="${socket}" --pid-file="${workdir}/mysqld.pid" --log-error="${workdir}/error.log" \
  --bind-address=127.0.0.1 --port="${port}" --mysqlx=OFF --skip-log-bin \
  --innodb-buffer-pool-size=134217728 --log-error-verbosity=2 >/dev/null 2>&1 &
mysqld_pid=$!

(
  trap 'kill "${sleep_pid}" 2>/dev/null; exit 0' TERM
  sleep "${max_seconds}" &
  sleep_pid=$!
  wait "${sleep_pid}"
  echo "member-mail-mysql-local: lifetime ${max_seconds}s exceeded, stopping" >&2
  kill -TERM $$
) &
watchdog_pid=$!

for _ in $(seq 1 120); do
  "${mysqladmin_bin}" --no-defaults --socket="${socket}" --user=root ping >/dev/null 2>&1 && break
  kill -0 "${mysqld_pid}" 2>/dev/null || { echo "mysqld exited during start:" >&2; tail -n 20 "${workdir}/error.log" >&2; exit 1; }
  sleep 0.5
done
"${mysqladmin_bin}" --no-defaults --socket="${socket}" --user=root ping >/dev/null 2>&1 || {
  echo "mysqld did not answer within 60s" >&2
  exit 1
}

database="helm_member_mail_$(openssl rand -hex 4)"
if [[ "${layout}" == "separate" ]]; then mail_database="${database}_store"; else mail_database="${database}"; fi
migrator_password="$(openssl rand -hex 24)"
web_password="$(openssl rand -hex 24)"
worker_password="$(openssl rand -hex 24)"
bystander_password="$(openssl rand -hex 24)"
root_password="$(openssl rand -hex 24)"

{
  printf "CREATE DATABASE \`%s\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\n" "${database}"
  printf "CREATE USER 'mail_migrator'@'127.0.0.1' IDENTIFIED BY '%s';\n" "${migrator_password}"
  # WITH GRANT OPTION so a test can take one table grant from a fixture identity and give it back.
  printf "GRANT ALL PRIVILEGES ON \`%s\`.* TO 'mail_migrator'@'127.0.0.1' WITH GRANT OPTION;\n" "${database}"
  if [[ "${layout}" == "separate" ]]; then
    # Created here like a deployment's database administrator would; setup-db then only migrates it.
    printf "CREATE DATABASE \`%s\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\n" "${mail_database}"
    printf "GRANT ALL PRIVILEGES ON \`%s\`.* TO 'mail_migrator'@'127.0.0.1' WITH GRANT OPTION;\n" "${mail_database}"
  fi
  # Fixture identities start with no privilege; the mail grant matrix is applied after the migrations exist.
  printf "CREATE USER 'mail_web'@'127.0.0.1' IDENTIFIED BY '%s';\n" "${web_password}"
  printf "CREATE USER 'mail_worker'@'127.0.0.1' IDENTIFIED BY '%s';\n" "${worker_password}"
  # An account that may read the whole main database, as reporting or support accounts often can. Its `_` are
  # escaped: unescaped, each matches any one character in a database-level grant.
  printf "CREATE USER 'mail_bystander'@'127.0.0.1' IDENTIFIED BY '%s';\n" "${bystander_password}"
  printf "GRANT SELECT ON \`%s\`.* TO 'mail_bystander'@'127.0.0.1';\n" "${database//_/\\_}"
  printf "ALTER USER 'root'@'localhost' IDENTIFIED BY '%s';\n" "${root_password}"
} | "${mysql_bin}" --no-defaults --socket="${socket}" --user=root --batch

printf '[client]\nuser=root\npassword=%s\nsocket=%s\n' "${root_password}" "${socket}" >"${workdir}/root.cnf"
unset root_password

url() { local credential="$1:$2"; printf 'mysql://%s@127.0.0.1:%s/%s?charset=utf8mb4' "${credential}" "${port}" "${database}"; }
DATABASE_URL="$(url mail_migrator "${migrator_password}")"
MAIL_DATABASE_URL="${DATABASE_URL}"
MAIL_WEB_DATABASE_URL="$(url mail_web "${web_password}")"
MAIL_WORKER_DATABASE_URL="$(url mail_worker "${worker_password}")"
MAIL_BYSTANDER_DATABASE_URL="$(url mail_bystander "${bystander_password}")"
HELM_MEMBER_MAIL_DATABASE="${mail_database}"
MAIL_MYSQL_LAYOUT="${layout}"
MAIL_MYSQL_MAIN_DATABASE="${database}"
DB_RESET_ALLOWLIST="${database},${mail_database}"
MAIL_MYSQL_ROOT_DEFAULTS_FILE="${workdir}/root.cnf"
export DATABASE_URL MAIL_DATABASE_URL MAIL_WEB_DATABASE_URL MAIL_WORKER_DATABASE_URL MAIL_BYSTANDER_DATABASE_URL \
  HELM_MEMBER_MAIL_DATABASE MAIL_MYSQL_LAYOUT MAIL_MYSQL_MAIN_DATABASE DB_RESET_ALLOWLIST MAIL_MYSQL_ROOT_DEFAULTS_FILE
unset migrator_password web_password worker_password bystander_password

# Own process group, so the cleanup can stop the whole command tree; wait returns early on a trapped signal.
set -m
"$@" &
command_pid=$!
set +m
wait "${command_pid}"
