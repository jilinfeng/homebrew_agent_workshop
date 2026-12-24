"""Run on a sandbox test host as UID 1000, with P3_RUNNER_IMAGE set."""

import concurrent.futures
import hashlib
import json
import os
import stat
import sys
import tempfile
import time
import uuid
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "sandbox"))
import supervisor as host

TOOLS = r"""set -eu
for name in python3 node git jq rg file tree sqlite3 zip unzip xz tar; do command -v "$name"; done
echo '{"number":42}' > /tmp/data.json
test "$(jq .number /tmp/data.json)" = 42
file /tmp/data.json | rg 'JSON|text'
tree /tmp | rg data.json
tar -cJf /tmp/archive.txz -C /tmp data.json
tar -tJf /tmp/archive.txz | rg data.json
zip -qj /tmp/data.zip /tmp/data.json
node -e 'console.log("node-ok")'
python3 - <<'PYTHON'
import csv, hashlib, io, os, socket, zipfile
assert sum(int(r["n"]) for r in csv.DictReader(io.StringIO('n\n10\n32\n'))) == 42
assert os.getuid() == 1000
try:
    socket.create_connection(("192.0.2.1", 443), timeout=.2)
except OSError:
    pass
else:
    raise AssertionError("Network available")
with zipfile.ZipFile('/tmp/example.zip','w',zipfile.ZIP_DEFLATED) as z:
    for i in range(200):
        z.writestr(str(i), bytes([i])*(104857+(i<120)))
PYTHON
unzip -q /tmp/example.zip -d /output/check
python3 - <<'PYTHON'
import hashlib, pathlib
files=pathlib.Path('/output/check')
assert len(list(files.iterdir()))==200
assert sum(f.stat().st_size for f in files.iterdir())==20*1024*1024
print(hashlib.sha256(b''.join((files/str(i)).read_bytes() for i in range(200))).hexdigest())
PYTHON
sqlite3 /tmp/demo.db 'create table t(n); insert into t values(42);'
test "$(sqlite3 /tmp/demo.db 'select n from t')" = 42
git init -q /tmp/repo
cd /tmp/repo
echo before > item
git add item
echo after > item
git diff | rg '^\+after'
for dir in /tmp /work /output; do
  cp /bin/true "$dir/check-bin"
  "$dir/check-bin" 2>/dev/null && exit 1
  test "$?" = 126
  rm "$dir/check-bin"
done
echo done"""
DIGEST = hashlib.sha256(
    b"".join(bytes([i]) * (104857 + (i < 120)) for i in range(200))
).hexdigest()


class Run:
    def __init__(self, project=False, **limits):
        self.wait = (limits.get("bashSeconds", 30) + 10) * 1000
        self.id = uuid.uuid4()
        self.name = host.chat_name(self.id.hex)
        self.workspace = str(uuid.uuid4())
        self.sessions = {}
        self.closed = {}
        self.payload = {"workspace": self.workspace, "limits": limits}
        if project:
            self.payload.update(project=str(uuid.uuid4()), session=str(uuid.uuid4()))
            self.work = (
                root / "projects" / self.workspace / self.payload["project"] / "files"
            )
            self.work.mkdir(parents=True)

    def call(self, operation, payload=None, cancel=False):
        req = root / (self.id.hex + ".json")
        res = req.with_suffix(".reply")
        deadline = host.now() + (self.wait if operation == "bash" else 25000)
        req.write_text(
            json.dumps(
                {
                    "operation": operation,
                    "payload": payload,
                    "expiresAt": deadline,
                    "protocol": host.CHAT_PROTOCOL,
                }
            )
        )
        res.unlink(missing_ok=True)
        with concurrent.futures.ThreadPoolExecutor(1) as pool:
            job = pool.submit(
                host.handle_chat,
                self.id.hex,
                req,
                res,
                self.sessions,
                self.closed,
                staging,
            )
            if cancel:
                time.sleep(1)
                req.with_suffix(".cancel").touch()
            job.result()
        req.unlink()
        req.with_suffix(".cancel").unlink(missing_ok=True)
        return json.loads(res.read_text())

    def bash(self, command, available=None, cancel=False):
        return self.call(
            "bash",
            {
                "command": command,
                "storageAvailable": available,
                "writeDeadline": host.now() + 40000,
            },
            cancel,
        )

    def ok(self, command):
        result = self.bash(command)
        assert result.get("exitCode") == 0, result
        return result["stdout"]["text"]

    def __enter__(self):
        start = time.monotonic()
        try:
            result = self.call("start", self.payload)
            assert result["status"] == "ready", result
            print("ready_ms", round((time.monotonic() - start) * 1000), flush=True)
            return self
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def __exit__(self, *_):
        assert self.call("close")["status"] == "closed"
        start = time.monotonic()
        assert (
            self.call("cleanup", {"workspace": self.workspace})["status"] == "cleaned"
        )
        assert not (staging.root / self.workspace).exists()
        assert host.command([host.DOCKER, "inspect", self.name]).returncode != 0
        print("cleanup_ms", round((time.monotonic() - start) * 1000), flush=True)


