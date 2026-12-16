"""Offline only. Validate local, operator-provisioned inputs without sending requests."""

import argparse
import hashlib
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / "scripts/w7"))
from report import export
from verify import ARCHIVES, INPUT, load_inputs, open_verified


def read(path):
    return path.read_text(encoding="utf-8")


def load(path):
    return json.loads(read(path))


def require(ok, label):
    if not ok:
        raise ValueError(label)


def digest(value):
    return hashlib.sha256(
        json.dumps(
            value, ensure_ascii=False, sort_keys=True, separators=(",", ":")
        ).encode()
    ).hexdigest()


def memory(folder, catalog):
    cases = [load(folder / f"qf-memory-{i:02}.json") for i in range(1, 13)]
    require(
        all(c["id"] == f"qf-memory-{i:02}" for i, c in enumerate(cases, 1)), "case ids"
    )
    require(
        digest([s["sessions"] for s in cases]) == catalog["questions"],
        "memory questions",
    )
    require(
        digest([[s["expectations"], s["scoring"]] for s in cases]) == catalog["rubric"],
        "memory rubric",
    )
    return cases


def knowledge(catalog):
    with open_verified(ARCHIVES / "W7-GLM.zip") as archive:
        _, questions, _ = load_inputs(archive)
    require(digest([q[1] for q in questions]) == catalog["questions"], "Vue questions")
    require(
        hashlib.sha256((INPUT / "anchors.txt").read_bytes()).hexdigest()
        == catalog["anchors"],
        "Vue anchors",
    )
    sources = load(INPUT / "sources.json")
    require(
        digest(sorted([[k + ".md", v["sha"]] for k, v in sources.items()]))
        == catalog["corpusContent"],
        "Vue corpus",
    )


def preflight(name, catalog):
    for tool, args in [
        (
            "node",
            [
                "-e",
                'require.resolve("pg");require.resolve("next");const [v,m]=process.versions.node.split(".").map(Number);if(v<22||v===22&&m<22)process.exit(1)',
            ],
        ),
        ("docker", ["info", "--format", "{{.ServerVersion}}"]),
        ("git", ["rev-parse", "HEAD"]),
    ]:
        subprocess.run([tool, *args], check=True, cwd=ROOT, stdout=subprocess.DEVNULL)
    require(sys.version_info >= (3, 11), "Python 3.11+ required")
    if name == "memory":
        memory(ROOT / "eval/cases", catalog)
        for file, sha in load(HERE / "assets.json").items():
            with (ROOT / ".w7-runs" / file).open("rb") as f:
                require(hashlib.file_digest(f, "sha256").hexdigest() == sha, file)
        subprocess.run(
            [
                ROOT / ".w7-runs/p75/env/bin/python",
                "-I",
                "-c",
                "import onnxruntime,tokenizers,numpy",
            ],
            check=True,
        )
    elif name == "agent":
        require(hashlib.sha256((ROOT / "scripts/w8/cases.mjs").read_bytes()).hexdigest() == catalog["rubric"], "agent scoring")
        require((ROOT / ".next/BUILD_ID").is_file(), "build web first")
        for image in ["postgres:17.12-bookworm", "node:22.22.0-bookworm-slim"]:
            subprocess.run(["docker", "image", "inspect", image], check=True, stdout=subprocess.DEVNULL)
    else:
        knowledge(catalog)
    credential = "deepseek-key.md" if name in ("memory","agent") else "glm-key.md"
    require(bool(read(ROOT / "keys" / credential).strip()), "missing credential")
    return dict(
        **catalog,
        version=load(ROOT / "package.json")["version"],
        revision=subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True
        ).strip(),
        dirty=bool(subprocess.check_output(["git", "status", "--porcelain"], cwd=ROOT)),
        credential="present-only",
        networkCalls=0,
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("suite", choices=["memory", "knowledge","agent"])
    parser.add_argument("--replay", type=Path, help="local receipt directory")
    args = parser.parse_args()
    name = args.suite
    catalog = load(ROOT / "src/admin/evaluation-catalog.json")[name]
    if not args.replay:
        result = preflight(name, catalog)
    elif name == "agent":
        raise ValueError("Use scripts/w8/report.mjs for replay")
    elif name == "memory":
        from replay_memory import score

        folder = args.replay.resolve()
        result = score(folder, memory(folder, catalog), catalog)
    else:
        knowledge(catalog)
        data = export(args.replay, "B", [f"{i:02}" for i in range(1, 41)])
        require(
            data["model"] == catalog["model"]
            and data["questions"] == catalog["questions"]
            and data["anchors"] == catalog["anchors"],
            "unexpected knowledge receipt",
        )
        require(
            "corpusContent" not in data
            or data["corpusContent"] == catalog["corpusContent"],
            "unexpected corpus",
        )
        result = data
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    if not __debug__:
        sys.exit("Optimized Python is unsupported")
    try:
        main()
    except (
        ValueError,
        KeyError,
        AssertionError,
        OSError,
        subprocess.CalledProcessError,
    ) as error:
        sys.exit(
            f"Evaluation check failed: {type(error).__name__} ({getattr(error, 'filename', None) or (str(error) if type(error) is ValueError else 'check inputs and tools')})"
        )
