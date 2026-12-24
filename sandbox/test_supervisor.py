"""Offline regression tests for the supervisor spool. No Docker or systemd required."""

import json
import os
import tempfile
import unittest
import uuid
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock, patch

import supervisor as host


class SupervisorTests(unittest.TestCase):
    def setUp(self):
        self.spool = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for name in ("requests", "responses", "chat-requests", "chat-responses"):
            (self.spool / name).mkdir()
        self.run = uuid.uuid4().hex
        token = f"{self.run}.{uuid.uuid4().hex}.json"
        self.request = self.spool / "chat-requests" / token
        self.response = self.spool / "chat-responses" / token

    def test_stop_timeout_preserves_original_error_and_reaps_launcher(self):
        with patch.object(host, "launch_args", return_value=["launch"]), \
                patch.object(host.subprocess, "Popen") as launch, \
                patch.object(host, "command", side_effect=host.subprocess.TimeoutExpired("stop", 8)):
            process = launch.return_value.__enter__.return_value
            process.poll.return_value = None
            with self.assertRaisesRegex(RuntimeError, "original"):
                host.sandbox(self.spool, "script", observe=Mock(side_effect=RuntimeError("original")))
            process.kill.assert_called_once()
            process.communicate.assert_called_once()

    def test_failed_probe_attempts_both_cleanups(self):
        staging = Mock()
        with patch.object(host, "launch_args"), patch.object(host.subprocess, "Popen"), \
                patch.object(host, "chat_reply", side_effect=RuntimeError("startup")), \
                patch.object(host, "stop_chat", side_effect=RuntimeError("docker unavailable")):
            staging.discard.side_effect = OSError("busy")
            with self.assertRaisesRegex(RuntimeError, "did not initialize"):
                host.verify_chat(staging)
        staging.discard.assert_called_once()

    def test_missing_response_directory_keeps_existing_claim(self):
        self.request.touch()
        self.assertTrue(host.claim_request(self.request, self.response, "unavailable"))
        self.response.parent.rmdir()
        self.assertEqual(len(list(host.pending_requests(self.spool, host.CHAT_TOKEN, "chat-"))), 1)
        self.assertFalse(host.claim_request(self.request, self.response, "unavailable"))
        self.assertEqual(json.loads(self.response.read_text())["status"], "unavailable")

    def test_transient_script_response_error_retries_only_delivery(self):
        request = self.spool / "requests" / f"{uuid.uuid4()}.json"
        response = self.spool / "responses" / request.name
        host.put(request, {"protocol": host.PROTOCOL, "script": "text-summary", "text": "text", "limits": {},
                           "expiresAt": host.now() + 10000, "deadline": host.now() + 5000})
        output = json.dumps({"artifacts": [{"name": "sample.txt", "content": "ok"}]})
        with patch.object(host, "sandbox", return_value=(0, output, "")) as execute, \
                patch.object(host, "put", side_effect=[OSError("busy"), None]) as send:
            host.handle(request, response)
        execute.assert_called_once()
        self.assertEqual(send.call_count, 2)
        self.assertEqual(send.call_args.args[1]["status"], "ok")

    def test_lost_chat_response_does_not_replay_after_restart(self):
        host.put(self.request, {"protocol": host.CHAT_PROTOCOL, "operation": "close", "expiresAt": host.now() + 10000})
        jobs = {}
        with ThreadPoolExecutor(1) as executor, patch.object(host, "stop_chat") as stop:
            with patch.object(host, "put", side_effect=PermissionError("unwritable")):
                host.dispatch_chat(self.spool, executor, jobs, {}, {}, None)
                jobs[self.run].result(timeout=3)
            self.assertFalse(self.response.exists())
            # A new dispatcher has no in-memory record of the previous job.
            host.dispatch_chat(self.spool, executor, {}, {}, {}, None)
            self.assertEqual(host.read(self.response), {"status": "unavailable"})
            stop.assert_called_once()
        self.request.unlink()
        list(host.pending_requests(self.spool, host.CHAT_TOKEN, "chat-"))
        self.assertFalse(self.request.with_suffix(".json.claimed").exists())

    def test_failed_future_frees_slot_and_preserves_script_claim(self):
        request = self.spool / "requests" / f"{uuid.uuid4()}.json"
        response = self.spool / "responses" / request.name
        request.touch()
        self.assertTrue(host.claim_request(request, response, "failed"))
        failed, active = Future(), Future()
        failed.set_exception(RuntimeError("worker failed"))
        jobs = {request: failed, "active": active}
        host.finish_jobs(jobs)
        self.assertEqual(jobs, {"active": active})
        self.assertFalse(host.claim_request(request, response, "failed"))
        self.assertEqual(host.read(response), {"status": "failed"})
        response.unlink()
        self.assertFalse(host.claim_request(request, response, "failed"))

    def test_heartbeat_recovers_and_shutdown_attempts_every_session(self):
        put = host.put
        beats = []

        def heartbeat(path, message):
            beats.append(message)
            if len(beats) == 1:
                raise PermissionError("busy")
            put(path, message)

        def dispatch(spool, executor, jobs, sessions, closed, staging):
            if len(beats) == 2:
                self.assertEqual(host.read(spool / "ready.json"), beats[-1])
                sessions.update(first=None, second=None)
                raise SystemExit()

        staging = Mock()
        staging.expired.return_value = []
        stop = Mock(side_effect=[RuntimeError("busy"), None])
        with patch.multiple(host, verify=Mock(), Staging=Mock(return_value=staging), verify_chat=Mock(),
                            dispatch_chat=dispatch, put=heartbeat, stop_chat=stop), self.assertRaises(SystemExit):
            host.serve_locked(self.spool)
        self.assertEqual([call.args[0] for call in stop.call_args_list], ["first", "second"])
        self.assertFalse((self.spool / "ready.json").exists())

    def test_sweep_ignores_fresh_temporary_request(self):
        tmp = self.request.with_suffix(".json.tmp")
        tmp.touch()
        self.assertEqual(list(host.pending_requests(self.spool, host.CHAT_TOKEN, "chat-")), [])
        self.assertTrue(tmp.exists())
        os.utime(tmp, (0, 0))
        list(host.pending_requests(self.spool, host.CHAT_TOKEN, "chat-"))
        self.assertFalse(tmp.exists())

    def test_staging_iteration_error_does_not_stop_dispatch(self):
        def expired():
            yield "workspace", "skip-invalid-run"
            raise PermissionError("staging temporarily unavailable")

        staging = Mock()
        staging.expired.side_effect = expired
        dispatch = Mock(side_effect=[None, SystemExit()])
        with patch.multiple(host, verify=Mock(), Staging=Mock(return_value=staging), verify_chat=Mock(),
                            dispatch_chat=dispatch), self.assertRaises(SystemExit):
            host.serve_locked(self.spool)
        staging.expired.assert_called_once()
        self.assertEqual(dispatch.call_count, 2)

    def project_write(self, *, remaining=10000, cancel_at=None):
        cancel = self.request.with_suffix(".cancel")
        host.put(self.request, {"protocol": host.CHAT_PROTOCOL, "operation": "write", "expiresAt": host.now() + 25000,
                                "payload": {"storageAvailable": None, "writeDeadline": host.now() + remaining}})
        process, project = Mock(), Mock()
        sessions, closed = {self.run: (process, None, project, host.now(), 10000, host.now() + 30000, None)}, {}
        if cancel_at == "queued":
            cancel.touch()

        def wait(*args):
            cancel.touch()
            return [], [], []

        def promote(available, allowed):
            self.assertTrue(allowed())
            if cancel_at == "copying":
                cancel.touch()
            self.assertTrue(allowed())
            if cancel_at == "committed":
                cancel.touch()
            return "ok"

        project.promote.side_effect = promote

        def teardown(run, session):
            self.assertIn(run, closed)
            self.assertEqual(host.read(self.response)["status"], "timeout" if remaining <= 0 else "cancelled")

        reply = patch.object(host.select, "select", side_effect=wait) if cancel_at == "waiting" else \
            patch.object(host, "chat_reply", return_value={"status": "ok"})
        with reply, patch.object(host, "send_chat") as send, patch.object(host, "command", return_value=Mock(returncode=0)) as docker, \
                patch.object(host, "stop_chat", side_effect=teardown) as stop:
            host.handle_chat(self.run, self.request, self.response, sessions, closed, None)
        if cancel_at == "queued" or remaining <= 0:
            send.assert_not_called()
        else:
            send.assert_called_once()
        if cancel_at in ("committed", "copying"):
            self.assertEqual([call.args[0][1] for call in docker.call_args_list], ["pause", "unpause"])
            project.promote.assert_called_once()
        else:
            project.promote.assert_not_called()
        if cancel_at == "committed":
            stop.assert_not_called()
            self.assertIn(self.run, sessions)
        else:
            stop.assert_called_once()
            self.assertNotIn(self.run, sessions)
            self.assertIn(self.run, closed)
        self.assertTrue(self.request.exists())
        return host.read(self.response)

    def test_cancel_before_execution_and_clean_abandoned_marker(self):
        self.assertEqual(self.project_write(cancel_at="queued"), {"status": "cancelled"})
        marker = self.request.with_suffix(".cancel")
        list(host.pending_requests(self.spool, host.CHAT_TOKEN, "chat-"))
        self.assertTrue(marker.exists())
        self.request.unlink()
        list(host.pending_requests(self.spool, host.CHAT_TOKEN, "chat-"))
        self.assertFalse(marker.exists())

    def test_write_deadline_at_end_of_reply_wait(self):
        check = Mock(side_effect=host.WriteStopped("timeout"))
        with self.assertRaisesRegex(host.WriteStopped, "timeout"):
            host.chat_reply(Mock(), self.request, 0, check)
        check.assert_called_once()

    def test_cancel_while_waiting_for_sandbox(self):
        self.assertEqual(self.project_write(cancel_at="waiting"), {"status": "cancelled"})

    def test_cancel_before_exchange_unpauses_and_retires_session(self):
        self.assertEqual(self.project_write(cancel_at="copying"), {"status": "cancelled"})

    def test_late_cancellation_preserves_committed_answer(self):
        self.assertEqual(self.project_write(cancel_at="committed"), {"status": "ok"})

    def test_expired_write_deadline_without_cancel_marker(self):
        self.assertEqual(self.project_write(remaining=-1), {"status": "timeout"})


if __name__ == "__main__":
    unittest.main()
