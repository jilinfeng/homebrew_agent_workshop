#!/bin/bash
set -euo pipefail
umask 077
cd "$(git rev-parse --show-toplevel)"
unset DATABASE_URL PGHOST PGUSER PGPORT PGDATABASE PGPASSWORD
export PGHOST=127.0.0.1 PGUSER=postgres PGDATABASE=contextbench BETTER_AUTH_URL=http://127.0.0.1:39537
for name in POSTGRES_PASSWORD WORKBENCH_WEB_DB_PASSWORD WORKBENCH_WORKER_DB_PASSWORD P3_CREDENTIAL_SECRET BETTER_AUTH_SECRET QA_PASS;do
  export "$name=$(openssl rand -hex 24)"
done
export PGPASSWORD=$POSTGRES_PASSWORD
db=$(docker run --rm -d -p 127.0.0.1::5432 -e POSTGRES_PASSWORD -e POSTGRES_DB=contextbench postgres:17.12-bookworm)
mkdir -p .w7-runs
export BASELINE=$(mktemp -d "$PWD/.w7-runs/bench085.XXXXXXXX")
trap 'docker stop -t 2 "$db" >/dev/null; rm -rf -- "$BASELINE"' EXIT
git archive v0.8.4 src | tar -xf - -C "$BASELINE"
export PGPORT=$(docker port "$db" 5432/tcp|cut -d: -f2)
for i in {1..80};do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres -d contextbench >/dev/null;then break;fi
  sleep .25
done
node src/database/setup.js migrate >&2
printf '%s\n' "$QA_PASS"|node src/database/setup.js create-admin operator@example.test >&2
printf '%s\n' "$QA_PASS"|node src/database/setup.js create-account user@example.test >&2
node scripts/context/bench.mjs
