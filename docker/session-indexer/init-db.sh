#!/bin/sh
# Sourced by the Postgres entrypoint on an empty pilot volume.
SESSION_APP_PASSWORD=$(cat /run/secrets/db-app) psql -X --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set ON_ERROR_STOP=1 <<'SQL'
\getenv app_password SESSION_APP_PASSWORD
CREATE ROLE session_indexer LOGIN PASSWORD :'app_password';
CREATE SCHEMA session_pilot AUTHORIZATION session_indexer;
REVOKE CONNECT ON DATABASE session_pilot FROM PUBLIC;
GRANT CONNECT ON DATABASE session_pilot TO session_indexer;
SQL
