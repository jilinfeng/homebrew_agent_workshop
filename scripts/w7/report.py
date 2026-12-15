"""Score an isolated Vue run. Emit coverage only, never model output or document names."""

import hashlib
import json
import sys
from pathlib import Path

from grade import ROOT, vue

BASE = ROOT / "docs/plan/W7-评测基线"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def export(folder, route, selected):
    config = load(folder / "config.json")
    arm = load(folder / (route + ".json"))
    questions = [
        line.split("|")[1]
        for line in (BASE / "questions.txt").read_text().strip().splitlines()
    ]
    fingerprint = digest(
        json.dumps(questions, ensure_ascii=False, separators=(",", ":")).encode()
    )
    anchors = (BASE / "anchors.txt").read_bytes()
    gold = anchors.decode().splitlines()
    if (
        config["dataset"] != "vue"
        or config["questions"] != fingerprint
        or len(questions) != 40
        or len(gold) != 32
        or arm["assist"] != (route == "C")
    ):
        raise ValueError("Wrong question set or route")
    rows = []
    for i in range(1, 41):
        row = {"id": f"{i:02}", "status": "pending"}
        rows.append(row)
        if row["id"] not in selected:
            continue
        path = folder / f"{route}{i}.json"
        record = load(path)
        if record["i"] != i or record["status"] not in (
            "completed",
            "failed",
            "cancelled",
            "unknown",
        ):
            raise ValueError("Missing or mismatched receipt")
        usage = record.get("usage") or {}
        row.update(
            ms=record.get("ms"),
            tokens=None if usage.get("partial") else usage.get("totalTokens"),
        )
        if record["status"] != "completed":
            row.update(status="error", reason=record["status"])
            continue
        if any(h not in arm["pages"] for h in record["hints"]) or (
            route == "B" and record["hints"]
        ):
            raise ValueError("Unexpected Wiki hint")
        row.update(status="completed")
        if i <= 32:
            refs = record["refs"] or []
            row.update(
                read=vue(refs, gold[i - 1]),
                cited=vue([r for r in refs if r["cited"] is True], gold[i - 1]),
            )
    report = {
        "revision": config["commit"],
        "model": config["model"],
        "questions": fingerprint,
        "anchors": digest(anchors),
        "cases": rows,
    }
    if "corpusContent" in config:
        report["corpusContent"] = config["corpusContent"]
    return report


if __name__ == "__main__":
    print(json.dumps(export(Path(sys.argv[1]), sys.argv[2], sys.argv[3:])))
