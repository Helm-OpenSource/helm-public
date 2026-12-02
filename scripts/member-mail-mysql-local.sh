#!/usr/bin/env bash
# Runs one command against a throwaway local MySQL 8.4 for the member mail tests, then removes it.
#
#   scripts/member-mail-mysql-local.sh -- sh -c 'npx tsx prisma/setup-db.ts prepare && npm run test:mail:mysql'
#
# Mirrors the bootstrap of the caio-goal-ledger-mysql CI job on a private mysqld instead of a container:
# loopback only (127.0.0.1, a free port, X Protocol off), random passwords, datadir and socket under a fresh
# mktemp directory, binary log off (older migrations create triggers; CI sets log_bin_trust_function_creators
# instead). It creates a helm_member_mail_* database, a migration identity with all privileges on it, and the
# fixture identities mail_web and mail_worker with no privilege at all (their grant matrix is applied later).
#
# The command sees DATABASE_URL = MAIL_DATABASE_URL (migration identity), MAIL_WEB_DATABASE_URL,
# MAIL_WORKER_DATABASE_URL, DB_RESET_ALLOWLIST (the database name) and MAIL_MYSQL_ROOT_DEFAULTS_FILE (a 0600
# mysql option file for root over the socket, for applying fixture grants). Nothing is printed: the URLs carry
# passwords.
#
# The EXIT trap stops only the mysqld this script started (its command line must name our datadir) and deletes
# the directory. MAIL_MYSQL_MAX_SECONDS (default 900) caps the lifetime so a hung command cannot leave mysqld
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

umask 077
# Short root: a unix socket path must stay under ~104 bytes on macOS.
workdir="$(mktemp -d "${TMPDIR:-/tmp}/helm-mail.XXXXXX")"
mysqld_pid=""
watchdog_pid=""
command_pid=""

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
    kill -KILL "${mysqld_pid}" 2>/dev/null || true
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
migrator_password="$(openssl rand -hex 24)"
web_password="$(openssl rand -hex 24)"
worker_password="$(openssl rand -hex 24)"
root_password="$(openssl rand -hex 24)"

{
  printf "CREATE DATABASE \`%s\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\n" "${database}"
  printf "CREATE USER 'mail_migrator'@'127.0.0.1' IDENTIFIED BY '%s';\n" "${migrator_password}"
  printf "GRANT ALL PRIVILEGES ON \`%s\`.* TO 'mail_migrator'@'127.0.0.1';\n" "${database}"
  # Fixture identities start with no privilege; the mail grant matrix is applied after the migrations exist.
  printf "CREATE USER 'mail_web'@'127.0.0.1' IDENTIFIED BY '%s';\n" "${web_password}"
  printf "CREATE USER 'mail_worker'@'127.0.0.1' IDENTIFIED BY '%s';\n" "${worker_password}"
  printf "ALTER USER 'root'@'localhost' IDENTIFIED BY '%s';\n" "${root_password}"
} | "${mysql_bin}" --no-defaults --socket="${socket}" --user=root --batch

printf '[client]\nuser=root\npassword=%s\nsocket=%s\n' "${root_password}" "${socket}" >"${workdir}/root.cnf"
unset root_password

url() { local credential="$1:$2"; printf 'mysql://%s@127.0.0.1:%s/%s?charset=utf8mb4' "${credential}" "${port}" "${database}"; }
DATABASE_URL="$(url mail_migrator "${migrator_password}")"
MAIL_DATABASE_URL="${DATABASE_URL}"
MAIL_WEB_DATABASE_URL="$(url mail_web "${web_password}")"
MAIL_WORKER_DATABASE_URL="$(url mail_worker "${worker_password}")"
DB_RESET_ALLOWLIST="${database}"
MAIL_MYSQL_ROOT_DEFAULTS_FILE="${workdir}/root.cnf"
export DATABASE_URL MAIL_DATABASE_URL MAIL_WEB_DATABASE_URL MAIL_WORKER_DATABASE_URL DB_RESET_ALLOWLIST \
  MAIL_MYSQL_ROOT_DEFAULTS_FILE
unset migrator_password web_password worker_password

# Own process group, so the cleanup can stop the whole command tree; wait returns early on a trapped signal.
set -m
"$@" &
command_pid=$!
set +m
wait "${command_pid}"
