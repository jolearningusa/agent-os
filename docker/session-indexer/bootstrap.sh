#!/bin/sh
# Idempotent provisioning for both new and existing platform Postgres volumes.
set -eu
[ "${SESSION_INDEX_MODE:-}" = staging ]
: "${SESSION_INDEX_DB_PASSWORD:?}" "${PGPASSWORD:?}"
psql -X --no-password --dbname postgres --set ON_ERROR_STOP=1 <<'SQL'
\getenv index_password SESSION_INDEX_DB_PASSWORD
SELECT 'CREATE ROLE session_indexer LOGIN'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'session_indexer') \gexec
ALTER ROLE session_indexer PASSWORD :'index_password';
SELECT 'CREATE DATABASE agentos_sessions OWNER session_indexer'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'agentos_sessions') \gexec
REVOKE ALL ON DATABASE agentos_sessions FROM PUBLIC;
\connect agentos_sessions
CREATE SCHEMA IF NOT EXISTS session_pilot AUTHORIZATION session_indexer;
SQL
