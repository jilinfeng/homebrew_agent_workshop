"""Offline citation coverage for the frozen Vue and logistics datasets.

Use only after a blind run. Content correctness requires independent review.
"""

import argparse
import json
import math
import statistics
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def vue(refs, anchors):
    def covered(anchor):
        doc, line = anchor.split(":")
        return any(
            Path(r["path"]).stem == doc
            and r["locator"]["start"] <= int(line) <= r["locator"]["end"]
            for r in refs
        )

    return all(any(covered(a) for a in group.split(",")) for group in anchors.split())


def mixed(refs, pairs):
    def covered(path, label):
        for r in refs:
            # Current and archived versions intentionally have the same filename.
            if r["path"].split("/", 1)[-1] != path:
                continue
            loc = r["locator"]
            if label.startswith("页") and loc.get("page") == int(label[1]):
                return True
            if label.startswith("段落") and loc.get("paragraph") == int(label[2:]):
                return True
            if label.startswith("L") and loc.get("start", 1000) <= int(
                label[1:]
            ) <= loc.get("end", 0):
                return True
            if loc.get("slide") == 2 and label.startswith("幻灯片2"):
                if label.endswith("备注") and loc.get("kind") == "notes":
                    return True
                if label.endswith("图示") and loc.get("object") == 3:
                    return True
        return False

    return all(covered(*pair) for pair in pairs)


def grade(dataset, route, review, experiment):
    if dataset == "vue":
        gold = (ROOT / "docs/plan/W7-评测基线/anchors.txt").read_text().splitlines() + [
            None
        ] * 8
        check = vue
    else:
        gold = [
            r["evidence"]
            for r in json.loads((ROOT / ".w7-runs/holdout/gold.json").read_text())
        ]
        check = mixed
    miss = []
    unread = []
    arm_path = ROOT / f".w7-runs/{experiment}/{dataset}/{route}.json"
    arm = json.loads(arm_path.read_text()) if arm_path.exists() else None
    if experiment != "tests" and not arm:
        raise ValueError("Missing frozen experiment arm")
    hint_counts = []
    durations = []
    tokens = []
    for i, item in enumerate(gold, 1):
        file = ROOT / f".w7-runs/{experiment}/{dataset}/{route}{i}.json"
        record = json.loads(file.read_text())
        assert record["status"] == "completed" and record["i"] == i
        if arm:
            hints = record["hints"]
            assert arm["assist"] == (route == "C")
            assert all(v in arm["pages"] for v in hints) if arm["assist"] else not hints
            hint_counts.append(len(hints))
        refs = record["refs"] or []
        if item and not check(refs, item):
            unread.append(i)
        if item and not check([r for r in refs if r["cited"]], item):
            miss.append(i)
        if review:
            print(i, record["answer"].replace("\n", " ")[:180])
        durations.append(record["ms"])
        tokens.append(record["usage"]["totalTokens"])
    if arm:
        print("questions with Wiki hints", sum(n > 0 for n in hint_counts), "hints", sum(hint_counts))
        if route == "C" and not any(hint_counts):
            raise ValueError("No Wiki hints. Check alias positive control before interpreting C")
    print(dataset, route, len(gold), "not read", unread, "incomplete citations", miss)
    print(
        "ms p50/p95",
        statistics.median(durations),
        sorted(durations)[math.ceil(0.95 * len(gold)) - 1],
        "total/mean tokens",
        sum(tokens),
        round(statistics.mean(tokens)),
    )


if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("dataset", choices=["vue", "holdout"])
    cli.add_argument("--route", choices=["B", "C"], default="B")
    cli.add_argument("--review", action="store_true")
    cli.add_argument("--experiment", default="tests")
    args = cli.parse_args()
    grade(args.dataset, args.route, args.review, args.experiment)