def check_blocked_input():
    req = root / "blocked.json"
    req.touch()
    read_fd, write_fd = os.pipe()
    try:
        with os.fdopen(write_fd, "wb") as writer:
            process = SimpleNamespace(stdin=writer)
            req.with_suffix(".cancel").touch()
            try:
                host.send_chat(process, req, {"command": "true"}, host.now() + 500)
            except RuntimeError:
                pass
            else:
                raise AssertionError("Dispatched a cancelled command")
            req.with_suffix(".cancel").unlink()
            start = time.monotonic()
            try:
                host.send_chat(
                    process, req, {"content": "a" * 1500000}, host.now() + 150
                )
            except TimeoutError:
                assert time.monotonic() - start < 1
            else:
                raise AssertionError("Blocked pipe accepted the full request")
    finally:
        os.close(read_fd)
        req.unlink()


def check_project_isolation():
    with Run(project=True) as run:
        settings = host.command(
            [host.DOCKER, "inspect", "-f", "{{.AppArmorProfile}} {{.Path}}", run.name]
        )
        assert settings.stdout.strip() == "bwrap /usr/bin/bwrap", settings.stdout
        assert host.command(["systemctl", "--user", "is-active", run.name + ".service"]).returncode == 0
        scratch = run.sessions[run.id.hex][2]
        fs = os.statvfs(scratch.mount)
        assert scratch.mount.is_mount() and fs.f_flag & os.ST_NOEXEC
        assert 0 < fs.f_blocks * fs.f_frsize <= scratch.capacity and 0 < fs.f_files < 26000
        assert scratch.max_bytes == 1024**3
        run.ok("""python3 - <<'PYTHON'
import errno, os, socket
for operation in (lambda: socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 0),
                  lambda: os.setresuid(os.getuid(), os.getuid(), os.getuid())):
    try:
        operation()
    except OSError as error:
        assert error.errno == errno.EPERM
    else:
        raise AssertionError("Inner seccomp filter missing")
PYTHON""")
        run.ok("set -e; chmod 0777 /work; mkdir -p sub/ro; echo content > sub/ro/f; "
               "chmod 0777 sub; chmod 0444 sub/ro/f; chmod 0555 sub/ro")
        for name in ("", "sub", "sub/ro"):
            assert stat.S_IMODE((run.work / name).stat().st_mode) == 0o700
        assert stat.S_IMODE((run.work / "sub/ro/f").stat().st_mode) == 0o600
        result = run.bash("mkdir -p extra/ro; echo over > extra/ro/f; chmod 0555 extra/ro", available=0)
        assert result["status"] == "resourceStorageFull", result
        run.ok("test ! -e extra && echo restored > sub/ro/g")
        assert (run.work / "sub/ro/g").read_text().strip() == "restored"
    assert not scratch.mount.is_mount() and not scratch.image.exists()
    print("systemd, AppArmor, inner seccomp, bounded FUSE and permission recovery OK")


