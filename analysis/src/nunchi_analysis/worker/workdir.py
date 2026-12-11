"""Where bundles lie while they are analysed: a private directory that does not outlive the worker.

A bundle is personal data that the server deletes at the end of its retention, so no copy may
stay behind, not even when a worker is killed. Each worker has a directory of its own, whose lock
it holds while it lives, and the next worker removes the directories whose lock nobody holds, or
that have none and rested for an hour: the lock of a worker that lives may have been removed by
somebody else, but a worker that lives touches its directory (``touch``). Nothing else in the
directory that holds them is touched: their names are a worker's alone. A lock goes after its
directory: one that cannot be removed, since a file in it is still open, is left to the next
worker. Put them on a memory file system (the container image's
``/tmp`` with ``--tmpfs``), and no bundle reaches a disk at all.
"""

from __future__ import annotations

import contextlib
import errno
import itertools
import logging
import os
import re
import secrets
import shutil
import stat
import sys
import tempfile
import time
from collections.abc import Iterator
from pathlib import Path
from typing import IO, Any, Final

from nunchi_analysis.worker.client import ConfigError

__all__ = ["WorkDir"]

log = logging.getLogger(__name__)

_PREFIX: Final = "nunchi-run-"
_NAME: Final = re.compile(rf"{_PREFIX}[0-9a-f]{{16}}")
"""What a worker calls its directory. The lock's name is the same with ``.lock`` behind it."""
_REST: Final = 3600.0

if sys.platform == "win32":
    import msvcrt

    def _lock(file: IO[bytes], *, wait: bool) -> bool:
        try:
            msvcrt.locking(file.fileno(), msvcrt.LK_LOCK if wait else msvcrt.LK_NBLCK, 1)
        except OSError:
            return False
        return True
else:
    import fcntl

    def _lock(file: IO[bytes], *, wait: bool) -> bool:
        try:
            fcntl.flock(file, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
        except OSError:
            return False
        return True


def _base(directory: Path | None) -> Path:
    """The directory of every worker's directory, which nobody else can read."""
    user = os.getuid() if hasattr(os, "getuid") else "user"
    try:
        if directory is None:
            directory = Path(tempfile.gettempdir()) / f"nunchi-analysis-worker-{user}"
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = directory.lstat()
    except OSError as error:
        raise ConfigError(f"the work directory cannot be used: {error}") from None
    if hasattr(os, "getuid") and (
        not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077
    ):  # a name in /tmp can be taken by anyone
        raise ConfigError(
            f"the work directory {directory} must be a directory of this user, with mode 0700"
        )
    return directory


def _lock_of(directory: Path) -> Path:
    return directory.with_name(f"{directory.name}.lock")


def _removed(directory: Path) -> bool:
    """Removes a directory with all it holds. Whether it is gone."""
    shutil.rmtree(directory, ignore_errors=True)
    return not os.path.lexists(directory)


def _remove_left_over(directory: Path) -> bool:
    """Removes the directory of a worker that is gone. Whether it is gone, too."""
    if not os.path.lexists(directory):
        return True
    gone = _removed(directory)
    if gone:
        log.info("removed %s, which an earlier worker left behind", directory)
    return gone


def _changed(directory: Path) -> float:
    """When something in the directory was changed last; now, if that cannot be told."""
    newest = 0.0
    try:
        for path in (directory, *directory.rglob("*")):
            newest = max(newest, path.lstat().st_mtime)
    except OSError:
        return time.time()
    return newest


class WorkDir:
    """This worker's directory, below ``directory`` or the system's temporary directory."""

    def __init__(self, directory: Path | None = None) -> None:
        base = _base(directory)
        try:
            with (base / "lock").open("ab") as starting:
                _lock(starting, wait=True)  # one worker at a time from here
                for path in sorted(base.iterdir()):
                    if path.suffix == ".lock" and _NAME.fullmatch(path.stem):
                        self._remove_if_dead(path)
                    elif (
                        _NAME.fullmatch(path.name)
                        and not _lock_of(path).exists()
                        and time.time() - _changed(path) > _REST
                    ):
                        _remove_left_over(path)
                name = f"{_PREFIX}{secrets.token_hex(8)}"
                self.path = base / name
                self._lock_file: Any = _lock_of(self.path).open("ab")
                _lock(self._lock_file, wait=False)
                self.path.mkdir(mode=0o700)
        except OSError as error:
            raise ConfigError(f"the work directory {base} cannot be used: {error}") from None
        self._numbers = itertools.count(1)

    @staticmethod
    def _remove_if_dead(lock: Path) -> None:
        with contextlib.suppress(OSError):
            with lock.open("ab") as file:
                if not _lock(file, wait=False) or not _remove_left_over(lock.with_suffix("")):
                    return
            lock.unlink()

    @contextlib.contextmanager
    def folder(self) -> Iterator[Path]:
        """A new directory for one bundle, removed with all it holds."""
        path = self.path / f"job-{next(self._numbers)}"
        try:
            path.mkdir(mode=0o700)
        except FileNotFoundError:  # somebody has tidied up
            self._make_again()
            path.mkdir(mode=0o700)
        try:
            yield path
        finally:
            shutil.rmtree(path, ignore_errors=True)

    def _make_again(self) -> None:
        try:
            _base(self.path.parent)
        except ConfigError as error:
            raise OSError(errno.EACCES, str(error)) from None
        self.path.mkdir(mode=0o700, exist_ok=True)

    def touch(self) -> None:
        """Shows everybody who removes what is old that the directory is in use."""
        for path in (self.path, _lock_of(self.path)):
            with contextlib.suppress(OSError):
                os.utime(path)

    def close(self) -> None:
        gone = _removed(self.path)
        self._lock_file.close()
        if not gone:
            log.warning("a file in %s is still open: the next worker removes it", self.path)
            return
        with contextlib.suppress(OSError):
            _lock_of(self.path).unlink()
