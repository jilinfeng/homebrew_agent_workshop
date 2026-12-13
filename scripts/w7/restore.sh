#!/bin/bash
# Rehearse only in a throwaway PostgreSQL instance, with an isolated pre-W7 dump.
set -euo pipefail
umask 077
fixtures="$PWD/.w7-runs/tests"
test "$P1_DATA_DIR" = "$fixtures/data"
test -s "$fixtures/before.dump"
work=$(mktemp -d "$fixtures/drill.XXXXXX")
export POSTGRES_PASSWORD=$(openssl rand -hex 24)
export BETTER_AUTH_SECRET=$(openssl rand -hex 24) P3_CREDENTIAL_SECRET=$(openssl rand -hex 24)
export WORKBENCH_WEB_DB_PASSWORD=$(openssl rand -hex 24)
export WORKBENCH_WORKER_DB_PASSWORD=$(openssl rand -hex 24)
db=$(docker run -d --rm -p 127.0.0.1::5432 -e POSTGRES_PASSWORD postgres:17.12-bookworm)
trap 'docker stop -t 2 "$db" >/dev/null' EXIT
port=$(docker port "$db" 5432/tcp | cut -d: -f2)
export DATABASE_URL="postgres://postgres:$POSTGRES_PASSWORD@127.0.0.1:$port/postgres"
export P1_DATA_DIR="$work/data" P1_ARTIFACT_DIR="$work/artifacts"
mkdir "$P1_DATA_DIR" "$P1_ARTIFACT_DIR"
for n in {1..45}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
node src/database/setup.js configure-roles
restore_test_backup(){
  docker exec -i "$db" pg_restore --exit-on-error -U postgres -d "$1" <"$2"
}
snapshot(){
  docker exec "$db" psql -U postgres -d "$1" -Atc "SELECT (SELECT count(*) FROM public.\"user\"), (SELECT count(*) FROM p1_workspaces), (SELECT count(*) FROM p1_runs), (SELECT count(*) FROM p2_tasks), (SELECT count(*) FROM artifacts)"
}
migrations(){
  docker exec "$db" psql -U postgres -d "$1" -Atc "SELECT count(*) FROM p1_schema_migrations WHERE version LIKE 'knowledge%'"
}
restore_test_backup postgres "$fixtures/before.dump"
# The migration baseline was taken before account initialization. Add nonempty
# pre-W7 chat, schedule and volume fixtures, then back up all three together.
docker exec -i "$db" psql -v ON_ERROR_STOP=1 -U postgres <<'SQL'
INSERT INTO p1_workspaces(user_id) SELECT id FROM "user" ON CONFLICT DO NOTHING;
INSERT INTO p1_sessions(id,workspace_id,title) SELECT gen_random_uuid(),id,'legacy' FROM p1_workspaces;
INSERT INTO p1_runs(id,session_id,workspace_id,model,locale,prompt,answer,status)
 SELECT gen_random_uuid(),id,workspace_id,'qwen','en','test','keep','completed' FROM p1_sessions;
INSERT INTO p2_tasks(id,workspace_id,title,topic,model,kind,timezone)
 SELECT gen_random_uuid(),id,'legacy','test','qwen','manual','Asia/Shanghai' FROM p1_workspaces;
INSERT INTO artifacts(id,workspace_id,session_id,run_id,name,format,size,sha256,position)
 SELECT gen_random_uuid(),workspace_id,session_id,id,'test.md','md',4,encode(sha256('keep'::bytea),'hex'),0 FROM p1_runs;
SQL
while IFS='|' read -r w r a;do
 mkdir -p "$P1_ARTIFACT_DIR/$w/$r" "$P1_DATA_DIR/files/$w"
 printf keep >"$P1_ARTIFACT_DIR/$w/$r/$a"
 printf original >"$P1_DATA_DIR/files/$w/legacy.txt"
done < <(docker exec "$db" psql -U postgres -Atc 'SELECT workspace_id,run_id,id FROM artifacts')
docker exec "$db" pg_dump -U postgres -Fc postgres >"$work/seed.dump"
(cd "$work"; tar -cf volumes.tar data artifacts; shasum -a 256 volumes.tar seed.dump >checksums; shasum -a 256 -c checksums)
base=$(snapshot postgres)
test "$(migrations postgres)" = 0
node src/database/setup.js migrate
node src/database/setup.js migrate
test "$(migrations postgres)" = 9
test "$(snapshot postgres)" = "$base"
docker exec "$db" createdb -U postgres rollback
restore_test_backup rollback "$work/seed.dump"
(cd "$work"; mkdir recovered; tar -C recovered -xf volumes.tar; diff -r data recovered/data; diff -r artifacts recovered/artifacts)
test "$(snapshot rollback)" = "$base"
test "$(migrations rollback)" = 0
printf 'Clean restore, upgrade, second migration and restore to original passed. Counts %s\n' "$base"
