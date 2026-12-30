#!/bin/sh
# Runs once, when the database is first created.
#   aqua_migrator  owns the tables and changes their structure
#   aqua_app       used by the backend: reads and writes rows, cannot change tables
set -eu
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -v migrator_password="$DB_MIGRATOR_PASSWORD" -v app_password="$DB_APP_PASSWORD" <<'SQL'
CREATE ROLE aqua_migrator LOGIN PASSWORD :'migrator_password';
CREATE ROLE aqua_app LOGIN PASSWORD :'app_password' CONNECTION LIMIT 20;

SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database()) \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO aqua_migrator, aqua_app', current_database()) \gexec

REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO aqua_migrator;
GRANT USAGE ON SCHEMA public TO aqua_app;

ALTER DEFAULT PRIVILEGES FOR ROLE aqua_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aqua_app;
ALTER DEFAULT PRIVILEGES FOR ROLE aqua_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO aqua_app;

ALTER ROLE aqua_app SET statement_timeout = '10s';
SQL
