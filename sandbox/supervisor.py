#!/usr/bin/env python3
"""Run the fixed script registry on a Linux Docker host under a systemd user manager."""

import argparse
import concurrent.futures
import fcntl
import json
import math
import os
import pathlib
import platform
import re
import select
import shutil
import shlex
import signal
import stat
import subprocess
import sys
import tempfile
import time
import uuid
from staging import Staging, StagingFull, ID
from project_storage import ProjectStorage

ROOT = pathlib.Path(__file__).resolve().parent
DOCKER = shutil.which("docker")
PROTOCOL = 3
SCRIPT = "/opt/workbench/text-summary.mjs"
PROBE = "/opt/workbench/verify.mjs"
CHAT = "/opt/workbench/chat.mjs"
TOKEN = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json")
CHAT_TOKEN = re.compile(r"([0-9a-f]{32})\.([0-9a-f]{32})\.json")
CHAT_PROTOCOL = 7
CHAT_MAX = 2 * 1024 * 1024
CHAT_START_SECONDS = 20
RECOVERABLE_LIMITS = ("resourceStorageFull", "resourceSandboxStorageFull", "resourceSandboxInodesFull", "resourcePidsFull")
MAX_SCRIPT_SLOTS = 64
BASE_ENV = {key: os.environ[key] for key in ("PATH", "LANG", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS") if key in os.environ}
BASE_ENV["P3_RUNNER_IMAGE"] = os.environ.get("P3_RUNNER_IMAGE", "agent-workbench-sandbox:p3")
BASE_ENV["P3_SECCOMP"] = str(ROOT / "seccomp-x86_64.json")


def now():
    return time.time_ns() // 1_000_000


def command(args, timeout=5):
    return subprocess.run(args, env=BASE_ENV, capture_output=True, text=True, timeout=timeout, check=False)


def limit_value(limits, key, default, low, high):
    if not isinstance(limits, dict):
        raise ValueError("Expected a resource profile")
    value = limits.get(key, default)
    if type(value) is not int or not low <= value <= high:
        raise ValueError("Invalid resource limit: " + key)
    return value


def storage_value(limits, key):
    if limits.get(key) is None:
        return None
    return limit_value(limits, key, 0, 0, 1099511627776)


def launch_args(token, input_dir, file, args, runtime, baseline=False, outside="/dev/null", output=None, work=None,
                limits=None):
    unit = token + ".service"
    compose = [DOCKER, "compose", "-p", token, "-f", str(ROOT / "compose.yaml")]
    env = {**BASE_ENV, "P3_RUN_INPUT": str(input_dir), "P3_RUN_OUTSIDE": str(outside)}
    if limits is not None:
        env["P3_RUN_CPUS"] = f'{limit_value(limits, "cpuMillis", 1000, 100, 8000) / 1000:.3f}'
        env["P3_RUN_MEMORY"] = f'{limit_value(limits, "memoryMiB", 512 if output else 256, 64, 8192)}m'
        env["P3_RUN_PIDS"] = str(limit_value(limits, "pids", 128 if output else 64, 16, 1024))
    inner = ["--", "/opt/workbench/launch", "/usr/local/bin/node", file]
    if output:
        env["P5_RUN_OUTPUT"] = str(output)
        if work:
            env["P5_RUN_WORK"] = str(work)
        # Private subdirectories on the run's size- and inode-limited filesystem
        # survive releasing a container while its owner reviews a tool call.
        for subdir in ("files", "tmp", "output"):
            (output / subdir).mkdir(mode=0o700, exist_ok=True)
        sandbox_args = ["--bind", "/run-work" if work else "/run-output/files", "/work",
                        "--bind", "/run-output/tmp", "/tmp"]
        if (pathlib.Path(input_dir) / "memory").is_dir():
            sandbox_args += ["--ro-bind", "/input/memory", "/memory"]
        sandbox_args += ["--bind", "/run-output/output", "/output", *inner]
        service = "chat"
    else:
        sandbox_args = [file] if baseline else inner
        service = "baseline" if baseline else "sandbox"
    cleanup = shlex.quote(f"exec {shlex.quote(DOCKER)} rm --force {token} >/dev/null")
    launch = [
        "systemd-run", "--user", "--wait", "--pipe", "--collect", f"--unit={unit}",
        f"--property=RuntimeMaxSec={math.ceil(runtime * 1000)}ms", "--property=TimeoutStopSec=3s",
        "--property=KillMode=control-group", f"--property=ExecStopPost=-/bin/sh -c {cleanup}",
        *[f"--setenv={key}={value}" for key, value in env.items() if key.startswith(("P3_", "P5_"))],
        *compose, "run", "--no-deps", "-T", "--name", token, service, *sandbox_args, *args,
    ]
    return launch


def chat_cgroup(name):
    pid = command([DOCKER, "inspect", "-f", "{{.State.Pid}}", name]).stdout.strip()
    if not pid.isdecimal():
        raise RuntimeError("Missing chat container PID")
    group = pathlib.Path("/proc", pid, "cgroup").read_text().strip().removeprefix("0::/")
    if not re.search(r"/docker[-/]", "/" + group) or ".." in group.split("/"):
        raise RuntimeError("Chat container is not in a Docker cgroup")
    return pathlib.Path("/sys/fs/cgroup") / group


def pressure(group):
    # Bash can be killed while the Node broker stays alive. Docker events
    # alone may not report this before the tool reply reaches us.
    def counter(file, name):
        for line in (group / file).read_text().splitlines():
            key, value = line.split()
            if key == name:
                return int(value)
        return 0
    return counter("memory.events", "oom_kill"), counter("pids.events", "max")


def memory_exceeded(token, since):
    try:
        result = command([DOCKER, "events", "--since", str(since), "--until", str(time.time()),
                          "--filter", "event=oom", "--filter", "container=" + token])
        return result.returncode == 0 and bool(result.stdout.strip())
    except (OSError, subprocess.SubprocessError):
        return False


def sandbox(input_dir, file, *args, baseline=False, outside="/dev/null", observe=None, limits=None, request=None):
    token = "p3-sandbox-" + uuid.uuid4().hex
    unit = token + ".service"
    runtime = 5 if args == ("timeout",) else 12
    if limits is not None:
        runtime = min(runtime, limit_value(limits, "durationMs", 12000, 1, 180000) / 1000)
    launch = launch_args(token, input_dir, file, args, runtime, baseline, outside, limits=limits)
    started = time.time()
    with subprocess.Popen(launch, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          text=True, env=BASE_ENV) as process:
        try:
            if observe:
                observe(token)
            wait_until = time.monotonic() + runtime + 10
            while True:
                remaining = wait_until - time.monotonic()
                if remaining <= 0 or request is not None and not request.exists():
                    raise subprocess.TimeoutExpired(launch, runtime + 10)
                try:
                    stdout, stderr = process.communicate(timeout=min(.25, remaining))
                    break
                except subprocess.TimeoutExpired:
                    continue
            if process.returncode and limits is not None and memory_exceeded(token, started):
                stderr += "\nworkbench:resourceMemoryFull"
            return process.returncode, stdout, stderr
        finally:
            if process.poll() is None:
                try:
                    command(["systemctl", "--user", "stop", unit], timeout=8)
                except (OSError, subprocess.SubprocessError) as error:
                    print(f"sandbox-script-stop-error {unit}: {error}", flush=True)
                process.kill()
                process.communicate()


def verify():
    if platform.system() != "Linux" or platform.machine() != "x86_64" or os.getuid() != 1000 or not DOCKER:
        raise RuntimeError("The sandbox requires the verified Linux x86_64 Docker host and UID 1000")
    if not pathlib.Path("/sys/fs/cgroup/cgroup.controllers").is_file():
        raise RuntimeError("The sandbox requires cgroup v2")
    image = command([DOCKER, "image", "inspect", "--format", "{{.Id}}", BASE_ENV["P3_RUNNER_IMAGE"]])
    if image.returncode or not re.fullmatch(r"sha256:[0-9a-f]{64}", image.stdout.strip()):
        raise RuntimeError("Build the pinned local sandbox image first")
    BASE_ENV["P3_RUNNER_IMAGE"] = image.stdout.strip()
    with tempfile.TemporaryDirectory(prefix="p3-check-") as stage:
        stage = pathlib.Path(stage)
        input_dir, outside = stage / "input", stage / "outside"
        input_dir.mkdir()
        outside.mkdir()
        (input_dir / "text.txt").write_text("隔离检查\n")
        (outside / "marker.txt").write_text("outside-only")
        (input_dir / "escape").symlink_to("/outside/marker.txt")
        result, stdout, stderr = sandbox(input_dir, PROBE, outside=outside)
        if result != 0 or stdout.strip() != "isolation-ok":
            raise RuntimeError(f"Isolation probe failed ({result}): {(stderr or stdout)[-1200:]}")
        if (input_dir / "text.txt").read_text() != "隔离检查\n" or (outside / "marker.txt").read_text() != "outside-only":
            raise RuntimeError("Isolation probe changed read-only data")

        result, stdout, stderr = sandbox(input_dir, SCRIPT)
        if result != 0 or "Text summary" not in script_artifacts(stdout)[0]["content"]:
            raise RuntimeError("Sandbox artifact publication failed: " + stderr[-800:])

        observed = {}

        def observe(name):
            for _ in range(20):
                top = command([DOCKER, "top", name, "-eo", "pid,comm"])
                names = {line.split()[-1] for line in top.stdout.splitlines()}
                if top.returncode == 0 and {"node", "sleep"} <= names:
                    observed["name"] = name
                    observed["pids"] = [line.split()[0] for line in top.stdout.splitlines()[1:]]
                    settings = command([DOCKER, "inspect", "--format", "{{.HostConfig.NetworkMode}} {{.State.Pid}}", name])
                    network, init_pid = settings.stdout.strip().split()
                    cgroup = (pathlib.Path("/proc") / init_pid / "cgroup").read_text().strip().split("::", 1)[1]
                    if network != "none" or not re.search(r"/docker[-/]", cgroup):
                        raise RuntimeError("Network or Docker cgroup isolation is absent")
                    observed["cgroup"] = pathlib.Path("/sys/fs/cgroup") / cgroup.lstrip("/")
                    return
                time.sleep(.15)
            raise RuntimeError("Timeout probe did not start both processes")

        result, stdout, stderr = sandbox(input_dir, PROBE, "timeout", outside=outside, observe=observe)
        if result == 0 or "child-started" not in stdout or "timeout" not in stderr:
            raise RuntimeError("Expected a systemd timeout and a started child: " + stderr[-800:])
        if command([DOCKER, "inspect", observed["name"]]).returncode == 0 or any(
            (pathlib.Path("/proc") / pid).exists() for pid in observed["pids"]
        ):
            raise RuntimeError("Processes survived the sandbox timeout")
        events = observed["cgroup"] / "cgroup.events"
        if events.exists() and "populated 0" not in events.read_text():
            raise RuntimeError("Container cgroup is populated after timeout")
    print("sandbox-ready input=read-only output=tmpfs outside=blocked network=none timeout=clean", flush=True)


def put(path, message):
    temporary = path.with_name("." + uuid.uuid4().hex)
    try:
        with temporary.open("x") as stream:
            json.dump(message, stream, separators=(",", ":"))
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def respond(request, response, answer):
    for delay in (0, .15):
        if delay:
            time.sleep(delay)
        try:
            if request.exists():
                put(response, answer)
            return
        except OSError as error:
            print(f"sandbox-response-error {response.name}: {error}", flush=True)
    # The dispatcher can still report failure without repeating the operation.


def read(path, limit=420000):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
            raise ValueError("Invalid request file")
        return json.loads(stream.read(limit + 1))


def script_artifacts(stdout):
    if len(stdout.encode()) > 2 * 1024 * 1024:
        raise ValueError("Script publication exceeds the output limit")
    files = json.loads(stdout)["artifacts"]
    if not isinstance(files, list) or not 1 <= len(files) <= 8:
        raise ValueError("Invalid script publication")
    for file in files:
        if not (isinstance(file["name"], str) and len(file["name"]) <= 120
                and isinstance(file["content"], str) and 0 < len(file["content"].encode()) <= 256 * 1024):
            raise ValueError("Invalid script artifact")
    if sum(len(file["content"].encode()) for file in files) > 256 * 1024:
        raise ValueError("Script artifacts exceed the output limit")
    return files


def handle(request, response):
    answer = {"status": "failed"}
    try:
        data = read(request)
        text = data["text"]
        if data["protocol"] != PROTOCOL or data["script"] != "text-summary" or not isinstance(text, str) or len(
            text.encode()
        ) > 65536:
            return
        if not isinstance(data["expiresAt"], int) or not now() < data["expiresAt"] <= now() + 45000:
            return
        with tempfile.TemporaryDirectory(prefix="p3-run-") as stage:
            input_dir = pathlib.Path(stage)
            (input_dir / "text.txt").write_text(text, encoding="utf-8", newline="")
            remaining = data["deadline"] - now()
            if remaining <= 0:
                answer["status"] = "timeout"
                return
            limits = {**data["limits"], "durationMs": remaining}
            result, stdout, stderr = sandbox(input_dir, SCRIPT, limits=limits, request=request)
            if 0 <= result <= 255:
                answer["exitCode"] = result
            if result == 0:
                answer.update(status="ok", artifacts=script_artifacts(stdout))
            elif "Finished with result: timeout" in stderr:
                answer["status"] = "timeout"
            elif "workbench:resourceMemoryFull" in stderr:
                answer["status"] = "resourceMemoryFull"
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        pass
    finally:
        respond(request, response, answer)


def expired(path, max_age=90000):
    try:
        return now() - path.stat().st_mtime * 1000 > max_age
    except FileNotFoundError:
        return False


def finish_jobs(jobs):
    for key, job in list(jobs.items()):
        if job.done():
            del jobs[key]
            try:
                job.result()
            except Exception as error:  # noqa: BLE001 - isolate each failed future
                print(f"sandbox-job-error {key}: {type(error).__name__}: {error}", flush=True)


def pending_requests(spool, pattern, prefix=""):
    max_age = 320000 if prefix == "chat-" else 90000
    requests, responses = spool / (prefix + "requests"), spool / (prefix + "responses")
    try:
        for directory in (requests, responses):
            if not directory.exists():
                directory.mkdir(mode=0o700, exist_ok=True)
        for response in responses.iterdir():
            if pattern.fullmatch(response.name) and expired(response):
                response.unlink(missing_ok=True)
        for request in sorted(requests.iterdir()):
            source = request.with_suffix(".json" if request.suffix == ".cancel" else "")
            if request.suffix in (".claimed", ".tmp", ".cancel") and pattern.fullmatch(source.name):
                orphan = expired(request, max_age) if request.suffix == ".tmp" else not source.exists()
                if orphan:
                    request.unlink(missing_ok=True)
                continue
            token = pattern.fullmatch(request.name)
            if not token:
                continue
            if expired(request, max_age):
                request.unlink(missing_ok=True)
            else:
                yield token, request, responses / request.name
    except OSError as error:
        print(f"sandbox-spool-error {requests}: {error}", flush=True)


def claim_request(request, response, failure):
    # Only the dispatcher holding supervisor.lock calls this, with no active job
    # for this token. Never run an effect again after a lost response or restart.
    claim = request.with_suffix(".json.claimed")
    try:
        if response.exists():
            return False
        try:
            claim.touch(mode=0o600, exist_ok=False)
        except FileExistsError:
            put(response, {"status": failure})
            return False
        return True
    except OSError as error:
        print(f"sandbox-claim-error {request.name}: {error}", flush=True)
        return False


def chat_name(run):
    return "p5-chat-" + run


def stop_chat(run, session):
    name = chat_name(run)
    command(["systemctl", "--user", "stop", name + ".service"], timeout=8)
    command([DOCKER, "rm", "--force", name], timeout=8)
    remaining = command([DOCKER, "ps", "-aq", "--filter", "name=^/" + name + "$"], timeout=5)
    if remaining.returncode or remaining.stdout.strip():
        raise RuntimeError("Could not confirm sandbox removal")
    if session:
        process, directory, project, *_ = session
        if process.poll() is None:
            process.kill()
        process.wait(timeout=2)
        process.stdin.close()
        process.stdout.close()
        directory.cleanup()
        if project:
            project.close()


def retire_chat(run, sessions, closed):
    # A failed stop leaves the session quarantined until close or a later sweep.
    closed[run] = now()
    try:
        stop_chat(run, sessions.get(run))
        sessions.pop(run, None)
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"sandbox-stop-error {run}: {error}", flush=True)


def project_storage(staging, workspace, run, work=None):
    folder, _, _ = staging.locations(workspace, run)
    root = os.environ.get("P5_WORKSPACE_HOST_ROOT")
    promotion = pathlib.Path(root) / ".quota-promotions" / workspace / run if root and pathlib.Path(root).is_absolute() else None
    return ProjectStorage(work, folder / (run + ".work-image"), folder / (run + ".work"), promotion)


def send_chat(process, request, payload, deadline):
    # Large imports exceed the pipe buffer. A stalled broker must not pin
    # a supervisor thread or the project storage lock past cancellation.
    pending = memoryview(json.dumps(payload, separators=(",", ":")).encode() + b"\n")
    fd = process.stdin.fileno()
    os.set_blocking(fd, False)
    while pending:
        if not request.exists() or request.with_suffix(".cancel").exists():
            raise WriteStopped("cancelled")
        remaining = deadline - now()
        if remaining <= 0:
            raise TimeoutError("Sandbox input timed out")
        if not select.select([], [fd], [], min(.1, remaining / 1000))[1]:
            continue
        try:
            pending = pending[os.write(fd, pending):]
        except BlockingIOError:
            continue


class WriteStopped(RuntimeError):
    pass


def chat_reply(process, request, seconds, check_write=None):
    deadline = time.monotonic() + seconds
    received = bytearray()
    while time.monotonic() < deadline:
        if check_write:
            check_write()
        elif not request.exists() or request.with_suffix(".cancel").exists():
            break
        if not select.select([process.stdout], [], [], .15)[0]:
            continue
        block = os.read(process.stdout.fileno(), 65536)
        if not block:
            break
        received.extend(block)
        if len(received) > CHAT_MAX:
            break
        if received.endswith(b"\n"):
            result = json.loads(received)
            if isinstance(result, dict):
                return result
            break
    if check_write:
        check_write()
    raise RuntimeError("Sandbox exchange did not complete")


def prepare_memory(input_dir, payload):
    # input_dir is a fresh per-run directory, never a path supplied by the agent.
    groups = payload.get("memories")
    if groups is None:
        return
    if not isinstance(groups, dict) or len(json.dumps(groups, ensure_ascii=False).encode()) > 512 * 1024:
        raise ValueError("Invalid memory snapshot")
    for scope, entries in groups.items():
        if scope not in ("personal", "project") or (scope == "project" and not payload.get("project")):
            raise ValueError("Invalid memory scope")
        if not isinstance(entries, dict) or len(entries) > 6:
            raise ValueError("Invalid memory entries")
        root = pathlib.Path(input_dir) / "memory" / scope
        (root / "entries").mkdir(parents=True, mode=0o700)
        lines = ["# Memory", ""]
        for uid, content in entries.items():
            if not ID.fullmatch(uid) or not isinstance(content, str) or len(content.encode()) > 20 * 1024:
                raise ValueError("Invalid memory file")
            (root / "entries" / (uid + ".md")).write_text(content, encoding="utf-8")
            title = content.split("\n", 1)[0].strip("# ").replace("[", "").replace("]", "")
            lines.append(f"- [{title}](entries/{uid}.md)")
        (root / "MEMORY.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


def work_location(payload):
    project = payload.get("project")
    if project is None:
        return None
    root = os.environ.get("P5_WORKSPACE_HOST_ROOT")
    if not root or not pathlib.Path(root).is_absolute():
        raise ValueError("Expected a host workspace volume")
    workspace, session = (payload.get(key) for key in ("workspace", "session"))
    if not all(isinstance(value, str) and ID.fullmatch(value) for value in (workspace, project, session)):
        raise ValueError("Invalid sandbox project identity")
    directory = pathlib.Path(root) / "projects" / workspace / project
    if payload.get("git") is True:
        directory = directory / "worktrees" / session
    directory /= "files"
    if payload.get("workDir", "") != "":
        raise ValueError("Only the project root can be mounted")
    # ProjectStorage.prepare checks the tree for unsafe links before copying it.
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    os.close(fd)
    return directory


def handle_chat(run, request, response, sessions, closed, staging):
    answer = {"status": "unavailable"}
    operation = "request"
    run_deadline = None
    started = None
    try:
        try:
            data = read(request, CHAT_MAX)
        except FileNotFoundError:
            return
        operation = data["operation"]
        max_wait = 310000 if operation == "bash" else 25000
        if data["protocol"] != CHAT_PROTOCOL or not now() < data["expiresAt"] <= now() + max_wait:
            return
        run_id = str(uuid.UUID(hex=run))
        if operation == "cleanup":
            payload = data["payload"]
            if run in sessions:
                return
            stop_chat(run, None)
            project_storage(staging, payload["workspace"], run_id).close()
            staging.discard(payload["workspace"], run_id)
            answer = {"status": "cleaned"}
            return
        if operation == "close":
            closed[run] = now()
            stop_chat(run, sessions.get(run))
            sessions.pop(run, None)
            answer = {"status": "closed"}
            return
        if operation == "resume" and run not in sessions:
            closed.pop(run, None)
        if run in closed:
            return
        if operation in ("start", "resume"):
            if run not in sessions:
                payload = data["payload"]
                limits = payload["limits"]
                active = limit_value(limits, "concurrency", 1, 1, 32)
                bash_ms = limit_value(limits, "bashSeconds", 30, 1, 300) * 1000
                run_deadline = now() + limit_value(limits, "durationMs", 300000, 1, 900000)
                output = staging.prepare(payload["workspace"], run_id, retained=active + 2,
                                         mib=limit_value(limits, "tmpMiB", 128, 4, 512),
                                         inodes=limit_value(limits, "tmpInodes", 4096, 64, 8192))
                try:
                    work = work_location(payload)
                except (OSError, ValueError):
                    answer = {"status": "invalidWorkDirectory"}
                    return
                directory = tempfile.TemporaryDirectory(prefix="p5-chat-input-")
                project = None
                try:
                    prepare_memory(directory.name, payload)
                    if work:
                        project = project_storage(staging, payload["workspace"], run_id, work)
                        try:
                            project.prepare(storage_value(payload, "storageBytes"))
                        except ValueError:
                            answer = {"status": "invalidWorkDirectory"}
                            raise
                    runtime = (run_deadline - now()) / 1000
                    if runtime <= 0 or now() >= data["expiresAt"] or not request.exists():
                        raise TimeoutError("Chat expired before sandbox start")
                    launch = launch_args(chat_name(run), directory.name, CHAT, (), runtime,
                                         output=output, work=project.path if project else None, limits=limits)
                    started = time.time()
                    process = subprocess.Popen(launch, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                               stderr=subprocess.DEVNULL, env=BASE_ENV)
                except BaseException:
                    directory.cleanup()
                    if project:
                        project.close()
                    raise
                sessions[run] = (process, directory, project, started, bash_ms, run_deadline, None)
                start_wait = min(CHAT_START_SECONDS, (min(data["expiresAt"], run_deadline) - now()) / 1000)
                if chat_reply(process, request, start_wait) != {"status": "ready"}:
                    raise RuntimeError("Unexpected sandbox startup response")
                sessions[run] = (*sessions[run][:-1], chat_cgroup(chat_name(run)))
            answer = {"status": "ready"}
            return
        if operation not in ("read", "write", "edit", "bash", "import", "export", "inspect", "fingerprint") or run not in sessions:
            return
        process, _, project, started, bash_ms, run_deadline, group = sessions[run]
        payload = {**data["payload"], "operation": operation}
        project_write = project is not None and operation in ("write", "edit", "import", "bash")
        if project_write and ("storageAvailable" not in payload or type(payload.get("writeDeadline")) is not int):
            raise ValueError("Expected project storage allowance and deadline")
        available = storage_value(payload, "storageAvailable")
        payload.pop("storageAvailable", None)
        deadline = min(run_deadline, data["expiresAt"], payload.pop("writeDeadline", run_deadline))
        cancellation = request.with_suffix(".cancel")

        def check_write():
            if now() >= deadline:
                raise WriteStopped("timeout")
            if cancellation.exists() or not request.exists():
                raise WriteStopped("cancelled")
            return True

        if project_write:
            check_write()
        remaining = deadline - now()
        if remaining <= 0:
            raise TimeoutError("Chat expired before tool execution")
        wait_ms = 11000
        if operation == "bash":
            payload["timeoutMs"] = min(bash_ms, remaining)
            wait_ms = bash_ms + 5000
            oom, pids = pressure(group)
        reply_deadline = min(deadline, now() + wait_ms)
        try:
            send_chat(process, request, payload, reply_deadline)
        except TimeoutError:
            if project_write:
                check_write()
            raise
        result = chat_reply(process, request, (reply_deadline - now()) / 1000, check_write if project_write else None)
        if project_write:
            check_write()
        if operation == "bash" and not result.get("timedOut"):
            current_oom, current_pids = pressure(group)
            if current_oom > oom:
                result = {"status": "resourceMemoryFull"}
            elif current_pids > pids and result.get("exitCode") != 0:
                result = {"status": "resourcePidsFull"}
        if project_write and result["status"] in ("ok", *RECOVERABLE_LIMITS) and not result.get("timedOut"):
            name = chat_name(run)
            if command([DOCKER, "pause", name]).returncode:
                raise RuntimeError("Could not suspend project writes for promotion")
            try:
                check_write()
                if result["status"] == "ok":
                    status = project.promote(available, check_write)
                    if status == "ok":
                        # The directory exchange may have committed. A later cancellation
                        # or failure to resume the container cannot reverse that result.
                        answer = result
                else:
                    status = result["status"]
                if status in RECOVERABLE_LIMITS:
                    check_write()
                    project.restore()
            except ValueError:
                status = "workDirectoryChanged"
            finally:
                if command([DOCKER, "unpause", name]).returncode:
                    raise RuntimeError("Could not resume sandbox")
            if status != "ok":
                answer = {"status": status}
                if status not in RECOVERABLE_LIMITS:
                    retire_chat(run, sessions, closed)
                return
        answer = result
    except WriteStopped as stopped:
        # Promotion has unwound without exchanging directories. Quarantine this
        # session before releasing the caller's storage lock. The run stays in
        # jobs until teardown finishes, so even close/resume must wait for it.
        closed[run] = now()
        answer = None
        try:
            respond(request, response, {"status": str(stopped)})
        finally:
            retire_chat(run, sessions, closed)
    except StagingFull as error:
        answer = {"status": error.status}
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError) as error:
        if answer["status"] == "unavailable" and run_deadline is not None and now() >= run_deadline:
            answer = {"status": "timeout"}
        elif answer["status"] == "unavailable" and started is not None and memory_exceeded(chat_name(run), started):
            answer = {"status": "resourceMemoryFull"}
        print(f"chat-sandbox-error run={run} operation={operation}: {type(error).__name__}: {error}", flush=True)
        retire_chat(run, sessions, closed)
    finally:
        if answer is not None:
            respond(request, response, answer)


def dispatch_chat(spool, executor, jobs, sessions, closed, staging):
    finish_jobs(jobs)
    for run, stamp in list(closed.items()):
        if now() - stamp > 240000 and run not in jobs and run not in sessions:
            del closed[run]
    for token, request, response in pending_requests(spool, CHAT_TOKEN, "chat-"):
        run = token[1]
        if run not in jobs and len(jobs) < 4 and claim_request(request, response, "unavailable"):
            jobs[run] = executor.submit(handle_chat, run, request, response, sessions, closed, staging)
    for run, (process, *_) in list(sessions.items()):
        if process.poll() is not None and run not in jobs and len(jobs) < 4:
            try:
                closed[run] = now()
                stop_chat(run, sessions.get(run))
                sessions.pop(run, None)
            except (OSError, RuntimeError, subprocess.SubprocessError):
                pass


def verify_chat(staging):
    run = uuid.uuid4().hex
    workspace, run_id = (str(uuid.uuid4()), str(uuid.UUID(hex=run)))
    directory = tempfile.TemporaryDirectory(prefix="p5-chat-check-")
    process = None
    try:
        output = staging.prepare(workspace, run_id)
        launch = launch_args(chat_name(run), directory.name, CHAT, (), 35, output=output,
                             limits={"cpuMillis": 750, "memoryMiB": 192, "pids": 48})
        request = pathlib.Path(directory.name)
        with tempfile.TemporaryFile() as diagnostics:
            process = subprocess.Popen(launch, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                       stderr=diagnostics, env=BASE_ENV)
            try:
                if chat_reply(process, request, CHAT_START_SECONDS) != {"status": "ready"}:
                    raise RuntimeError("Unexpected startup response")
            except RuntimeError as error:
                diagnostics.seek(0)
                raise RuntimeError(f"Chat sandbox did not initialize: {diagnostics.read(1600).decode(errors='replace').strip()}") from error
        settings = command([DOCKER, "inspect", "--format",
                            "{{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}} "
                            "{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.PidsLimit}}", chat_name(run)])
        if settings.returncode or settings.stdout.strip() != "none true 750000000 201326592 48":
            raise RuntimeError("Chat sandbox isolation or configured resource limits are absent")
        # Publishing a project write freezes and resumes the running container.
        # The next probe also checks that seccomp permits the kernel to restart poll.
        for action in ("pause", "unpause"):
            if command([DOCKER, action, chat_name(run)]).returncode:
                raise RuntimeError(f"Could not {action} the chat sandbox probe")
        for op, expected in (
            ({"operation": "write", "name": "probe.txt", "content": "old"}, {"status": "ok"}),
            ({"operation": "edit", "name": "probe.txt", "oldText": "old", "newText": "new"}, {"status": "ok"}),
            ({"operation": "read", "name": "probe.txt"}, {"status": "ok", "content": "new"}),
            ({"operation": "inspect", "name": "probe.txt"}, {"status": "ok", "content": "new"}),
        ):
            process.stdin.write(json.dumps(op).encode() + b"\n")
            process.stdin.flush()
            if chat_reply(process, request, 8) != expected:
                raise RuntimeError("Chat sandbox could not process a probe")
        pressure(chat_cgroup(chat_name(run)))
        probe = ("for tool in python3 node git jq rg file tree sqlite3 zip unzip xz tar; "
                 "do command -v $tool >/dev/null || exit 1; done; cat probe.txt && rm probe.txt")
        process.stdin.write((json.dumps({"operation": "bash", "command": probe}) + "\n").encode())
        process.stdin.flush()
        result = chat_reply(process, request, 8)
        if result.get("exitCode") != 0 or result.get("stdout", {}).get("text") != "new":
            raise RuntimeError("Chat sandbox Bash probe failed")
    finally:
        probing_failed = sys.exc_info()[0] is not None
        cleanup_error = None
        try:
            if process:
                stop_chat(run, (process, directory, None, None))
            else:
                directory.cleanup()
        except (OSError, RuntimeError, subprocess.SubprocessError) as error:
            cleanup_error = error
            print(f"chat-probe-stop-error {run}: {error}", flush=True)
            if process:
                try:
                    directory.cleanup()
                except OSError as cleanup:
                    print(f"chat-probe-input-error {run}: {cleanup}", flush=True)
        try:
            staging.discard(workspace, run_id)
        except (OSError, RuntimeError, subprocess.SubprocessError) as error:
            cleanup_error = cleanup_error or error
            print(f"chat-probe-discard-error {run}: {error}", flush=True)
        if cleanup_error and not probing_failed:
            raise cleanup_error
    print("chat-sandbox-ready network=none root=read-only pause-resume=ok read=ok write=ok edit=ok bash=ok", flush=True)


def sweep_staging(staging, jobs, sessions):
    for workspace, expired_run in staging.expired():
        if not ID.fullmatch(expired_run):
            continue
        token = uuid.UUID(expired_run).hex
        if token not in jobs and token not in sessions:
            try:
                stop_chat(token, None)
                project_storage(staging, workspace, expired_run).close()
                staging.discard(workspace, expired_run)
            except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
                print(f"sandbox-discard-error {token}: {error}", flush=True)


def serve_locked(spool):
    for name in ("requests", "responses", "chat-requests", "chat-responses"):
        (spool / name).mkdir(mode=0o700, exist_ok=True)
    ready = spool / "ready.json"
    ready.unlink(missing_ok=True)
    verify()
    chat_ready = False
    staging = None
    try:
        root = pathlib.Path(os.environ.get("P5_ARTIFACT_STAGING_DIR", str(spool.parent / "sandbox-artifact-staging")))
        staging = Staging(root)
        verify_chat(staging)
        chat_ready = True
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"chat-sandbox-unavailable: {error}", flush=True)
    sessions, closed, jobs = {}, {}, {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=MAX_SCRIPT_SLOTS) as worker, \
         concurrent.futures.ThreadPoolExecutor(max_workers=4) as chat_worker:
        script_jobs = {}
        heartbeat = 0
        sweep = 0
        try:
            while True:
                if now() >= heartbeat:
                    try:
                        put(ready, {"protocol": PROTOCOL, "chatProtocol": CHAT_PROTOCOL if chat_ready else None, "at": now()})
                    except OSError as error:
                        print(f"sandbox-heartbeat-error: {error}", flush=True)
                    heartbeat = now() + 350
                if staging:
                    dispatch_chat(spool, chat_worker, jobs, sessions, closed, staging)
                    if now() >= sweep:
                        try:
                            sweep_staging(staging, jobs, sessions)
                        except OSError as error:
                            print(f"sandbox-sweep-error: {error}", flush=True)
                        sweep = now() + 60000
                finish_jobs(script_jobs)
                for _, request, response in pending_requests(spool, TOKEN):
                    if (request not in script_jobs and len(script_jobs) < MAX_SCRIPT_SLOTS
                            and claim_request(request, response, "failed")):
                        script_jobs[request] = worker.submit(handle, request, response)
                time.sleep(.08)
        finally:
            try:
                ready.unlink(missing_ok=True)
            except OSError as error:
                print(f"sandbox-heartbeat-cleanup-error: {error}", flush=True)
            chat_worker.shutdown(wait=True, cancel_futures=True)
            for run, session in list(sessions.items()):
                try:
                    stop_chat(run, session)
                except Exception as error:  # noqa: BLE001 - finish stopping the other sessions
                    print(f"sandbox-stop-error {run}: {type(error).__name__}: {error}", flush=True)


