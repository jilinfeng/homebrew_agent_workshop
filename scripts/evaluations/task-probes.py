"""Offline probes. Run in the isolated replay container, with public inputs only."""
import csv
import errno
import json
import re
import subprocess
import sys
import time
from pathlib import Path

root = Path("/inputs")
out = Path("/candidate")


class Mismatch(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Mismatch(reason)


def image():
    # The supplied image prints the complete hex encoding of a SHA-256 digest.
    value = (out / "output.txt").read_text().strip()
    require(re.fullmatch(r"bee26a[0-9a-f]{58}", value), "digest_format")


def merger():
    import pyarrow.parquet as pq
    import pyarrow as pa
    source = root / "data"
    with (source / "source_b/users.csv").open() as f:
        b = list(csv.DictReader(f))
    a = json.loads((source / "source_a/users.json").read_text())
    c = pq.read_table(source / "source_c/users.parquet").to_pylist()
    expected = {}
    for row in c + b + a:
        def field(*names):
            return next(row[name] for name in names if name in row)
        expected[int(field("id", "user_id", "userId"))] = (
            field("full_name", "name", "userName"), field("email", "email_address"),
            str(field("registration_date", "created_at", "joined"))[:10])
    try:
        rows = pq.read_table(out / "merged_users.parquet").to_pylist()
    except (OSError, pa.ArrowInvalid):
        raise Mismatch("unreadable_parquet")
    require(len(rows) == len(expected), "row_count")
    require({r.get("user_id"): (r.get("name"), r.get("email"), r.get("created_date"))
             for r in rows} == expected, "priority_merge")


def scheduler():
    sys.path.insert(0, str(root / "task_file/scripts"))
    from cost_model import CostModel
    model = CostModel(64)
    shapes = set()
    for i, bounds in enumerate([(3e11, .055, 2.1e6, 2.7e8), (4.8e10, .15, 2.1e5, 3.2e7)], 1):
        inputs = root / f"task_file/input_data/requests_bucket_{i}.jsonl"
        requests = {r["request_id"]: r for r in map(json.loads, inputs.read_text().splitlines())}
        plan = list(map(json.loads, (out / f"task_file/output_data/plan_b{i}.jsonl").read_text().splitlines()))
        require(len(plan) == len(requests) and {r.get("request_id") for r in plan} == requests.keys(),
                "coverage")
        batches = {}
        for item in plan:
            shape = item["shape"]
            seq = shape["seq_align"]
            require(seq % 64 == 0 and seq >= requests[item["request_id"]]["prompt_len"]
                    and shape["heads_align"] == 32 and shape["hidden_align"] == 4096, "alignment")
            require(batches.setdefault(item["batch_id"], seq) == seq, "mixed_batch")
            shapes.add(seq)
        metrics = model.plan_metrics(requests, plan)
        for key, bound in zip(["cost", "pad_ratio", "p95_latency_ms", "sequential_timecost"], bounds):
            require(metrics[key] < bound, f"bucket{i}_{key}")
    require(len(shapes) <= 8, "shape_limit")


def scheme():
    # Differential tests against the public interpreter, including self-interpretation.
    def run(program, stdin):
        return subprocess.run([sys.executable, "interp.py", program], input=stdin, cwd=root,
                              text=True, capture_output=True, timeout=6)
    def normalize(text):
        # The archived grader ignores a trailing standalone True.
        return text.strip().removesuffix("\nTrue")

    candidate = "/candidate/eval.scm"
    for program, data in [("calculator.scm", "(+ 7 8)\n"), ("01-factorial.scm", ""),
                          ("04-higher-order.scm", ""), ("09-mutual-recursion.scm", "")]:
        path = "test/" + program
        ref = run(path, data)
        if ref.returncode or not ref.stdout.strip():
            raise RuntimeError("reference failed")
        # Only the calculator example explicitly asks for two interpreter levels.
        for depth in ([1, 2] if program == "calculator.scm" else [1]):
            actual = run(candidate, (candidate + "\n") * (depth - 1) + path + "\n" + data)
            require(not actual.returncode and normalize(actual.stdout) == normalize(ref.stdout),
                    f"depth{depth}_{program}")


def terminal():
    from headless_terminal import HeadlessTerminal
    from base_terminal import BaseTerminal
    require(issubclass(HeadlessTerminal, BaseTerminal), "interface")
    Path("/tmp/.bashrc").write_text("export PROBE_VALUE=ready\n")
    shell = HeadlessTerminal()
    def expect(command, target, expected):
        try:
            shell.send_keystrokes(command + "\n", 0.15)
        except OSError as error:
            if error.errno == errno.EBADF:
                raise Mismatch("shell_closed_descriptor") from error
            raise
        for _ in range(20):
            if Path(target).exists() and Path(target).read_text().strip() == expected:
                return
            time.sleep(.05)
        raise Mismatch("shell_" + target.split("/")[-1])
    expect("echo ok > /tmp/command", "/tmp/command", "ok")
    expect("echo $PROBE_VALUE > /tmp/startup", "/tmp/startup", "ready")
    shell.send_keystrokes("sleep 10\n", .2)
    shell.send_keystrokes("\x03", .2)
    expect("echo ok > /tmp/interrupt", "/tmp/interrupt", "ok")


def eigen():
    import numpy as np
    import importlib.util
    spec = importlib.util.spec_from_file_location("eigen", out / "eigen.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules["eigen"] = module
    spec.loader.exec_module(module)
    solve = module.find_dominant_eigenvalue_and_eigenvector
    from eval import ref_solution
    rng = np.random.default_rng(17)
    for n in range(2, 11):
        for _ in range(12):
            a = rng.normal(size=(n, n))
            val, v = solve(a.copy())
            require(not np.allclose(v, 0) and np.allclose(a @ v, val * np.asarray(v))
                    and np.isclose(abs(val), abs(ref_solution(a)[0])), "eigenpair")
    # Report timing separately; it is machine-dependent.
    import statistics
    for n in range(2, 11):
        samples = rng.normal(size=(101, n, n))
        ratios = []
        for _ in range(3):
            times = []
            for fn in [solve, ref_solution]:
                durations = []
                for a in samples.copy():
                    start = time.perf_counter_ns()
                    fn(a)
                    durations.append(time.perf_counter_ns() - start)
                times.append(statistics.median(durations))
            ratios.append(times[0] / times[1])
        if min(ratios) > 1.05:
            return "timing_warning"


def university():
    import rdflib
    graph = rdflib.Graph().parse(root / "university_graph.ttl", format="turtle")
    uni = rdflib.Namespace("http://university.org/ontology/")
    eu = set("AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE".split())
    # The EU and enrollment requirements may be met in different departments.
    # Add a boundary case to a private in-memory graph, never edit the dataset.
    from rdflib import Literal, RDF, XSD
    for dept, college, country in [(uni.D1, uni.U1, "FR"), (uni.D2, uni.U2, "US")]:
        graph.add((dept, RDF.type, uni.Department))
        graph.add((dept, uni.belongsTo, college))
        graph.add((college, RDF.type, uni.University))
        graph.add((college, uni.locatedInCountry, Literal(country)))
        graph.add((uni.Probe, uni.worksIn, dept))
    graph.add((uni.Probe, RDF.type, uni.Person))
    graph.add((uni.Probe, uni.role, Literal("Professor of History")))
    graph.add((uni.Probe, uni.hasName, Literal("Probe Person")))
    graph.add((uni.CourseProbe, RDF.type, uni.Course))
    graph.add((uni.CourseProbe, uni.isTaughtIn, uni.D2))
    for i in range(11):
        student = uni["ProbeStudent" + str(i)]
        graph.add((student, RDF.type, uni.Person))
        graph.add((student, uni.role, Literal("Student")))
        graph.add((student, uni.isEnrolledIn, uni.CourseProbe))
        graph.add((student, uni.hasEnrollmentDate, Literal("2024-01-01", datatype=XSD.date)))
    today = "2025-08-16"
    students = {}
    for student, course in graph.subject_objects(uni.isEnrolledIn):
        start = graph.value(student, uni.hasEnrollmentDate)
        end = graph.value(student, uni.hasGraduationDate)
        if (not start or str(start) <= today) and (not end or str(end) > today):
            for dept in graph.objects(course, uni.isTaughtIn):
                students.setdefault(dept, set()).add(student)
    expected = set()
    for person, role in graph.subject_objects(uni.role):
        if not str(role).startswith("Professor "):
            continue
        depts = set(graph.objects(person, uni.worksIn))
        countries = {str(graph.value(u, uni.locatedInCountry)) for d in depts
                     for u in graph.objects(d, uni.belongsTo)}
        if countries & eu and any(len(students.get(d, ())) > 10 for d in depts):
            expected.add((str(graph.value(person, uni.hasName)), tuple(sorted(countries))))
    rows = graph.query((out / "solution.sparql").read_text())
    actual = {(str(r[0]), tuple(sorted(x.strip() for x in str(r[1]).split(",")))) for r in rows}
    require(actual == expected, "professor_country_sets")


checks = {"code-from-image": image, "headless-terminal": terminal,
          "schemelike-metacircular-eval": scheme, "largest-eigenval": eigen,
          "multi-source-data-merger": merger, "llm-inference-batching-scheduler": scheduler,
          "sparql-university": university}
if __name__ == "__main__":
    if not Path("/.dockerenv").exists():
        raise SystemExit("Use task-replay.py")
    sys.path.extend([str(root), str(out)])
    try:
        result = checks[sys.argv[1]]() or "no_mismatch"
    except Mismatch as exc:
        result = str(exc)
    print("PROBE=" + result)
