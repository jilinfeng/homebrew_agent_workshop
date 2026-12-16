"""Read pinned Terminal-Bench 2.0 fixture constants as data, never import upstream code."""
import ast
import datetime
import hashlib
import json
import random
import sys
from pathlib import Path


def arrays(file, digest):
    raw = (Path(sys.argv[1]) / file).read_bytes()
    if hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError(f"Unexpected fixture {file}")
    return {n.targets[0].id: ast.literal_eval(n.value) for n in ast.parse(raw).body
            if isinstance(n, ast.Assign) and isinstance(n.value, ast.List)
            and n.targets[0].id != "severities"}


def generate():
    a = arrays("log_generator_deterministic.py", "beb6eff59979e9aa0be63ce8a0f1b0df1178f92871f04ba9f76fa70cf8beb81c")
    expected = arrays("test_outputs.py", "2fc06a6ce1944ad82f84fb437395fa75ed8c0eadd385b92e375c27e5bc9cb2b4")
    inputs = {}
    for days in range(41):
        date = datetime.date(2025, 8, 12) - datetime.timedelta(days=days)
        for i, source in enumerate(a["sources"]):
            r = random.Random(int(date.strftime("%Y%m%d")) + i)
            lines = []
            for _ in range(r.randint(200, 1000)):
                level = r.choices(["INFO", "WARNING", "ERROR", "DEBUG"], [.6, .2, .15, .05])[0]
                template = r.choice(a[level.lower() + "_messages"])
                fields = ["users", "services", "files", 5000, "exceptions", "emails", "functions", 10, "queries"]
                values = [r.choice(a[k]) if isinstance(k, str) else r.randint(1, k) for k in fields]
                message = template.format(**dict(zip("user service file n exception email func args query".split(), values)))
                time = ":".join(f"{r.randint(0, hi):02d}" for hi in (23, 59, 59))
                lines.append(f"{date} {time} [{level}] {message}\n")
            inputs[f"logs/{date}_{source}.log"] = "".join(lines)
    json.dump({"inputs": inputs, "rows": expected["EXPECTED_ROWS"]}, sys.stdout)


if __name__ == "__main__":
    generate()
