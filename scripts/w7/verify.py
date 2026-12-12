"""Offline replay. Never extract archive members or execute bundled code."""

import argparse
import csv
import hashlib
import json
import re
from io import BytesIO, StringIO
from pathlib import Path
from zipfile import BadZipFile, ZipFile

from prototype import Prototype, parse

ROOT = Path(__file__).resolve().parents[2]
INPUT = ROOT / "docs/plan/W7-评测基线"
ARCHIVES = ROOT / ".w7-runs/baseline"
DIGESTS = {
    "W7-experiment.zip": "6536b14c95be65822cf05cf6defd6af4c660c8d15e8eb0a0714db3fa89520e80",
    "W7-GLM.zip": "dbd2b14aa83e5193f519774ff2c02d2a68c189bffda5a76b728dc71049df6edb",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def load_inputs(archive):
    sources = json.loads((INPUT / "sources.json").read_bytes())
    require(
        len(sources) == 131 and sources == json.loads(archive.read("sources.json")),
        "sources.json",
    )

    def lines(name, expected):
        rows = (INPUT / name).read_text(encoding="utf-8").splitlines()
        require(
            len(rows) == expected and rows == archive.read(name).decode().splitlines(),
            name,
        )
        return rows

    questions = [line.split("|") for line in lines("questions.txt", 40)]
    anchors = lines("anchors.txt", 32)
    lengths = {}
    for key, doc in sources.items():
        raw = archive.read(f"corpus/{key}.md")
        require(hashlib.sha256(raw).hexdigest() == doc["sha"], key + " hash")
        text = raw.decode().replace("\r\n", "\n")
        lengths[key] = len(text.splitlines())
        doc["parts"] = parse(text)
    for group in anchors:
        for token in group.replace(",", " ").split():
            key, line = token.split(":")
            require(1 <= int(line) <= lengths[key], token)
    require(sources == json.loads(archive.read("docs.json")), "rebuilt sections differ")
    index = Prototype(sources, json.loads(archive.read("pages.json")))
    require(len(index.parts) == 1780, "section count")
    return index, questions, anchors


def covers(groups, evidence):
    def present(anchor):
        key, line = anchor.split(":")
        return any(e["doc"] == key and e["a"] <= int(line) <= e["b"] for e in evidence)

    return all(any(present(a) for a in group.split(",")) for group in groups.split())


def score(result, answer, needed, anchors):
    groups = re.findall(r"[\[【]([0-9 ,，、]+)[\]】]", answer)
    ids = set(map(int, re.findall(r"\d+", " ".join(groups))))
    evidence = result["evidence"]
    refs = [e for e in evidence if e["id"] in ids]
    return {
        "doc": all(set(g.split(",")) & set(result["rank"]) for g in needed.split()),
        "has": covers(anchors, evidence),
        "cite": covers(anchors, refs),
    }


def replay(archive, index, questions, anchors):
    rows = csv.DictReader(StringIO(archive.read("results.csv").decode("utf-8-sig")))
    records = {f"{int(row['n']):02}{row['route']}": row for row in rows}
    require(len(records) == 120, "results.csv")
    errors = json.loads(archive.read("review.json"))
    expected = json.loads(archive.read("metrics.json"))["routes"]
    traces = {f"traces/{n:02}{c}.json" for n in range(1, 41) for c in "ABC"}
    require(
        {
            n
            for n in archive.namelist()
            if n.startswith("traces/") and n.endswith(".json")
        }
        == traces,
        "trace inventory",
    )
    for route in "ABC":
        totals = {"correct": 0, "doc": 0, "has": 0, "cite": 0, "strict": 0}
        refused = 0
        relaxed = 0
        for n, (needed, question, _) in enumerate(questions, 1):
            key = f"{n:02}{route}"
            trace = json.loads(archive.read(f"traces/{key}.json"))

            def plan(context, trace=trace, key=key):
                require(context == trace["candidates"], key + " planner context")
                return trace["plan"]["text"]

            result = index.retrieve(question, route, plan)
            for field, value in result.items():
                require(value == trace[field], key + " " + field)
            correct = key not in errors
            record = records[key]
            require(
                record["answer"] == trace["ans"]["text"]
                and record["correct"] == str(correct),
                key + " answer",
            )
            totals["correct"] += correct
            # Manual exception for the two hash-pinned 32B answers only.
            relaxed += correct or key == "32B"
            if n <= 32:
                scores = score(result, trace["ans"]["text"], needed, anchors[n - 1])
                for name, value in scores.items():
                    require(str(value) == record[name], key + " " + name)
                    totals[name] += value
                totals["strict"] += correct and scores["cite"]
            else:
                refused += correct
        reference = next(r for r in expected if r["route"] == route)
        for name, value in totals.items():
            require(
                value + (refused if name == "strict" else 0) == reference[name],
                f"{route} {name}: {value}",
            )
        print(
            f" {route}  答对 {totals['correct']}/40  文档 {totals['doc']}/32  证据 {totals['has']}/32  引用 {totals['cite']}/32  答对且引全 {totals['strict']}/32  拒答 {refused}/8  放宽第32题 {relaxed}/40"
        )


def open_verified(path):
    data = path.read_bytes()
    require(
        hashlib.sha256(data).hexdigest() == DIGESTS[path.name],
        f"{path} SHA-256 mismatch",
    )
    return ZipFile(BytesIO(data))


def verify_holdout(root):
    # Freeze question order and labels independently of Office file timestamps.
    for filename, sha in {
        "blind.json": "6d68fcaa1dcb45771daaf2c2e038ffb06c110161343b530e1eec9c8f81c0dc4f",
        "gold.json": "25f3d1e2c52f9eda1fd24d54ff7142cbd29a955821fb59f9a7f245df7e063f1f",
    }.items():
        require(
            hashlib.sha256((root / filename).read_bytes()).hexdigest() == sha, filename
        )
    manifest = json.loads((root / "manifest.json").read_bytes())
    corpus = root / "corpus"
    names = {p.relative_to(corpus).as_posix() for p in corpus.rglob("*") if p.is_file()}
    require(len(names) == 100 and names == set(manifest), "holdout inventory")
    for name, item in manifest.items():
        require(
            hashlib.sha256((corpus / name).read_bytes()).hexdigest() == item["sha256"],
            name,
        )
    gold = json.loads((root / "gold.json").read_bytes())
    for case in gold:
        require(
            all(name in names and where for name, where in case["evidence"]),
            case["question"],
        )
    print(
        "独立留出集 100 份 / 60 题（50 可答，10 无依据），仅核对文件与标注，不检索或评分"
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archives", type=Path, default=ARCHIVES)
    parser.add_argument("--holdout", type=Path)
    args = parser.parse_args()
    for name in DIGESTS:
        with open_verified(args.archives / name) as archive:
            inputs = load_inputs(archive)
            print(name, "131 篇 / 1780 段 / 120 条轨迹（历史人工判分）")
            replay(archive, *inputs)
    if args.holdout:
        verify_holdout(args.holdout)


if __name__ == "__main__":
    try:
        main()
    except (OSError, BadZipFile, ValueError, KeyError) as exc:
        raise SystemExit(
            f"W7 验证失败：{exc}。实验包说明见 {INPUT / 'README.md'}"
        ) from exc
