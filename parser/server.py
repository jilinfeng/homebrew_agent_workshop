"""One request at a time. No paths, URLs, credentials or workspace mounts."""

import json
import os
import select
import signal
import time
import socketserver
import subprocess
import sys
import tempfile
from pathlib import Path

SOCKET = Path(os.getenv("W7_PARSER_SOCKET", "/run/parser/parse.sock"))
LIMIT = 32 << 20


class Parser(socketserver.StreamRequestHandler):
    timeout = 10

    def parse(self):
        kind, size = self.rfile.readline(40).decode("ascii").strip().split()
        if kind not in ("pdf", "pptx", "docx") or not 0 < int(size) <= LIMIT:
            return {"error": "invalidDocument"}
        data = self.rfile.read(int(size))
        if len(data) != int(size):
            return {"error": "invalidDocument"}
        with tempfile.TemporaryDirectory() as temp:
            source = Path(temp, "input." + kind)
            source.write_bytes(data)
            source.chmod(0o400)
            with tempfile.TemporaryFile() as result:
                env = {
                    "PATH": os.environ["PATH"],
                    "HOME": temp,
                    "TMPDIR": temp,
                    "OMP_NUM_THREADS": "2",
                    "OPENBLAS_NUM_THREADS": "1",
                    # Bound glibc per-thread arenas so OCR startup fits RLIMIT_AS on multi-core hosts.
                    "MALLOC_ARENA_MAX": "2",
                    "LANG": "C.UTF-8",
                }
                with subprocess.Popen(
                    [
                        sys.executable,
                        "-I",
                        "-B",
                        str(Path(__file__).with_name("parse.py").resolve()),
                        source.name,
                    ],
                    stdout=result,
                    stderr=subprocess.DEVNULL,
                    stdin=subprocess.DEVNULL,
                    cwd=temp,
                    start_new_session=True,
                    env=env,
                ) as child:
                    try:
                        # POLLHUP on the Unix socket distinguishes a disconnected
                        # Worker from one that only finished sending its input.
                        clients = select.poll()
                        clients.register(self.connection, select.POLLHUP | select.POLLERR)
                        deadline = time.monotonic() + 60
                        while child.poll() is None:
                            if clients.poll(0):
                                return {"error": "cancelled"}
                            remaining = deadline - time.monotonic()
                            if remaining <= 0:
                                return {"error": "parserLimit"}
                            try:
                                child.wait(min(0.15, remaining))
                            except subprocess.TimeoutExpired:
                                continue
                    finally:
                        try:
                            os.killpg(child.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                    if child.returncode:
                        return {
                            "error": "parserLimit"
                            if child.returncode < 0
                            else "invalidDocument"
                        }
                result.seek(0)
                return json.load(result)

    def handle(self):
        try:
            result = self.parse()
        except (ValueError, OSError, subprocess.SubprocessError, OverflowError):
            result = {"error": "invalidDocument"}
        try:
            self.wfile.write(json.dumps(result, ensure_ascii=False).encode())
        except OSError:
            pass


class Server(socketserver.UnixStreamServer):
    def handle_error(self, request, client_address):
        pass


if __name__ == "__main__":
    os.umask(0o077)
    SOCKET.unlink(missing_ok=True)
    with Server(str(SOCKET), Parser) as server:
        server.serve_forever()
