"""Read archived task files and grades only. Never execute submitted code."""
import argparse
import collections
import csv
import json
import sys
from pathlib import Path

# Explicit output contracts for the paired input-limit failures. No inference
# from write-tool counts: Bash can produce files and some files preexist.
targets = {
    "code-from-image": ["output.txt"],
    "financial-document-processor": ["invoices/summary.csv"],
    "gcode-to-text": ["out.txt"],
    "headless-terminal": ["headless_terminal.py"],
    "llm-inference-batching-scheduler": [f"task_file/output_data/plan_b{i}.jsonl" for i in (1, 2)],
    "multi-source-data-merger": ["merged_users.parquet", "conflicts.json"],
    "overfull-hbox": ["input.tex"],
    "path-tracing": ["image.c"],
    "path-tracing-reverse": ["mystery.c"],
    "raman-fitting": ["results.json"],
    "schemelike-metacircular-eval": ["eval.scm"],
}


def inspect(root, task, reason):
    folder = root / task / task
    if json.loads((folder / "grade.json").read_text())["rc"] == 0:
        return "文件判分通过", ""
    if reason != "输入预留超限":
        return "其他失败", ""
    files = folder / "files"
    if not files.is_dir():
        raise FileNotFoundError(files)
    missing = [name for name in targets[task] if not (files / name).is_file()]
    if missing:
        return "缺目标文件", " ".join(missing)
    for name in targets[task]:
        if name.endswith(".json"):
            try:
                json.loads((files / name).read_bytes())
            except (ValueError, UnicodeError):
                return "JSON 无法解析", name
    return "目标存在但判分失败", ""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("p0", type=Path)
    parser.add_argument("progress", type=Path)
    args = parser.parse_args()
    out = csv.writer(sys.stdout, lineterminator="\n")
    out.writerow(["版本", "题目", "首要结果", "文件复核", "涉及路径", "请求", "Token"])
    rows = json.loads((args.p0 / "autopsy.json").read_text())
    for version, root, passed, reason, idx in [
        ("v0.9.1", args.baseline, "success", "old", "0"),
        ("P0", args.p0 / "tb/r1", "ok", "new", "1"),
    ]:
        counts = collections.Counter()
        for row in rows:
            if row[passed]:
                continue
            status, paths = inspect(root, row["h"], row[reason])
            counts[status] += 1
            out.writerow([version, row["h"], row[reason], status, paths, row["c"+idx], row["t"+idx]])
        print(version, counts, file=sys.stderr)

    # Reconcile individual confirmed retries with the separate 80-run study.
    with (args.progress / "八十次回放.csv").open(encoding="utf-8-sig") as f:
        runs = {r["运行编号"]: r for r in csv.DictReader(f)}
    totals = collections.defaultdict(list)
    with (args.progress / "确认重试.csv").open(encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            key = r["运行编号"]
            if key not in runs:
                raise ValueError(key)
            totals[key].append(int(r["总Token"]))
    failed = collections.defaultdict(list)
    for key, row in runs.items():
        tokens = totals[key]
        if (len(tokens), sum(tokens)) != (int(row["确认无效重试模型请求数"]), int(row["对应Token"])):
            raise ValueError(key)
        if tokens and row["通过"] == "0":
            failed[row["题目"]].extend(tokens)
    for task, tokens in failed.items():
        print(task, len(tokens), sum(tokens), file=sys.stderr)


if __name__ == "__main__":
    main()
