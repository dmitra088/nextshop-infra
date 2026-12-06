#!/usr/bin/env bash
# Idempotently creates the NextShop app roles and databases and keeps their passwords in step with SSM.
# Each database is OWNED by its role (PostgreSQL 15+ only lets the owner create tables in `public`) and PUBLIC's
# CONNECT is revoked, so a role can only open its own database.
#
# Runs inside the postgres container, where this folder is mounted at /opt/nextshop-postgres:
#   - on the first start of an empty data directory (initdb/01-init.sh)
#   - on every host sync: docker compose exec -T postgres bash /opt/nextshop-postgres/ensure.sh
# Passwords come from postgres.env, which render-env.sh renders from SSM (on a VPS, from /etc/nextshop/secrets.env).
# A role without a password is skipped; aws/cloudshell-secrets.sh and deploy/vps/secrets.sh generate all three
# role passwords (auth, catalog, order).
set -Eeuo pipefail

PSQL=(psql -X -q -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" --dbname postgres)

ensure_app_db() { # ensure_app_db <role> <database> <password>
  local role=$1 db=$2 password=$3
  if [ -z "$password" ]; then
    echo "nextshop: no password for $role; skipping $db"
    return 0
  fi
  # The password travels in the environment (not argv) and reaches SQL as a psql variable (%L-quoted).
  NEXTSHOP_DB_PASSWORD=$password "${PSQL[@]}" -v role="$role" -v db="$db" <<'SQL'
\getenv password NEXTSHOP_DB_PASSWORD
SELECT format('CREATE ROLE %I LOGIN', :'role')
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'role') \gexec
SELECT format('ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L', :'role', :'password') \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'db', :'role')
 WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'db') \gexec
SELECT format('ALTER DATABASE %I OWNER TO %I', :'db', :'role') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'db') \gexec
SQL
  echo "nextshop: $db owned by $role"
}

# The superuser password is set by initdb; keep it in step with SSM afterwards too.
if [ -n "${POSTGRES_PASSWORD:-}" ]; then
  NEXTSHOP_DB_PASSWORD=$POSTGRES_PASSWORD "${PSQL[@]}" <<'SQL'
\getenv password NEXTSHOP_DB_PASSWORD
SELECT format('ALTER ROLE %I WITH PASSWORD %L', current_user, :'password') \gexec
SQL
fi

ensure_app_db auth_user auth_db "${AUTH_DB_PASSWORD:-}"
ensure_app_db catalog_user catalog_db "${CATALOG_DB_PASSWORD:-}"
ensure_app_db order_user order_db "${ORDER_DB_PASSWORD:-}"
