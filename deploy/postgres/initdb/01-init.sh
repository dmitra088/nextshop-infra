#!/usr/bin/env bash
# Production: runs once, on the first start of an empty /srv/nextshop/pgdata. Creates the app roles and databases
# from the passwords in postgres.env (AUTH_DB_PASSWORD, CATALOG_DB_PASSWORD, ORDER_DB_PASSWORD) using the same
# idempotent script every host sync runs (../ensure.sh, mounted at /opt/nextshop-postgres).
#
# The image executes *.sh files that are executable and sources the rest (S3 drops file modes), so this file must
# be safe either way: no `exit` and no `set -u`.
bash /opt/nextshop-postgres/ensure.sh
