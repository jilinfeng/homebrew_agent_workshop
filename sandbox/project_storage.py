"""Promote sandbox project writes only after checking the workspace allowance."""

import ctypes
import errno
import hashlib
import logging
import os
import shutil
import stat
import time

from staging import checked_directory, run_command

logger = logging.getLogger(__name__)
MiB = 1024 * 1024
MAX_ENTRIES = 25000
BLOCK_SIZE = 4096
INODES = MAX_ENTRIES + 16  # Includes reserved ext2 inodes and the files directory.


class StorageFull(Exception):
    pass


class PromotionExpired(Exception):
    pass


def stream_file(path, consume, check):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        while chunk := stream.read(256 * 1024):
            consume(chunk)
            if check:
                check()


def inspect_tree(path, max_bytes=None, check=None):
    digest = hashlib.sha256()
    total = 0
    entries = 0

    def visit(folder, depth):
        nonlocal total, entries
        mode = os.lstat(folder).st_mode
        if not stat.S_ISDIR(mode):
            raise ValueError("Expected a project directory")
        digest.update(repr(mode).encode())
        with os.scandir(folder) as children:
            pending = []
            for child in children:
                if check:
                    check()
                entries += 1
                if entries > MAX_ENTRIES or depth > 24:
                    raise ValueError("Project working directory exceeds the supported tree size")
                pending.append(child)
            for entry in sorted(pending, key=lambda child: child.name):
                if check:
                    check()
                info = entry.stat(follow_symlinks=False)
                digest.update(repr((entry.name, info.st_mode, info.st_ino, info.st_ctime_ns, info.st_size)).encode())
                if stat.S_ISDIR(info.st_mode) and entry.name.lower() != ".git":
                    visit(entry.path, depth + 1)
                elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and entry.name.lower() != ".git":
                    total += info.st_size
                    if max_bytes is not None and total > max_bytes:
                        raise StorageFull
                    content = hashlib.sha256()
                    stream_file(entry.path, content.update, check)
                    digest.update(content.digest())
                else:
                    raise ValueError("Project working directory contains a linked or unsupported file")
        digest.update(b"\x00")

    visit(path, 0)
    return total, digest.digest(), entries