def exercise():
    check_blocked_input()
    check_project_isolation()
    with Run() as a, Run(project=True) as b:
        a.ok("echo private > /tmp/private-a")
        b.ok("test ! -e /tmp/private-a && echo private > /tmp/private-b")
        a.ok("test ! -e /tmp/private-b")
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            for output in pool.map(lambda r: r.ok(TOOLS), [a, b]):
                assert DIGEST in output and output.endswith("done\n"), output
        print("tools, 20 MiB, noexec, isolation OK", DIGEST)
        for run in (a, b):
            pid = host.command(
                [host.DOCKER, "inspect", "-f", "{{.State.Pid}}", run.name]
            ).stdout.strip()
            group = Path("/sys/fs/cgroup") / Path(
                "/proc", pid, "cgroup"
            ).read_text().strip().split("::")[1].lstrip("/")
            print(
                "cgroup",
                {
                    k: (group / k).read_text().strip()
                    for k in [
                        "cpu.max",
                        "memory.max",
                        "memory.swap.max",
                        "memory.peak",
                        "pids.max",
                    ]
                },
            )
        print(
            "staged_bytes",
            sum(x.stat().st_blocks * 512 for x in staging.root.glob("*/*.ext2")),
        )
        assert (
            b.bash("echo quota > /work/quota", available=1)["status"]
            == "resourceStorageFull"
        )
        assert not (b.work / "quota").exists()
        assert (
            b.bash('python3 -c \'open("sparse","wb").truncate(2**31)\'')["status"]
            == "resourceStorageFull"
        )
        assert not (b.work / "sparse").exists()
        b.ok("echo ok > /work/saved")
        assert (b.work / "saved").read_text().strip() == "ok"
        print("project quota OK")
    with Run(tmpMiB=8, tmpInodes=64, bashSeconds=2) as a:
        a.ok(
            "python3 -c 'import os; s=os.statvfs(\"/tmp\"); assert s.f_files <= 64 and s.f_blocks*s.f_frsize<=8388608'"
        )
        assert (
            a.bash("dd if=/dev/zero of=/tmp/block bs=4096 count=2049")["status"]
            == "resourceSandboxStorageFull"
        )
        assert (
            a.call("import", {"name": "partial", "content": "a" * 262144})["status"]
            == "resourceSandboxStorageFull"
        )
        a.ok("test ! -e partial && rm /tmp/block")
        assert (
            a.call("import", {"name": "partial", "content": "done"})["status"] == "ok"
        )
        assert (
            a.call("import", {"name": "partial", "content": "overwrite"})["status"]
            != "ok"
        )
        a.ok("test $(cat partial) = done")
        a.ok(
            '! dd if=/dev/zero of=/tmp/full bs=1M count=9 2>/tmp/err && rm /tmp/full && grep -q "No space" /tmp/err'
        )
        a.ok(
            "python3 - <<'PYTHON'\nimport os,errno\ntry:\n for i in range(65): open('/output/f'+str(i),'w').close()\nexcept OSError as e:\n assert e.errno==errno.ENOSPC and os.statvfs('/tmp').f_ffree==0\nelse: raise AssertionError\nPYTHON"
        )
        assert a.bash("touch /tmp/extra")["status"] == "resourceSandboxInodesFull"
        assert a.bash("sleep 5")["timedOut"]
        print("workspace byte, inode and command limits OK")
    with Run(memoryMiB=96) as a:
        r = a.bash("python3 -c 'x=bytearray(180*1024**2)'")
        assert r["status"] == "resourceMemoryFull", r
    with Run(pids=24) as a:
        r = a.bash("""python3 - <<'PYTHON'
import subprocess, errno
children=[]
try:
 for i in range(30): children.append(subprocess.Popen(['sleep','3']))
except OSError as e:
 assert e.errno==errno.EAGAIN
 raise SystemExit(2)
else: raise AssertionError
finally:
 for p in children: p.kill();p.wait()
PYTHON""")
        assert r["status"] == "resourcePidsFull", r
    with Run(durationMs=3500) as a:
        start = time.monotonic()
        result = a.bash("sleep 15")
        assert time.monotonic() - start < 10 and (
            result["status"] == "timeout" or result.get("timedOut")
        ), result
    with Run(project=True) as a:
        start = time.monotonic()
        result = a.bash("sleep 15; echo later > late", cancel=True)
        assert result["status"] == "cancelled" and time.monotonic() - start < 10, result
        assert not (a.work / "late").exists() and not a.sessions
    with Run() as a:
        assert a.bash("exit 23")["exitCode"] == 23
        start = time.monotonic()
        a.ok("sleep 10")
        assert time.monotonic() - start >= 10
        start = time.monotonic()
        assert a.bash("sleep 45")["timedOut"]
        assert 30 <= time.monotonic() - start < 35
    with Run() as a:
        assert host.command([host.DOCKER, "kill", a.name]).returncode == 0
        assert a.bash("true")["status"] != "ok" and not a.sessions
    with Run() as a:
        a.ok("true")
    print("resource limits, timeout, cancellation and restart OK")


if __name__ == "__main__":
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        os.environ["P5_WORKSPACE_HOST_ROOT"] = tmp
        staging = host.Staging(root / "staging")
        exercise()