def serve(spool):
    def shutdown(_signum, _frame):
        raise SystemExit()

    signal.signal(signal.SIGTERM, shutdown)
    with open(spool / "supervisor.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        serve_locked(spool)


def benchmark(count):
    timings = {"bubblewrap": [], "docker": []}
    failures = dict.fromkeys(timings, 0)
    with tempfile.TemporaryDirectory(prefix="p3-bench-") as stage:
        input_dir = pathlib.Path(stage)
        (input_dir / "text.txt").write_text("你好 Agent工作台\n")
        for _ in range(count):
            for name in timings:
                started = time.monotonic()
                result, output, _ = sandbox(input_dir, SCRIPT, baseline=name == "docker")
                if result or "Text summary" not in output:
                    failures[name] += 1
                else:
                    timings[name].append(round((time.monotonic() - started) * 1000))
    for name, samples in timings.items():
        samples.sort()
        percentiles = [samples[math.ceil(len(samples) * p) - 1] if samples else None for p in (.5, .95)]
        print(json.dumps({"mode": name, "runs": count, "p50_ms": percentiles[0], "p95_ms": percentiles[1],
                          "failures": failures[name]}))
    if any(failures.values()):
        raise SystemExit(1)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--verify", action="store_true")
    modes.add_argument("--serve", type=pathlib.Path)
    modes.add_argument("--benchmark", type=int, choices=range(1, 51), metavar="1..50")
    options = parser.parse_args()
    if options.verify:
        verify()
    elif options.serve:
        serve(options.serve.resolve(strict=True))
    else:
        verify()
        benchmark(options.benchmark)
