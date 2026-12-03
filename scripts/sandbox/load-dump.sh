#!/usr/bin/env bash
# Load a copy of the real app's data into the SANDBOX (run on the sandbox server).
# Expects the dump at /tmp/prod_dump.sql.gz (scripts/sandbox/refresh-from-prod.ps1
# puts it there). Replaces everything in the sandbox, unlinks QuickBooks, brings
# the schema up to this code, and saves the result as what Reset restores.
#   bash scripts/sandbox/load-dump.sh "copy of prod 12/03"
set -euo pipefail
cd "$(dirname "$0")/../.."
C="docker compose -f docker-compose.sandbox.yml"
NOTE="${1:-copy of the real app}"
DUMP=/tmp/prod_dump.sql.gz
[ -f "$DUMP" ] || { echo "No dump at $DUMP"; exit 1; }

echo "1/4 Replacing the sandbox database with the copy..."
$C exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -e "DROP DATABASE IF EXISTS myapp; CREATE DATABASE myapp;"'
gunzip -c "$DUMP" | $C exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" myapp'

echo "2/4 Unlinking QuickBooks (the sandbox must never hold prod's QuickBooks tokens)..."
$C exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" myapp -e "TRUNCATE TABLE qbo_connection;"' || true

echo "3/4 Migrating to this code..."
$C exec -T backend python -m app.migrate

echo "4/4 Saving it as the copy Reset restores (about a minute)..."
$C exec -T backend python -m app.sandbox.reset snapshot "$NOTE"
rm -f "$DUMP"
echo "Sandbox loaded: $NOTE"
