"""Compare actual memory mutations and final prompt injection. Python 3 only."""
import argparse
import json
from pathlib import Path


def keyset(raw):
    if not isinstance(raw, list) or any(not isinstance(x, str) or not x.strip() for x in raw):
        raise ValueError("动作和条目标识须为非空字符串数组")
    if len(raw) != len(set(raw)):
        raise ValueError("重复项须保留独立标识，不能静默去重")
    return set(raw)


def flag(record, name):
    if type(record[name]) is not bool:
        raise ValueError(f"{name} 须为布尔值")
    return record[name]


def score(rows, arm):
    passed = {}
    wanted = written = correct = 0
    positive = hit = extra = negative = false_hit = exact = 0
    missing = unavailable = 0
    reviews = {"behavior": [], "facts": []}
    for row in rows:
        qid, run = row["id"], row[arm]
        gold = keyset(row["writes"])
        actual = keyset(run["writes"])
        expected = keyset(row["expected"])
        selected = keyset(run["selected"])
        injected = keyset(run["injected"])
        if not injected <= selected:
            raise ValueError(f"{qid} 自动注入必须来自初选集，工具读取请另记")
        wanted += len(gold)
        written += len(actual)
        correct += len(gold & actual)
        ready = flag(run, "ready")
        available = flag(run, "available")
        if not available and injected:
            raise ValueError(f"{qid} 读取不可用时不应有自动注入记录")
        gaps = []
        if gold - actual:
            gaps.append(f"漏写 {sorted(gold - actual)}")
        if actual - gold:
            gaps.append(f"误写 {sorted(actual - gold)}")
        if not ready:
            missing += 1
            gaps.append("读取前置失败")
        if not available:
            unavailable += 1
            gaps.append("读取不可用")
        if ready and available:
            exact += injected == expected
            if expected:
                positive += 1
                hit += expected <= injected
                extra += bool(injected - expected)
            else:
                negative += 1
                false_hit += bool(injected)
            if expected - selected:
                gaps.append(f"未入选 {sorted(expected - selected)}")
            if (expected & selected) - injected:
                gaps.append(f"入选后丢失 {sorted((expected & selected) - injected)}")
        if injected - expected:
            gaps.append(f"多取 {sorted(injected - expected)}")
        for field in reviews:
            if run.get(field) is not None:
                reviews[field].append(flag(run, field))
        passed[qid] = not gaps
        if gaps:
            print(qid, "；".join(gaps))

    def ratio(a, b):
        return f"{a}/{b}" if b else "未测"

    print("写入准确率", ratio(correct, written), "写入召回率", ratio(correct, wanted))
    print("前置失败", missing, "读取不可用", unavailable, "计划题数", len(rows))
    print("有效读取中 目标读齐", ratio(hit, positive), "相关多取", ratio(extra, positive),
          "无关误取", ratio(false_hit, negative), "集合完全匹配", ratio(exact, positive + negative))
    for field, values in reviews.items():
        print(field, ratio(sum(values), len(values)), "复核覆盖", ratio(len(values), len(rows)))
        print(field, "未通过", [row["id"] for row in rows if row[arm].get(field) is False])
    return passed


def compare(rows):
    ids = [row["id"] for row in rows]
    if not ids or any(not isinstance(i, str) or not i.strip() for i in ids) or len(ids) != len(set(ids)):
        raise ValueError("题集为空或题号无效、重复")
    results = []
    for arm in ("before", "after"):
        print("---", arm)
        results.append(score(rows, arm))
    old, new = results
    print("仅看写入与自动注入")
    for name, pair in [("新增通过", (False, True)), ("退化", (True, False)), ("持续失败", (False, False))]:
        print(name, [i for i in ids if (old[i], new[i]) == pair])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    args = parser.parse_args()
    try:
        with args.input.open(encoding="utf-8") as stream:
            compare([json.loads(line) for line in stream if line.strip()])
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        parser.error(str(error))
