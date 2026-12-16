#!/usr/bin/env bash
# Spawned only by the isolated job runner. No provider or control database credentials.
set -euo pipefail
umask 077
: "${EVAL_RELAY:?}" "${OUT:?}"
export MODE=live
for H in "$@"; do
  export H
  test ! -e "$OUT/STOP"
  bash scripts/w8/one.sh
  test ! -e "$OUT/STOP"
  curl --noproxy '*' --max-time 15 -fsS -X POST "$EVAL_RELAY/finish/$H"
done
