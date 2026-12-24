"""Local project promotion tests. Only ext2 setup is simulated on Linux."""

import errno
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import project_storage as storage


def mode(path):
    return stat.S_IMODE(path.lstat().st_mode)


class ProjectStorageTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.host = self.root / "files"
        self.host.mkdir(mode=0o700)
        self.project = storage.ProjectStorage(self.host, self.root / "image", self.root / "scratch",
                                              self.root / "promotions" / "workspace" / "run")
        self.work = self.project.path
        self.addCleanup(self.project.close)
        self.mount = False
        self.limits = SimpleNamespace(f_flag=os.ST_NOEXEC, f_blocks=400, f_frsize=4096, f_files=25024)

        def command(name, *_args):
            if name in ("fuse2fs", "fusermount3"):
                self.mount = name == "fuse2fs"

        self.command = self.enterContext(patch.object(storage, "run_command", side_effect=command))
        self.enterContext(patch.object(Path, "is_mount", side_effect=lambda: self.mount))
        self.enterContext(patch.object(os, "statvfs", return_value=self.limits))

    def test_only_capacity_errors_allow_restore(self):
        (self.host / "file").write_text("old")
        self.project.prepare(None)
        for code in (errno.ENOSPC, errno.EDQUOT, errno.EIO):
            (self.work / "file").write_text("new")
            with patch.object(storage, "exchange_directories", side_effect=OSError(code, "exchange")):
                if code == errno.EIO:
                    with self.assertRaises(OSError):
                        self.project.promote(None, lambda: True)
                else:
                    self.assertEqual(self.project.promote(None, lambda: True), "resourceStorageFull")
            self.assertFalse(self.project.promotion.exists())
            self.project.restore()
            self.assertEqual((self.work / "file").read_text(), "old")

    def test_unlimited_workspace_still_needs_bounded_scratch(self):
        self.project.prepare(None)
        self.assertEqual(self.project.max_bytes, 1024 * storage.MiB)
        self.assertLess(self.project.max_bytes, self.project.image.stat().st_size)
        self.assertLess(self.project.image.stat().st_size, 1100 * storage.MiB)
        format_call, mount_call = self.command.call_args_list
        self.assertEqual(format_call.args[0], "mke2fs")
        self.assertEqual(format_call.args[format_call.args.index("-N") + 1], "25016")
        self.assertEqual(mount_call.args[0], "fuse2fs")
        self.project.close()
        self.assertEqual(self.command.call_args.args[0], "fusermount3")
        self.assertFalse(self.project.image.exists())
        self.assertFalse(self.project.mount.exists())

    def test_invalid_mount_limits_reject_startup_before_copy(self):
        for blocks, inodes, flags in ((300000, 25024, os.ST_NOEXEC), (400, 100000, os.ST_NOEXEC), (400, 25024, 0)):
            self.limits.f_flag = flags
            self.limits.f_blocks, self.limits.f_files = blocks, inodes
            with self.assertRaisesRegex(RuntimeError, "scratch filesystem"):
                self.project.prepare(None)
            self.assertFalse(self.work.exists())

    def test_capacity_allows_existing_projects_and_small_file_overhead(self):
        size = 512 * storage.MiB
        for limit in (size + 1024 * storage.MiB, size):
            capacity = storage.scratch_capacity(size, 25000, limit)
            self.assertGreater(capacity * .9, size + 25000 * 4096 + 8 * storage.MiB)

    @unittest.skipUnless(sys.platform == "linux", "requires Linux renameat2")
    def test_directory_and_file_permissions_are_private_on_repeated_promotion(self):
        legacy = self.host / "legacy"
        legacy.mkdir()
        (legacy / "a").write_text("old")
        legacy.chmod(0o555)
        self.project.prepare(None)
        self.assertEqual(mode(self.work / "legacy"), 0o700)
        self.work.chmod(0o777)
        folder = self.work / "readonly"
        folder.mkdir()
        (folder / "file").write_text("plain")
        (folder / "file").chmod(0o666)
        (folder / "script").write_text("executable")
        (folder / "script").chmod(0o755)
        folder.chmod(0o555)
        for text in ("first", "next"):
            (self.work / "other").write_text(text)
            self.assertEqual(self.project.promote(None, lambda: True), "ok")
            self.assertEqual((self.host / "other").read_text(), text)
            self.assertEqual(mode(self.host), 0o700)
            self.assertEqual(mode(self.host / "readonly"), 0o700)
            self.assertEqual(mode(self.host / "readonly/file"), 0o600)
            self.assertEqual(mode(self.host / "readonly/script"), 0o700)
            self.assertFalse(self.project.promotion.exists())

    def test_quota_rejection_restores_read_only_subdirectories_in_place(self):
        (self.host / "saved").write_text("snapshot")
        self.project.prepare(0)
        original = self.work.stat().st_ino
        folder = self.work / "folder"
        folder.mkdir()
        (folder / "file").write_text("rejected")
        folder.chmod(0o555)
        self.work.chmod(0o555)
        self.assertEqual(self.project.promote(0, lambda: True), "resourceStorageFull")
        self.project.restore()
        self.assertEqual(self.work.stat().st_ino, original)
        self.assertEqual(mode(self.work), 0o700)
        self.assertFalse(folder.exists())
        self.assertEqual((self.work / "saved").read_text(), "snapshot")

    def test_cleanup_and_restore_do_not_follow_links(self):
        self.project.prepare(None)
        marker = self.root / "outside"
        marker.mkdir(mode=0o755)
        original = mode(marker)
        (marker / "file").write_text("untouched")
        for operation in (self.project.restore, self.project.close):
            folder = self.work / "nested"
            folder.mkdir()
            (folder / "link").symlink_to(marker)
            with self.assertRaises(ValueError):
                self.project.promote(None, lambda: True)
            folder.chmod(0)
            operation()
            self.assertEqual((marker / "file").read_text(), "untouched")
            self.assertEqual(mode(marker), original)

    def test_sparse_growth_is_rejected_before_copy(self):
        self.project.prepare(None)
        with (self.work / "sparse").open("wb") as stream:
            stream.truncate(self.project.max_bytes + 1)
        self.assertEqual(self.project.promote(None, lambda: True), "resourceStorageFull")
        self.assertFalse((self.host / "sparse").exists())
        self.assertFalse(self.project.promotion.exists())

    @unittest.skipUnless(sys.platform == "linux", "requires Linux renameat2")
    def test_cleanup_failure_cannot_reverse_committed_status(self):
        self.project.prepare(None)
        target = self.host / "new"
        (self.work / "new").write_text("first")
        remove = storage.remove_tree

        def reject_after_swap(path):
            if target.exists():
                raise OSError("temporary failure")
            remove(path)

        with patch.object(storage, "remove_tree", side_effect=reject_after_swap), self.assertLogs(storage.logger):
            self.assertEqual(self.project.promote(None, lambda: True), "ok")
        self.assertEqual(target.read_text(), "first")
        self.assertTrue(self.project.promotion.exists())
        (self.work / "new").write_text("next")
        self.assertEqual(self.project.promote(None, lambda: True), "ok")
        self.assertEqual(target.read_text(), "next")
        self.assertFalse(self.project.promotion.exists())

    def test_timeout_discards_pending_copy_without_replacing_project(self):
        self.project.prepare(None)
        (self.work / "new").write_text("pending")
        # Even when the periodic poll is not due, recheck immediately before swapping.
        with patch.object(storage.time, "monotonic", return_value=1):
            self.assertEqual(self.project.promote(None, lambda: not self.project.promotion.exists()), "timeout")
        self.assertFalse((self.host / "new").exists())
        self.assertFalse(self.project.promotion.exists())

    def test_cancellation_interrupts_copy_before_the_file_is_complete(self):
        self.project.prepare(None)
        (self.work / "new").write_bytes(b"a" * storage.MiB)
        partial = self.project.promotion / "new"
        copied = []

        def allowed():
            if not partial.exists():
                return True
            copied.append(partial.stat().st_size)
            return False

        with patch.object(storage.time, "monotonic", side_effect=iter(range(100))):
            self.assertEqual(self.project.promote(None, allowed), "timeout")
        self.assertTrue(0 < copied[0] < storage.MiB)
        self.assertFalse((self.host / "new").exists())
        self.assertFalse(self.project.promotion.exists())
