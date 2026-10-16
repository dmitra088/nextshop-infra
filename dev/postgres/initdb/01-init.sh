#!/usr/bin/env bash
# Local dev only: the app roles and databases from docs/contracts.md section 3. Each database is OWNED by its role,
# because PostgreSQL 15+ only lets the owner create tables in `public`. The postgres image runs this once, when the
# data volume is empty; `docker compose -f dev/compose.yml down -v` resets it.
#
# The image executes *.sh files that are executable and sources the rest, so this file must be safe either way:
# no `exit` and no `set -u`.
set -Eeo pipefail

nextshop_create_app_db() {
  local role=$1 db=$2 password=$3
  # The password travels in the environment (not argv) and reaches SQL as a psql variable (%L-quoted).
  NEXTSHOP_DB_PASSWORD=$password psql -X -q -v ON_ERROR_STOP=1 \
    --username "${POSTGRES_USER:-postgres}" --dbname postgres \
    -v role="$role" -v db="$db" <<'SQL'
\getenv password NEXTSHOP_DB_PASSWORD
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'role', :'password')
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'role') \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'db', :'role')
 WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'db') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'db') \gexec
SQL
  echo "nextshop: $db owned by $role"
}

nextshop_create_app_db auth_user auth_db auth_dev_password
nextshop_create_app_db catalog_user catalog_db catalog_dev_password
nextshop_create_app_db order_user order_db order_dev_password
