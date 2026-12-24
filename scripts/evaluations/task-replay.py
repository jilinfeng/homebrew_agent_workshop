"""Replay public checks in disposable containers, then join archived grader outcomes."""
import argparse
import csv
import json
import re
import subprocess
import sys
import uuid
from collections import Counter
from pathlib import Path

here = Path(__file__).resolve().parent
plan = here.parents[1] / "docs/plan"
extended = {"largest-eigenval", "multi-source-data-merger", "sparql-university"}
tasks = extended | {"code-from-image", "headless-terminal", "schemelike-metacircular-eval",
                    "llm-inference-batching-scheduler"}


def probe(task, inputs, files, lib):
    name = "offline-probe-" + uuid.uuid4().hex
    cmd = ["docker", "run", "--rm", "--pull=never", "--name", name, "--network=none",
           "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--user=1000:1000",
           "--pids-limit=64", "--memory=768m", "--cpus=1", "--tmpfs=/tmp:size=64m,mode=1777",
           "--tmpfs=/app:size=16m,mode=1777", "-w", "/app", "-e", "HOME=/tmp",
           "-e", "PYTHONDONTWRITEBYTECODE=1", "-e", "OPENBLAS_NUM_THREADS=1",
           "-e", "PYTHONPATH=/pkgs"]
    mounts = [(inputs, "inputs"), (files, "candidate"), (here / "task-probes.py", "probe.py")]
    if lib:
        mounts.append((lib, "pkgs"))
    for path, dest in mounts:
        cmd.extend(["--mount", f"type=bind,src={path.resolve(strict=True)},dst=/{dest},readonly"])
    image = "tb2-quick:1" if lib else "sandbox-p01:arm"
    cmd += ["--entrypoint", "python3", image, "/probe.py", task]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=35)
    except subprocess.TimeoutExpired:
        subprocess.run(["docker", "rm", "-f", name], capture_output=True)
        return "inconclusive"
    markers = re.findall(r"^PROBE=([a-zA-Z0-9_.-]+)$", proc.stdout, re.M)
    if proc.returncode or len(markers) != 1:
        print(task, proc.returncode, proc.stderr[-350:], file=sys.stderr)
        return "inconclusive"
    return markers[0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("roots", type=Path, nargs=5, help="ab5/tb flash/tb trim/tb prod091 p0/tb/r1")
    parser.add_argument("lib", type=Path, nargs="?", help="archived Linux dependencies for extended probes")
    parser.add_argument("--mode", choices=["native", "extended", "all"], default="all")
    args = parser.parse_args()
    if args.mode != "native" and not args.lib:
        parser.error("extended probes need the local library directory")
    ab5, fla, tri, baseline, p0 = args.roots
    groups = dict(ab5=ab5, fla=fla, tri=tri, baseline=baseline, p0=p0)
    counts = Counter()
    writer = csv.writer(sys.stdout, lineterminator="\n")
    writer.writerow(["group", "task", "mode", "probe", "gradePassed"])
    with (plan / "0.10-delivery.csv").open() as f:
        for row in csv.DictReader(f):
            task = row["task"]
            if task not in tasks or row["flag"] != "none":
                continue
            mode = "extended" if task in extended else "native"
            if args.mode not in ("all", mode):
                continue
            batch, _, lane = row["group"].partition("/")
            if lane and not re.fullmatch(r"a?[0-9]+", lane):
                raise ValueError(lane)
            root = groups[batch] / lane
            folder = root / task / task
            status = probe(task, root.parent / "inputs" / task, folder / "files", args.lib if mode == "extended" else None)
            grade = int(json.loads((folder / "grade.json").read_text())["rc"] == 0)
            if grade != int(row["gradePassed"]):
                raise ValueError("Archived grade changed")
            counts[status, grade] += 1
            writer.writerow([row["group"], task, mode, status, grade])
            sys.stdout.flush()
    print(counts, file=sys.stderr)
    if not counts or any(status == "inconclusive" for status, grade in counts):
        sys.exit(1)


if __name__ == "__main__":
    main()
