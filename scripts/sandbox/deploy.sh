#!/usr/bin/env bash
# Deploy the latest code to the SANDBOX server (run on the sandbox server, from
# anywhere): pull, rebuild, then migrate both the live database and the pristine
# copy, so Reset keeps working with the new code. Never touches the real app.
set -euo pipefail
cd "$(dirname "$0")/../.."
C="docker compose -f docker-compose.sandbox.yml"

git pull
$C up -d --build
printf '{"v": "%s"}\n' "$(git rev-parse --short HEAD)-$(date +%s)" > frontend/src/version.json
if ! docker exec sandbox-caddy cat /etc/caddy/Caddyfile | cmp -s - Caddyfile.sandbox; then docker restart sandbox-caddy; fi

for i in $(seq 1 30); do
  [ "$(docker inspect --format='{{.State.Health.Status}}' sandbox-backend 2>/dev/null)" = "healthy" ] && break
  sleep 2
done
echo "Migrating the sandbox database..."
$C exec -T backend python -m app.migrate
if $C exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "SHOW DATABASES LIKE \"myapp_pristine\""' 2>/dev/null | grep -q pristine; then
  echo "Migrating the pristine copy (what Reset restores)..."
  $C exec -T -e DB_NAME=myapp_pristine backend python -m app.migrate
fi
echo "Sandbox deployed: $(git log --oneline -1)"
