"""Bounded output filesystems for individual chat runs."""

import os
import pathlib
import re
import stat
import subprocess
import threading
import time

ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
DEFAULT_MIB = 128
DEFAULT_INODES = 4096
WORKSPACE_IMAGES = 3


def checked_directory(path):
    path.mkdir(mode=0o700, exist_ok=True)
    entry = path.lstat()
    if not stat.S_ISDIR(entry.st_mode) or entry.st_uid != os.getuid() or entry.st_mode & 0o077:
        raise ValueError("Expected a private staging directory")


def run_command(*args):
    result = subprocess.run(args, capture_output=True, text=True, timeout=12, check=False)
    if result.returncode:
        raise RuntimeError(f"{args[0]}: {result.stderr.strip()[:300]}")


class StagingFull(Exception):
    status = "resourceSandboxStorageFull"


class InodesFull(StagingFull):
    status = "resourceSandboxInodesFull"


class Staging:
    def __init__(self, root):
        self.root = pathlib.Path(root)
        checked_directory(self.root)
        self.lock = threading.Lock()

    def locations(self, workspace, run):
        if not all(isinstance(value, str) and ID.fullmatch(value) for value in (workspace, run)):
            raise ValueError("Invalid staging identity")
        directory = self.root / workspace
        return directory, directory / run, directory / (run + ".ext2")

    def prepare(self, workspace, run, retained=WORKSPACE_IMAGES, *, mib=DEFAULT_MIB, inodes=DEFAULT_INODES):
        if type(mib) is not int or not 4 <= mib <= 512:
            raise ValueError("Invalid staging capacity")
        if type(inodes) is not int or not 64 <= inodes <= 8192:
            raise ValueError("Invalid staging inode count")
        capacity = mib * 1024 * 1024
        # ext2 rounds inode tables to whole blocks per group. Never round above policy.
        groups = (mib + 127) // 128
        quantum = groups * 16
        count = inodes // quantum * quantum
        directory, target, image = self.locations(workspace, run)
        with self.lock:
            checked_directory(directory)
            if not target.is_mount():
                checked_directory(target)
            if not image.exists():
                if sum(1 for _ in directory.glob("*.ext2")) >= retained:
                    raise StagingFull("Workspace staging capacity exhausted")
                with image.open("xb") as stream:
                    stream.truncate(capacity)
                try:
                    run_command("mke2fs", "-q", "-t", "ext2", "-F", "-m", "0", "-b", "4096", "-I", "256", "-N", str(count),
                                "-E", f"root_owner={os.getuid()}:{os.getgid()}", str(image))
                except (OSError, RuntimeError, subprocess.SubprocessError):
                    image.unlink(missing_ok=True)
                    raise
            # Kernel default_permissions enforces UID checks. Avoid a second
            # fuse2fs check on Git creating a read-only object for writing.
            if not target.is_mount():
                run_command("fuse2fs", "-o", "rw,allow_other,default_permissions,fakeroot,nodev,nosuid,noexec",
                            str(image), str(target))
            if target.stat().st_uid != os.getuid():
                raise RuntimeError("Unexpected output filesystem owner")
            limits = os.statvfs(target)
            if not target.is_mount() or not (limits.f_flag & os.ST_NOEXEC):
                raise RuntimeError("Expected noexec staging mount")
            if image.stat().st_size > capacity or limits.f_blocks * limits.f_frsize > capacity:
                raise StagingFull("Temporary storage limit exceeded")
            if limits.f_files > inodes:
                raise InodesFull("Temporary inode limit exceeded")
            return target

    def discard(self, workspace, run):
        directory, target, image = self.locations(workspace, run)
        with self.lock:
            if target.is_mount():
                run_command("fusermount3", "-u", str(target))
            if target.exists():
                target.rmdir()
            image.unlink(missing_ok=True)
            if directory.exists() and not any(directory.iterdir()):
                directory.rmdir()

    def expired(self):
        cutoff = time.time() - 24 * 60 * 60
        for image in self.root.glob("*/*.ext2"):
            try:
                expired = image.stat().st_mtime < cutoff
            except FileNotFoundError:
                continue
            if expired:
                yield image.parent.name, image.stem
