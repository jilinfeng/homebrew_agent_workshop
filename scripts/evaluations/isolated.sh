#!/usr/bin/env bash
set -euo pipefail
umask 077

cd "$(git rev-parse --show-toplevel)"
stage="$(mktemp -d)"
postgres_container="p5-private-$(node -p 'require("node:crypto").randomBytes(6).toString("hex")')"
web_pid=
worker_pid=
sandbox_pid=

cleanup() {
  result=$?
  if [[ "$result" != 0 ]]; then
    for log in web sandbox stubs; do
      if [[ -f "$stage/$log.log" ]]; then cat "$stage/$log.log"; fi
    done
  fi
  if [[ -n "$web_pid" ]]; then kill "$web_pid" 2>/dev/null || true; wait "$web_pid" 2>/dev/null || true; fi
  if [[ -n "$worker_pid" ]]; then kill "$worker_pid" 2>/dev/null || true; wait "$worker_pid" 2>/dev/null || true; fi
  if [[ -n "$sandbox_pid" ]]; then
    kill "$sandbox_pid" 2>/dev/null || true
    wait "$sandbox_pid" 2>/dev/null || true
  fi
  docker rm -f "$postgres_container" >/dev/null 2>&1 || true
  rm -rf -- "$stage"
}
trap cleanup EXIT

random_token() {
  node -p 'require("node:crypto").randomBytes(24).toString("hex")'
}

local_port() {
  node --input-type=module -e '
    import { createServer } from "node:net";
    const server = createServer().listen(0, "127.0.0.1", () => {
      console.log(server.address().port);
      server.close();
    });
  '
}

unset DATABASE_URL DEEPSEEK_API_KEY ZAI_API_KEY ZAI_CODING_CN_API_KEY
export P5_CHAT_SANDBOX="${P5_TEST_REAL_SANDBOX:-0}"
export WORKBENCH_BUDGET_TIMEZONE=Asia/Shanghai
export PGHOST=127.0.0.1 PGDATABASE=p5_ci PGUSER=postgres
export POSTGRES_PASSWORD="$(random_token)"
export PGPASSWORD="$POSTGRES_PASSWORD"
export WORKBENCH_WEB_DB_PASSWORD="$(random_token)" WORKBENCH_WORKER_DB_PASSWORD="$(random_token)"
export BETTER_AUTH_SECRET="$(random_token)" P3_CREDENTIAL_SECRET="$(random_token)"
export P5_TEST_ACCOUNT_PASSWORD="$(random_token)"
export P5_TEST_FIXTURE="$stage/fixture.json"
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
node src/database/setup.js migrate
export NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 P1_ARTIFACT_ACCEL=0
if [[ "$EVAL_SUITE" = knowledge ]]; then
  export W7_INDEX=on W7_TOOLS=on W7_WIKI=on W7_WIKI_HINTS=on W7_EXTERNAL=off
  export QWEN_BASE_URL=http://127.0.0.1:39542/v1 QWEN_MODEL=w7-synthetic P5_CHAT_SANDBOX=0
  export W7_TEST_PASSWORD="$P5_TEST_ACCOUNT_PASSWORD" W7_DB_PORT="$PGPORT"
  printf '%s\n' "$W7_TEST_PASSWORD" | node src/database/setup.js create-account owner-a@example.test
  web_port=39541
  node -e 'require("node:net").createServer().listen(39541,"127.0.0.1",function(){this.close()})'
else
export MEMORY_ORGANIZER_MODEL=deepseek MEMORY_SEMANTIC=1 MEMORY_EXPAND_BATCH=0 MEMORY_ISOLATED_MODELS=0
export TOKENIZERS_PARALLELISM=false OPENBLAS_NUM_THREADS=1
export MEMORY_NLI_SOCKET="$stage/n.sock" MEMORY_VECTOR_SOCKET="$stage/v.sock"
envpy=.w7-runs/p75/env/bin/python
"$envpy" -I scripts/nli/predict.py .w7-runs/v072/nli/model --socket "$MEMORY_NLI_SOCKET" > "$stage/nli.log" 2>&1 &
nli=$!
"$envpy" -I memory-vectors/server.py .w7-runs/v072/p25/model "$MEMORY_VECTOR_SOCKET" > "$stage/vec.log" 2>&1 &
vec=$!
trap 'rc=$?; kill "$nli" "$vec" 2>/dev/null || true; wait "$nli" "$vec" 2>/dev/null || true; (exit "$rc") || cleanup; if [[ "$rc" == 0 ]]; then cleanup; fi' EXIT
for i in {1..100}; do
  if [[ -S "$MEMORY_NLI_SOCKET" && -S "$MEMORY_VECTOR_SOCKET" ]]; then break;fi
  kill -0 "$nli" "$vec" || { cat "$stage/nli.log" "$stage/vec.log";exit 1; }
  sleep .2
done
test -S "$MEMORY_NLI_SOCKET" && test -S "$MEMORY_VECTOR_SOCKET"
export P5_CHAT_SANDBOX=1
node scripts/evaluations/no-files.mjs >"$stage/sandbox.log" 2>&1 &
sandbox_pid=$!
web_port=$(local_port)
fi
export BETTER_AUTH_URL="http://127.0.0.1:$web_port" P5_TEST_URL="http://127.0.0.1:$web_port"
PGUSER=workbench_web PGPASSWORD="$WORKBENCH_WEB_DB_PASSWORD" node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port "$web_port" >"$stage/web.log" 2>&1 &
web_pid=$!
for i in {1..80}; do
  if curl -fs --noproxy '*' "$P5_TEST_URL/" >/dev/null; then break;fi
  kill -0 "$web_pid";sleep .3
done
echo "$postgres_container $web_port" >"$OUT/local"
kill -0 "$web_pid"
curl -fs --noproxy '*' "$P5_TEST_URL/" >/dev/null
if [[ "$EVAL_SUITE" = memory ]]; then
  node scripts/evaluations/memory.mjs "$@"
else
  workspace=$(node --input-type=module -e 'import {testApi} from "./scripts/w7/local-http.mjs";const api=await testApi();console.log((await api("workspace")).id)')
  printf '%s\n' "sandbox-glm" | node src/database/setup.js import-model-credential "$workspace" glm
  PGUSER=workbench_worker PGPASSWORD="$WORKBENCH_WORKER_DB_PASSWORD" node --import ./scripts/evaluations/preload.mjs src/orchestrator/run-worker.js >"$stage/stubs.log" 2>&1 &
  worker_pid=$!
  export DATABASE_URL="postgres://postgres:$POSTGRES_PASSWORD@127.0.0.1:$PGPORT/p5_ci"
  node scripts/w7/live.mjs vue prepare
  for item in "$@"; do
    printf '%s' "$item" > "$OUT/current"
    node scripts/w7/live.mjs vue B "$item" "$item"
    curl -fs --noproxy '*' -X POST "$EVAL_RELAY/finish/$item" >/dev/null
  done
  node --input-type=module <<'JS'
import {database} from './src/database/client.js';
import {writeFileSync} from "node:fs";
const db=database();
const {rows}=await db.query("SELECT metric,state,outcome,charged_tokens FROM workbench_usage.ledger WHERE metric='model'");
writeFileSync(process.env.OUT+"/ledger.json",JSON.stringify(rows));
await db.end();
JS
fi
