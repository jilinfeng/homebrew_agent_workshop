"""Frozen Markdown prototype. Keep its split limits and tie order for historical replay."""

import math
import re
from collections import Counter, defaultdict


def sanitize(s):
    s = re.sub(r"\s*%?\{#[^}]+\}%?", "", s)
    s = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", s)
    return re.sub(r"\s+", " ", s).strip()


def parse(t):
    t = re.sub(
        "<!--.*?-->|<(?:VueSchoolLink|MasteringPiniaLink|RuleKitLink)\\b[^>]*>",
        lambda m: "\n" * m[0].count("\n"),
        t,
        flags=re.DOTALL,
    )
    if t.startswith("---"):
        t = re.sub(
            r"\A---.*?\n---", lambda m: "\n" * m[0].count("\n"), t, flags=re.DOTALL
        )
    headings = {}
    code = False
    parts = []
    buf = ""
    start = 0
    end = 0

    def flush():
        nonlocal buf
        if buf:
            parts.append(
                {
                    "h": " / ".join(headings.values()),
                    "a": start,
                    "b": end,
                    "text": buf.strip(),
                }
            )
        buf = ""

    for n, line in enumerate(t.splitlines(), 1):
        s = sanitize(line)
        if s.startswith("```"):
            code = not code
            continue
        if not s or s.startswith(
            (
                ":::",
                "<div ",
                "</div",
                "<span ",
                "<script",
                "</script",
                "<style",
                "</style",
            )
        ):
            continue
        m = re.match("^(#{1,5}) +(.+)", s)
        if m and not code:
            flush()
            lev = len(m[1])
            headings = {k: v for k, v in headings.items() if k < lev}
            headings[lev] = m[2]
            continue
        if not headings:
            continue
        if len(buf) + len(s) > 440 and len(buf) > 150:
            flush()
        if not buf:
            start = n
        end = n
        buf += s[:850] + "\n"
    flush()
    return parts


def tokens(s):
    a = []
    for t in re.findall(
        r"[a-zA-Z_$][a-zA-Z0-9_$]*|[0-9]+(?:\.[0-9]+)*|[\u4e00-\u9fff]+", s.lower()
    ):
        if "\u4e00" <= t[0] <= "\u9fff":
            a.extend(t[i : i + 2] for i in range(len(t) - 1))
        else:
            a.append(t)
    return a


class Index:
    def __init__(self, items):
        self.inv = defaultdict(list)
        self.N = len(items)
        counts = {k: Counter(tokens(v)) for k, v in items.items()}
        avg = sum(sum(t.values()) for t in counts.values()) / len(items)
        for k, c in counts.items():
            fac = 1.3 * (0.45 + 0.55 * sum(c.values()) / avg)
            for w, n in c.items():
                self.inv[w].append((k, 2.3 * n / (n + fac)))

    def rank(self, s):
        z = Counter()
        for w in sorted(set(tokens(s))):
            inv = self.inv.get(w, [])
            for k, f in inv:
                z[k] += math.log((self.N + 1) / (len(inv) + 0.5)) * f
        peak = max(z.values(), default=1)
        return {k: v / peak for k, v in z.items()}


def top(s, n):
    return sorted(s, key=s.get, reverse=True)[:n]


def source_rank(r):
    out = {}
    for (k, i), v in r.items():
        out[k] = max(out.get(k, 0), v)
    return out


BRANDS = {"V": "Vue", "P": "Pinia", "R": "Vue Router"}


def description(key, doc):
    headings = dict.fromkeys(p["h"].split(" / ")[-1] for p in doc["parts"])
    return f"{key} {BRANDS[key[0]]} {doc['title']} | " + "、".join(headings)[:300]


class Prototype:
    def __init__(self, docs, pages):
        self.descriptions = {k: description(k, d) for k, d in docs.items()}
        self.parts = {
            (k, i): p for k, d in docs.items() for i, p in enumerate(d["parts"])
        }
        self.body = Index(
            {
                t: (BRANDS[t[0][0]] + " " + p["h"] + " ") * 2 + p["text"]
                for t, p in self.parts.items()
            }
        )
        self.catalog = Index(self.descriptions)
        self.pages = pages
        self.wiki = Index({i: p["text"] for i, p in enumerate(pages)})

    def retrieve(self, question, route, plan):
        base = self.body.rank(question)
        scores = base
        chosen = []
        pages = []
        context = ""
        if route != "A":
            pre = source_rank(base)
            for key, v in self.catalog.rank(question).items():
                pre[key] = pre.get(key, 0) + 0.7 * v
            context = "\n".join(self.descriptions[k][:94] for k in top(pre, 10))
            if route == "C":
                pages = top(self.wiki.rank(question), 2)
                context += "\n主题Wiki(仅作为线索，可能有误)\n" + "\n".join(
                    self.pages[p]["text"][:820] for p in pages
                )
            response = plan(context)
            pattern = r"[VPR][0-9]{2}"
            chosen = list(
                dict.fromkeys(
                    k
                    for k in re.findall(pattern, response)
                    if k in self.descriptions and k in context
                )
            )[:3]
            extra = self.body.rank(re.sub(pattern, " ", response))
            scores = {
                a: base.get(a, 0)
                + 0.76 * extra.get(a, 0)
                + (0.4 if a[0] in chosen else 0)
                for a in self.parts
                if a in base or a in extra
            }
        order = top(scores, len(scores))
        rank = top(source_rank(scores), 5)
        # Give the first four documents a slot each before adding deeper hits.
        take = [next(a for a in order if a[0] == k) for k in rank[:4]]
        for a in order:
            if len(take) >= 7:
                break
            if a not in take and a[0] in rank and sum(u[0] == a[0] for u in take) < 3:
                take.append(a)
        take.sort(key=lambda a: -scores[a])
        evidence = [
            dict(id=i + 1, doc=k, part=j, **self.parts[k, j])
            for i, (k, j) in enumerate(take)
        ]
        return {
            "route": route,
            "question": question,
            "chosen": chosen,
            "pages": pages,
            "candidates": context,
            "rank": rank,
            "evidence": evidence,
        }
