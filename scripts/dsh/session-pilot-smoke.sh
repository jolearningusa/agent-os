#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
mode=pilot
compose_files=(-f compose.session-pilot.yaml)
services=(postgres session-indexer)
database=session_pilot
if [[ ${1:-} == --staging ]]; then
  mode=staging
  compose_files=(-f compose.yaml -f compose.staging.yaml --profile multiuser)
  services=(session-indexer)
  database=agentos_sessions
elif (( $# )); then
  echo "usage: $0 [--staging]" >&2
  exit 2
fi
root=$(mktemp -d)
project=session-pilot-$(basename "$root" | tr -cd '[:alnum:]' | tr '[:upper:]' '[:lower:]')
export SESSION_PILOT_INPUT="$root/fixtures"
export SESSION_PILOT_DB_ADMIN="$root/db-admin"
export SESSION_PILOT_DB_APP="$root/db-app"
export SESSION_PILOT_OWNERS="$root/owners"
export STACK="$project" PLATFORM_USERS_DIR="$SESSION_PILOT_INPUT"
export SESSION_INDEX_OWNERS_FILE="$SESSION_PILOT_OWNERS" OLLAMA_REPLICAS=0
if [[ $mode == staging ]]; then
  export POSTGRES_PASSWORD="$(openssl rand -hex 32)" AUTHD_DB_PASSWORD="$(openssl rand -hex 32)"
  export SESSION_INDEX_DB_PASSWORD="$(openssl rand -hex 32)" LIVE_NETWORK="$project-unused-live"
fi

pilot() {
  docker compose --env-file /dev/null -p "$project" "${compose_files[@]}" "$@"
}
cleanup() {
  local result=$?
  if (( result != 0 )); then pilot ps -a || true; pilot logs --tail 20 || true; fi
  pilot down -v --remove-orphans || result=1
  if [[ $mode == staging ]]; then docker network rm "$LIVE_NETWORK" >/dev/null || result=1; fi
  rm -rf -- "$root"
  exit "$result"
}
trap cleanup EXIT
if [[ $mode == staging ]]; then docker network create "$LIVE_NETWORK" >/dev/null; fi

mkdir "$SESSION_PILOT_INPUT"
for path in "$SESSION_PILOT_DB_ADMIN" "$SESSION_PILOT_DB_APP"; do
  openssl rand -hex 32 > "$path"
  chmod 644 "$path"
done
alice=alice bob=bob
if [[ $mode == staging ]]; then alice=uaaaaaaaaaaaa; bob=ubbbbbbbbbbbb; fi
printf '[{"owner":"%s","token":"%s"},{"owner":"%s","token":"%s"}]\n' \
  "$alice" "$(openssl rand -hex 32)" "$bob" "$(openssl rand -hex 32)" > "$SESSION_PILOT_OWNERS"
chmod 644 "$SESSION_PILOT_OWNERS"

fixture() {
  docker run --rm -i --network none --user "$(id -u):$(id -g)" \
    -e SESSION_INDEX_MODE="$mode" -v "$SESSION_PILOT_INPUT:/fixtures" node:24.9.0-bookworm-slim \
    node --input-type=module - write "$1" < scripts/dsh/session-pilot-fixture.mjs
}
verify() {
  pilot exec -T session-indexer node --input-type=module - check "$@" < scripts/dsh/session-pilot-fixture.mjs
}

fixture seed
if [[ $mode == staging ]]; then
  # Start the platform database first, then provision the index on the existing volume.
  pilot up -d --wait postgres
fi
pilot up --build -d "${services[@]}"
verify history
verify isolation

fixture partial
verify partial
fixture finish
verify increment

pilot stop session-indexer
fixture offline
pilot start session-indexer
verify restart

pilot stop postgres
fixture databaseOffline
verify databaseUnavailable
pilot start postgres
verify databaseRestart

if [[ $mode == staging ]]; then verify parity; fi
verify privacy

sql() {
  pilot exec -T postgres psql -XAt --username postgres --dbname "$database" --set ON_ERROR_STOP=1 -c "$1"
}
if [[ $(sql "SELECT count(*) FROM session_pilot.sessions") != 4 ]]; then
  echo "Unexpected session row count" >&2
  exit 1
fi
if [[ $(sql "SELECT count(*) FROM session_pilot.session_events WHERE message ~ 'tok_|@example.invalid|hidden-thought|tool-secret|unmarked-body'") != 0 ]]; then
  echo "Unexpected fixture content in Postgres" >&2
  exit 1
fi
pilot logs session-indexer > "$root/service.log" 2>&1
if grep -Eq 'tok_|@example.invalid|hidden-thought|tool-secret|unmarked-body' "$root/service.log"; then
  echo "Unexpected fixture content in service logs" >&2
  exit 1
fi
echo "PASS privacy: 4 database sessions, zero seeded secret markers in stored messages or service logs"
if [[ $mode == staging ]]; then
  if [[ $(sql "SELECT has_database_privilege('session_indexer', 'agentos_auth', 'CONNECT')") != f ||
        $(sql "SELECT has_database_privilege('authd', 'agentos_sessions', 'CONNECT')") != f ]]; then
    echo "Database roles can cross the service boundary" >&2
    exit 1
  fi
  echo "PASS database roles: authd and session_indexer cannot connect to each other's databases"
fi

old_cursor=$(verify cursorBefore)
fixture generation
verify staleCursor "$old_cursor"
verify generation
pilot down -v
pilot up -d "${services[@]}"
verify generation
echo "PASS rebuild: a new database imports the same replacement generation from disk"
