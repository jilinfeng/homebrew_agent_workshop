"""Exercise parser cleanup with real sockets and disposable child processes."""
import os
import socket
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import server


class CancellationTests(unittest.TestCase):
    def test_disconnect_releases_parser_and_removes_working_files(self):
        with tempfile.TemporaryDirectory() as root:
            marker = Path(root, "started")
            Path(root, "parse.py").write_text(
                "import os,time,pathlib\n"
                "assert os.environ['MALLOC_ARENA_MAX'] == '2'\n"
                f"pathlib.Path({str(marker)!r}).write_text(str(os.getpid())+' '+os.getcwd())\n"
                "time.sleep(5)\n"
            )
            peer, client = socket.socketpair()
            with peer, client, patch.object(server, "__file__", str(Path(root, "server.py"))):
                thread = threading.Thread(target=server.Parser, args=(peer, None, None))
                thread.start()
                client.sendall(b"pdf 3\nabc")
                deadline = time.monotonic() + 2
                while not marker.exists() and time.monotonic() < deadline:
                    time.sleep(0.01)
                client.shutdown(socket.SHUT_WR)
                thread.join(0.3)
                self.assertTrue(thread.is_alive(), "a half-close still expects a reply")
                pid, work = marker.read_text().split(" ", 1)
                client.close()
                thread.join(1.5)
                self.assertFalse(thread.is_alive(), "disconnected client blocked the parser")
                self.assertFalse(Path(work).exists())
                with self.assertRaises(ProcessLookupError):
                    os.kill(int(pid), 0)
