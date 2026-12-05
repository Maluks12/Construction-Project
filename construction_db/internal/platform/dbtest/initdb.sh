#!/bin/sh
# Runs inside the test Postgres at first start (docker-entrypoint-initdb.d).
# Sets the database up as on Amazon RDS: the migrations run as an owner that
# is NOT a superuser (the RDS master user is rds_superuser, NOSUPERUSER,
# without BYPASSRLS) and owns the database, and the app logs in as
# siteproof_app. So every test exercises what production runs.
set -eu

psql -v ON_ERROR_STOP=1 -q --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
CREATE ROLE siteproof_owner LOGIN NOSUPERUSER NOBYPASSRLS CREATEROLE CREATEDB;
GRANT pg_monitor TO siteproof_owner;
ALTER DATABASE "$POSTGRES_DB" OWNER TO siteproof_owner;
SQL

for f in /siteproof-migrations/*.up.sql; do
	psql -v ON_ERROR_STOP=1 -q --username siteproof_owner --dbname "$POSTGRES_DB" -f "$f"
done

psql -v ON_ERROR_STOP=1 -q --username siteproof_owner --dbname "$POSTGRES_DB" \
	-c "ALTER ROLE siteproof_app LOGIN PASSWORD 'test'"
