#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ "$H" =~ ^W0[123]$ ]]
mkdir "$OUT/$H"
stage=$(mktemp -d "$OUT/stage.XXXXXXXX")
stage=$(cd "$stage" && pwd -P)
export W8_CONTAINER=w8-$(openssl rand -hex 12)
postgres_container=$W8_CONTAINER-pg
cleanup(){
  for pid in ${worker_pid:-} ${web_pid:-} ${sandbox_pid:-}; do
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
  docker rm -f "$W8_CONTAINER" "$postgres_container" >/dev/null 2>&1 || true
  rm -rf -- "$stage"
}
trap cleanup EXIT
random_token(){ openssl rand -hex 24; }

unset DATABASE_URL DEEPSEEK_API_KEY ZAI_API_KEY ZAI_CODING_CN_API_KEY
export WORKBENCH_BUDGET_TIMEZONE=Asia/Shanghai
export PGHOST=127.0.0.1 PGDATABASE=p5_ci PGUSER=postgres
export POSTGRES_PASSWORD="$(random_token)"
export PGPASSWORD="$POSTGRES_PASSWORD"
export WORKBENCH_WEB_DB_PASSWORD="$(random_token)" WORKBENCH_WORKER_DB_PASSWORD="$(random_token)"
export BETTER_AUTH_SECRET="$(random_token)" P3_CREDENTIAL_SECRET="$(random_token)"
export P5_TEST_ACCOUNT_PASSWORD="$(random_token)"
export P3_SANDBOX_SPOOL="$stage/spool"

docker run --rm -d --name "$postgres_container"\
  -e "POSTGRES_DB=$PGDATABASE" -e POSTGRES_PASSWORD -p 127.0.0.1::5432 postgres:17.12-bookworm >/dev/null
export PGPORT="$(docker port "$postgres_container" 5432/tcp | awk -F: '{print $NF}')"
for attempt in {1..60}; do
  if docker exec "$postgres_container" pg_isready -h 127.0.0.1 -U "$PGUSER" -d "$PGDATABASE" >/dev/null; then break; fi
  sleep 0.25
done
docker exec "$postgres_container" pg_isready -h 127.0.0.1 -U "$PGUSER" -d "$PGDATABASE" >/dev/null

export P1_DATA_DIR="$stage/workspace" P1_ARTIFACT_DIR="$stage/artifacts"
node src/database/setup.js migrate
export NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 P1_ARTIFACT_ACCEL=0 P5_CHAT_SANDBOX=1
export W7_TEST_PASSWORD="$P5_TEST_ACCOUNT_PASSWORD" BETTER_AUTH_URL=http://127.0.0.1:39541
printf '%s\n' "$W7_TEST_PASSWORD" | node src/database/setup.js create-account owner-a@example.test
python3 scripts/w8/bridge.py > "$OUT/$H/sandbox" 2>&1 &
sandbox_pid=$!
node -e 'require("node:net").createServer().listen(39541,"127.0.0.1",function(){this.close()})'
PGUSER=workbench_web PGPASSWORD="$WORKBENCH_WEB_DB_PASSWORD" node node_modules/next/dist/bin/next start -H 127.0.0.1 -p 39541 >"$OUT/$H/web" 2>&1 &
web_pid=$!
for i in {1..80};do
  curl -fs --noproxy '*' "$BETTER_AUTH_URL/" >/dev/null && break
  kill -0 "$web_pid"
  sleep .3
done
workspace=$(node --input-type=module -e 'import {testApi} from "./scripts/w7/local-http.mjs";const api=await testApi();console.log((await api("workspace")).id)')
echo sandbox-w8 | node src/database/setup.js import-model-credential "$workspace" deepseek
preload=./scripts/w8/model.mjs
if [[ "${EVAL_SUITE:-}" = agent ]];then
  : "${EVAL_RELAY:?}"
  preload=./scripts/evaluations/preload.mjs
fi
PGUSER=workbench_worker PGPASSWORD="$WORKBENCH_WORKER_DB_PASSWORD" node --import "$preload" src/orchestrator/run-worker.js >"$OUT/$H/worker" 2>&1 &
worker_pid=$!
node scripts/w8/ask.mjs
