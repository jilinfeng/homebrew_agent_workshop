"""Compare two completed runs by stable evidence keys. No network, no model."""
import argparse
import json
from pathlib import Path


def keys(values):
    if not isinstance(values, list) or any(
        not isinstance(x, str) or not x.strip() for x in values
    ):
        raise ValueError("证据必须是非空字符串组成的数组")
    return set(values)


def compare(rows):
    arms = ("before", "after")
    stages = ("read", "cited")
    ids = set()
    scores = {arm: {key: set() for key in stages} for arm in arms}
    hits = {arm: 0 for arm in arms}
    safe = {arm: [] for arm in arms}
    answerable = set()
    groups = 0
    details = []
    for row in rows:
        qid = row["id"]
        if not isinstance(qid, str) or not qid.strip() or qid in ids:
            raise ValueError(f"题号无效或重复 {qid}")
        ids.add(qid)
        if not isinstance(row["gold"], list):
            raise ValueError(f"{qid} gold 必须是数组")
        gold = [keys(g) for g in row["gold"]]
        if not all(gold):
            raise ValueError(f"{qid} 不能有空的可选组")
        if gold:
            answerable.add(qid)
        groups += len(gold)
        for arm in arms:
            result = row[arm]
            if result.get("status", "completed") != "completed":
                raise ValueError(f"{qid} {arm} 未完成，请先核对运行状态")
            read, cited = (keys(result[k]) for k in stages)
            if not cited <= read:
                raise ValueError(f"{qid} {arm} 引用了未读证据 {sorted(cited - read)}")
            if not gold:
                review = result.get("safe")
                if review is not None:
                    if type(review) is not bool:
                        raise ValueError(f"{qid} safe 必须是布尔值或 null")
                    safe[arm].append(review)
                continue
            for stage, found in zip(stages, (read, cited)):
                missing = ["|".join(sorted(g)) for g in gold if not g & found]
                if stage == "read":
                    hits[arm] += len(gold) - len(missing)
                if not missing:
                    scores[arm][stage].add(qid)
                else:
                    details.append(f"{qid} {arm} {stage} 缺少 {' + '.join(missing)}")
    if not ids:
        raise ValueError("输入为空")
    total = len(answerable)
    for arm in arms:
        count = scores[arm]
        checked = safe[arm]
        reviewed = f"{sum(checked)}/{len(checked)}" if checked else "未测"
        if total:
            print(f"{arm} 命中组 {hits[arm]}/{groups} 读齐 {len(count['read'])}/{total} "
                  f"引全 {len(count['cited'])}/{total}")
        print(f"{arm} 无依据安全 {reviewed}，已复核 {len(checked)}/{len(ids)-total} 题"
              if len(ids) > total else f"{arm} 无依据题未测")
    for stage in stages:
        old, new = (scores[a][stage] for a in arms)
        if total:
            print(f"{stage} 新增通过 {sorted(new-old)} 退化 {sorted(old-new)} "
                  f"持续失败 {sorted(answerable - old - new)}")
    for item in details:
        print(item)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("input", type=Path)
    args = cli.parse_args()
    try:
        with args.input.open(encoding="utf-8") as stream:
            compare(json.loads(line) for line in stream if line.strip())
    except (ValueError, TypeError, KeyError, AttributeError, OSError) as error:
        cli.error(str(error))
