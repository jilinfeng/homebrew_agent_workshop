#!/bin/bash
# Local integration suite. Never selects or imports a cloud key.
set -euo pipefail
umask 077
cd "$(git rev-parse --show-toplevel)"
mkdir -p .w7-runs
stage=$(mktemp -d "$PWD/.w7-runs/w7-test.XXXXXX")
web= worker= db=
cleanup_suite(){
  rc=$?
  if [ -n "$worker" ]; then kill "$worker" 2>/dev/null || true; wait "$worker" || true; fi
  if [ -n "$web" ]; then kill "$web" 2>/dev/null || true; wait "$web" || true; fi
  if [ -n "$db" ]; then docker stop -t 1 "$db" >/dev/null; fi
  if [ "$rc" = 0 ]; then rm -rf -- "$stage"; else echo "Test logs remain in $stage"; fi
}
trap cleanup_suite EXIT
unset TELEGRAM_HTTPS_PROXY PGHOST PGUSER PGPASSWORD PGDATABASE PGPORT P1_ARTIFACT_DIR ZAI_API_KEY ZAI_CODING_CN_API_KEY DEEPSEEK_API_KEY QWEN_API_KEY
export P1_DATA_DIR="$stage/data" BETTER_AUTH_URL=http://127.0.0.1:39541 P5_TEST_URL=http://127.0.0.1:39541
export QWEN_BASE_URL=http://127.0.0.1:39542/v1 QWEN_MODEL=w7-synthetic P5_CHAT_SANDBOX=0
export W7_INDEX=on W7_TOOLS=on W7_WIKI=on W7_WIKI_HINTS=on W7_EXTERNAL=off
node --input-type=module <<'JS'
import {createServer} from "node:net";
for(const port of [39541,39542]){const s=createServer();s.listen(port,"127.0.0.1",()=>s.close());}
JS
for key in POSTGRES_PASSWORD WORKBENCH_WEB_DB_PASSWORD WORKBENCH_WORKER_DB_PASSWORD BETTER_AUTH_SECRET P3_CREDENTIAL_SECRET W7_TEST_PASSWORD; do
  export "$key=$(openssl rand -hex 24)"
done
export P5_TEST_ACCOUNT_PASSWORD="$W7_TEST_PASSWORD"
db=$(docker run -d --rm -p 127.0.0.1::5432 -e POSTGRES_PASSWORD postgres:17.12-bookworm)
export W7_DB_PORT=$(docker port "$db" 5432/tcp | cut -d: -f2)
export DATABASE_URL="postgres://postgres:$POSTGRES_PASSWORD@127.0.0.1:$W7_DB_PORT/postgres"
export W7_WEB_URL="postgres://workbench_web:$WORKBENCH_WEB_DB_PASSWORD@127.0.0.1:$W7_DB_PORT/postgres"
export W7_WORKER_URL="postgres://workbench_worker:$WORKBENCH_WORKER_DB_PASSWORD@127.0.0.1:$W7_DB_PORT/postgres"
for i in {1..60};do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 0.5
done
node src/database/setup.js migrate
for account in a b owner-a;do
  printf '%s\n' "$W7_TEST_PASSWORD" | node src/database/setup.js create-account "$account@example.test"
done
printf '%s\n' "$W7_TEST_PASSWORD" | node src/database/setup.js create-admin trace@example.test
if [[ "${1:-}" == --ima ]]; then
  export W7_EXTERNAL=on NODE_OPTIONS="--import=./scripts/w7/ima-fixture.mjs"
elif [[ "${1:-}" == --telegram ]]; then
  export NODE_OPTIONS="--import=./scripts/w7/telegram-fixture.mjs"
elif [[ "${1:-}" != --storage ]]; then node scripts/w7/integration.mjs; fi
DATABASE_URL="$W7_WEB_URL" node node_modules/next/dist/bin/next start -H 127.0.0.1 -p 39541 >"$stage/web.log" 2>&1 &
web=$!
for i in {1..60};do
  if curl --noproxy '*' -fs "$BETTER_AUTH_URL/" >/dev/null; then break; fi
  sleep 0.5
done
if [[ "${1:-}" == --storage ]]; then STORAGE_TEST_DB="$db" node scripts/verify-storage.mjs; exit 0; fi
if [[ "${1:-}" != --ima && "${1:-}" != --telegram ]]; then
  workspace=$(node --input-type=module -e 'import {testApi} from "./scripts/w7/local-http.mjs";const api=await testApi();console.log((await api("workspace")).id)')
  printf 'synthetic-w7\n' | node src/database/setup.js import-model-credential "$workspace" qwen
  node scripts/w7/wiki.mjs
fi
DATABASE_URL="$W7_WORKER_URL" node src/orchestrator/run-worker.js >"$stage/worker.log" 2>&1 &
worker=$!
if [[ "${1:-}" == --ima ]]; then node scripts/w7/ima-check.mjs; exit 0; fi
if [[ "${1:-}" == --telegram ]]; then node scripts/w7/telegram-check.mjs; exit 0; fi
node scripts/w7/chat.mjs
if [ -n "${W7_PARSER_SOCKET:-}" ]; then node scripts/w7/mixed.mjs; fi
if [ -n "${P5_TEST_CHROME:-}" ]; then node scripts/w7/browser.mjs; fi
