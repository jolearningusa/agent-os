#!/bin/sh
# Runs once, when the postgres volume is first created
# (docs/dsh_specs/dsh-login.md): the authd role and its own database.
# Later databases (the session index) get their own script and role.
set -eu
pw="${AUTHD_DB_PASSWORD:?AUTHD_DB_PASSWORD is required}"
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres --set=pw="$pw" <<'SQL'
CREATE ROLE authd LOGIN PASSWORD :'pw';
CREATE DATABASE agentos_auth OWNER authd;
REVOKE ALL ON DATABASE agentos_auth FROM PUBLIC;
SQL