def scratch_capacity(size, entries, limit):
    # Small files and directories can each occupy a block, even when the
    # application counts only a few logical bytes. Reserve space for inode
    # tables, directory entries and fuse2fs's 10% free space margin.
    occupied = size + entries * (BLOCK_SIZE + 512)
    required = occupied + occupied // 8 + 8 * MiB
    return max(required, limit + max(8 * MiB, limit // 20))


def copy_project(source, destination, *, existing=False, check=None):
    # The caller holds the storage lock and the sandbox is paused. Do not
    # transfer permissions, ACLs or other extended attributes from /work.
    if not stat.S_ISDIR(source.lstat().st_mode):
        raise ValueError("Expected a project directory")
    destination.mkdir(mode=0o700, exist_ok=existing)
    with os.scandir(source) as children:
        for child in children:
            if check:
                check()
            target = destination / child.name
            info = child.stat(follow_symlinks=False)
            if stat.S_ISDIR(info.st_mode):
                copy_project(source / child.name, target, check=check)
            elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                with target.open("xb") as output:
                    os.fchmod(output.fileno(), 0o700 if info.st_mode & stat.S_IXUSR else 0o600)
                    stream_file(child.path, output.write, check)
            else:
                raise ValueError("Project working directory contains a linked or unsupported file")


def clear_directory(path):
    # The root is a live bind mount during restore. Keep its inode in place.
    if not stat.S_ISDIR(path.lstat().st_mode):
        raise ValueError("Expected a project directory")
    os.chmod(path, 0o700, follow_symlinks=False)
    for child in path.iterdir():
        if stat.S_ISDIR(child.lstat().st_mode):
            remove_tree(child)
        else:
            child.unlink()


def remove_tree(path):
    try:
        shutil.rmtree(path)
    except FileNotFoundError:
        pass
    except PermissionError:
        # Legacy projects and rejected writes may contain non-writable trees.
        clear_directory(path)
        path.rmdir()


def exchange_directories(target, replacement):
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    if rename(-100, os.fsencode(target), -100, os.fsencode(replacement), 2):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


class ProjectStorage:
    def __init__(self, target, image, mount, promotion):
        self.target = target
        self.image = image
        self.mount = mount
        self.path = mount / "files"
        self.promotion = promotion
        self.before = None
        self.sandbox = None
        self.capacity = None

    def prepare(self, limit):
        self.close()
        size, self.before, entries = inspect_tree(self.target)
        checked_directory(self.mount)
        # Sparse files can exceed the backing image's capacity when copied.
        # Check logical bytes before hashing or copying sandbox output.
        self.max_bytes = size + 1024 * MiB if limit is None else max(size, limit)
        self.capacity = scratch_capacity(size, entries, self.max_bytes)
        with self.image.open("xb") as stream:
            stream.truncate(self.capacity)
        run_command("mke2fs", "-q", "-t", "ext2", "-F", "-m", "0", "-b", str(BLOCK_SIZE), "-N", str(INODES),
                    "-E", f"root_owner={os.getuid()}:{os.getgid()}", str(self.image))
        run_command("fuse2fs", "-o", "rw,allow_other,default_permissions,fakeroot,nodev,nosuid,noexec",
                    str(self.image), str(self.mount))
        limits = os.statvfs(self.mount)
        # mke2fs rounds requested inode counts up to whole tables per block group.
        groups = (self.capacity + 128 * MiB - 1) // (128 * MiB)
        if (not self.mount.is_mount() or self.mount.stat().st_uid != os.getuid()
                or not (limits.f_flag & os.ST_NOEXEC)
                or not 0 < limits.f_blocks * limits.f_frsize <= self.capacity
                or not INODES <= limits.f_files <= INODES + groups * 32):
            raise RuntimeError("Could not verify project scratch filesystem")
        copy_project(self.target, self.path)
        self.sandbox = inspect_tree(self.path)[1]

    def promote(self, available, allowed):
        next_check = 0

        def check(*, force=False):
            nonlocal next_check
            now = time.monotonic()
            if force or now >= next_check:
                if not allowed():
                    raise PromotionExpired
                next_check = now + .1

        try:
            check(force=True)
            return self._promote(available, check)
        except PromotionExpired:
            return "timeout"

    def _promote(self, available, check):
        previous_size, previous, _ = inspect_tree(self.target, check=check)
        if previous != self.before:
            return "workDirectoryChanged"
        # Sparse files must not expand beyond the scratch bound when copied out.
        try:
            ceiling = self.max_bytes if available is None else min(self.max_bytes, previous_size + available)
            _, modified, _ = inspect_tree(self.path, ceiling, check)
        except StorageFull:
            return "resourceStorageFull"
        if modified == self.sandbox:
            return "ok"
        check(force=True)
        try:
            checked_directory(self.promotion.parent.parent)
            checked_directory(self.promotion.parent)
            remove_tree(self.promotion)
            return self._exchange(check, modified)
        except OSError as error:
            if error.errno not in (errno.ENOSPC, errno.EDQUOT):
                raise
            return "resourceStorageFull"

    def _exchange(self, check, modified):
        try:
            copy_project(self.path, self.promotion, check=check)
            # Only the root changes ctime during exchange. Its ctime is not
            # part of the digest, so all fallible inspection can precede commit.
            promoted = inspect_tree(self.promotion, check=check)[1]
            check(force=True)
            exchange_directories(self.target, self.promotion)
            self.before = promoted
            self.sandbox = modified
        finally:
            try:
                remove_tree(self.promotion)
            except OSError:
                # Retry at the next promotion or close without masking a commit.
                logger.exception("Could not remove temporary project copy")
        return "ok"

    def restore(self):
        clear_directory(self.path)
        copy_project(self.target, self.path, existing=True)
        self.sandbox = inspect_tree(self.path)[1]

    def close(self):
        if self.mount.is_mount():
            run_command("fusermount3", "-u", str(self.mount))
        remove_tree(self.mount)
        self.image.unlink(missing_ok=True)
        if self.promotion:
            remove_tree(self.promotion)
