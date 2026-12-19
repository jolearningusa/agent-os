\set app_password `cat /run/secrets/db-app`
CREATE ROLE session_indexer LOGIN PASSWORD :'app_password';
CREATE SCHEMA session_pilot AUTHORIZATION session_indexer;
REVOKE CONNECT ON DATABASE session_pilot FROM PUBLIC;
GRANT CONNECT ON DATABASE session_pilot TO session_indexer;
