#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(git rev-parse --show-toplevel)"
export MODE="${1:-mock}"
[[ "$MODE" = mock || "$MODE" = live ]]
if [[ "$MODE" = live ]];then
  test "${W8_CONFIRM:-}" = "50/300000/50000"
  test -s keys/deepseek-key.md
fi
if [[ -z "${P3_RUNNER_IMAGE:-}" ]]; then
  export P3_RUNNER_IMAGE=agent-workbench-sandbox:w8
  docker build -t "$P3_RUNNER_IMAGE" sandbox >&2
fi
mkdir -p .w7-runs
revision=$(git rev-parse HEAD)
OUT="$(mktemp -d "$PWD/.w7-runs/w8-$MODE.XXXXXXXX")"
export OUT
echo "$OUT"
python3 scripts/w8/logs.py "${2:-.w7-runs/084-research}" > "$OUT/logs.json"
node -e 'const fs=require("node:fs"),crypto=require("node:crypto");require("node:assert/strict").equal(crypto.createHash("sha256").update(fs.readFileSync(process.env.OUT+"/logs.json")).digest("hex"),"b0e161d0937cef75af09d1b268533bf5946c30d8781d88236b1865cc18bfd02d")'
touch "$OUT/usage.jsonl"
for H in W01 W02 W03;do
  export H
  bash scripts/w8/one.sh
  test ! -e "$OUT/pending.json"
  if [[ "$MODE" = live ]];then
    node -e 'const rows=require("fs").readFileSync(process.env.OUT+"/usage.jsonl","utf8").trim().split("\n").map(JSON.parse);
      if(!rows.some(x=>x.H===process.env.H)||rows.length>=50||["input","output"].some(k=>rows.reduce((n,x)=>n+x[k],0)>=(k==="input"?300000:50000)))process.exit(1)'
  fi
done
node scripts/w8/report.mjs "$OUT" "$revision"
