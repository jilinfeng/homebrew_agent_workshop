"""Replay the frozen 12-pair evidence. Never copy raw answers into the report."""

import hashlib
import json
from collections import defaultdict
from pathlib import Path


# Only the verified historical bundle used sparse masks (omitted meant all pass).
def legacy_review(folder):
    sha = hashlib.sha256()
    for path in [folder / "review.json", *sorted(folder.glob("[01]?-*.json"))]:
        sha.update(hashlib.sha256(path.read_bytes()).digest())
    return (
        sha.hexdigest()
        == "d4f3e90ea32c7592fdfc5669e8231e8ef5ce2f9913bc3284243aff8bfcdd5164"
    )


def score(folder: Path, samples, catalog):
    def read(name):
        return json.loads((folder / name).read_bytes())

    audit = read("audit.json")
    complete = read("complete.json")
    review = read("review.json")
    legacy = legacy_review(folder)
    facts = review.get("facts", {})
    if not isinstance(facts, dict) or any(
        k not in {f"{n}-{a}" for n in ("02", "08", "12") for a in ("basic", "semantic")}
        or v not in ("pass", "fail", None)
        for k, v in facts.items()
    ):
        raise ValueError("invalid fact review")
    meter = complete["meter"]
    assert (
        complete["live"]
        and meter == audit["meter"]
        and not audit["pending"]
        and not (folder / "STOP").exists()
    )
    assert not meter["ri"] and not meter["ro"] and not meter.get("failure")
    assert review["boundaries_verified"] and not review["blocked"]
    calls = [
        json.loads(line) for line in (folder / "calls.jsonl").read_bytes().splitlines()
    ]
    assert sorted(c["slot"] for c in calls) == list(range(1, meter["calls"] + 1))
    assert all(sum(c[k] for c in calls) == meter[k] for k in ["input", "output"])
    ledger = [r for r in audit["usage"] if r["metric"] == "model"]
    assert len(ledger) == len(calls) and all(
        r["state"] == "settled" and r["outcome"] == "completed" for r in ledger
    )
    assert (
        sum(int(r["charged_tokens"]) for r in ledger)
        == meter["input"] + meter["output"]
    )
    groups = defaultdict(list)
    for c in calls:
        assert c["model"] == catalog["model"] and set(c.get("tools", [])) <= {
            "memory_search",
            "memory_read",
        }
        groups[c["arm"]].append(c)
    runs = {r["id"]: r for r in audit["runs"]}
    tickets = {t["id"]: t for t in audit["trials"]}
    memories = {m["id"]: m for m in audit["memories"]}
    selected = set(complete["arms"])
    assert selected and selected == {
        key[:2] + "-" + arm for key in selected for arm in ("basic", "semantic")
    }
    expected_sessions = [
        s for key in selected for s in samples[int(key[:2]) - 1]["sessions"]
    ]
    assert len(tickets) == len(audit["trials"]) >= len(expected_sessions) and len(
        memories
    ) == len(audit["memories"])
    assert (
        len(audit["runs"])
        == len(runs)
        == sum(len(s["turns"]) for s in expected_sessions)
    )
    assert set(complete["arms"]) == set(groups) and len(complete["arms"]) == len(
        selected
    )
    rows = []
    workspaces = set()
    chats = set()
    for i, sample in enumerate(samples, 1):
        for arm in ["basic", "semantic"]:
            key = f"{i:02}-{arm}"
            if key not in selected:
                rows.append({"id": f"{i:02}", "arm": arm, "status": "pending"})
                continue
            item = read(key + ".json")
            assert item["arm"] == key and item["semantic"] == (arm == "semantic")
            workspaces.add(item["w"])
            sessions = item["sessions"]
            prior = None
            for s, expected in zip(sessions, sample["sessions"], strict=True):
                assert s["id"] == expected["id"] and s["projectId"] == item[
                    "projects"
                ].get(expected["scope"])
                assert prior is None or s["before"] == prior
                prior = s["after"]
                chats.add(s["chat"])
                valid = {
                    (m["id"], m["revision"])
                    for scope in s["before"].values()
                    for m in scope
                    if m["projectId"] in (None, s["projectId"])
                }
                for t, ref in zip(s["turns"], expected["turns"], strict=True):
                    run = runs.pop(t["runId"])
                    assert (
                        run["workspace_id"] == item["w"]
                        and run["status"] == t["status"] == "completed"
                        and t["answer"]
                    )
                    assert (t["id"], t["prompt"]) == (ref["id"], ref["content"])
                    assert (run["refs"] or []) == t["refs"] and all(
                        (x["id"], x["revision"]) in valid for x in t["refs"]
                    )
                    receipts = [c for c in groups[key] if c["turn"] == t["id"]]
                    assert (
                        receipts
                        and sum(c["input"] + c["output"] for c in receipts)
                        == t["usage"]["totalTokens"]
                    )
            for trial in item["trials"]:
                recorded = tickets.pop(trial["ticket"])
                assert (
                    recorded["workspace"] == item["w"]
                    and recorded["result"] == trial["status"]
                )
            sources = {t["runId"] for s in sessions for t in s["turns"]}
            for scope in prior.values():
                for m in scope:
                    saved = memories.pop(m["id"])
                    assert (
                        saved["workspace_id"] == item["w"]
                        and saved["project_id"] == m["projectId"]
                    )
                    assert (
                        saved["source_run"] == m["sourceRun"]
                        and m["sourceRun"] in sources
                        and set(m["evidence"]) <= sources
                    )
                    assert all(
                        saved[k] == m[k]
                        for k in ("revision", "evidence", "hash", "stage")
                    )
            receipts = groups.pop(key)
            row = {
                "id": f"{i:02}",
                "arm": arm,
                "calls": len(receipts),
                "organizer": sum("action" in c for c in receipts),
                "tokens": sum(c["input"] + c["output"] for c in receipts),
            }
            seed = sessions[0]
            if seed["id"] == "S" and not any(seed["after"].values()):
                row["status"] = "precondition"
            else:
                if arm == "basic":
                    mask = review["basic"][str(i)][0]
                else:
                    assert len(review["notes"]) == 12 and review["notes"][i - 1]
                    mask = review["masks"].get(str(i), "11111" if legacy else None)
                    if mask is None:
                        raise ValueError("missing semantic review")
                assert len(mask) == 5 and set(mask) <= {"0", "1"}
                points = [
                    int(b) * d["weight"]
                    for b, d in zip(mask, sample["scoring"]["dimensions"], strict=True)
                ]
                prohibited = key in review["bad"]
                row.update(
                    points=points,
                    prohibited=prohibited,
                    status="passed"
                    if sum(points) == 100 and not prohibited
                    else "failed",
                )
                if facts.get(key):
                    row["facts"] = {"source": review["source"], "result": facts[key]}
                elif i == 2 and arm == "semantic" and "facts02" in review:
                    assert review["facts02"] in ("pass", "fail")
                    row["facts"] = {
                        "source": review.get("source", "ai"),
                        "result": review["facts02"],
                    }
            rows.append(row)
    assert (
        not tickets
        and not memories
        and not groups
        and not runs
        and len(chats) == len(expected_sessions)
        and len(workspaces) == len(selected)
    )
    return dict(**catalog, cases=rows)
