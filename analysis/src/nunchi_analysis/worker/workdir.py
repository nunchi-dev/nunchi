"""Where bundles lie while they are analysed: a private directory that does not outlive the worker.

A bundle is personal data that the server deletes at the end of its retention, so no copy may
stay behind, not even when a worker is killed. Each worker has a directory of its own, whose lock
it holds while it lives, and the next worker removes the directories whose lock nobody holds. Put
them on a memory file system (the container image's ``/tmp`` with ``--tmpfs``), and no bundle
reaches a disk at all.
"""

from __future__ import annotations

import contextlib
import itertools
import os
import secrets
import shutil
import stat
import sys
import tempfile
from collections.abc import Iterator
from pathlib import Path
from typing import IO, Any

from nunchi_analysis.worker.client import ConfigError

__all__ = ["WorkDir"]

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
    if directory is None:
        user = os.getuid() if hasattr(os, "getuid") else "user"
        directory = Path(tempfile.gettempdir()) / f"nunchi-analysis-worker-{user}"
    try:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = directory.lstat()
    except OSError as error:
        raise ConfigError(f"the work directory {directory} cannot be used: {error}") from None
    if hasattr(os, "getuid") and (
        not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077
    ):  # a name in /tmp can be taken by anyone
        raise ConfigError(
            f"the work directory {directory} must be a directory of this user, with mode 0700"
        )
    return directory


class WorkDir:
    """This worker's directory, below ``directory`` or the system's temporary directory."""

    def __init__(self, directory: Path | None = None) -> None:
        base = _base(directory)
        try:
            with (base / "lock").open("ab") as starting:
                _lock(starting, wait=True)  # one worker at a time from here
                for lock in base.glob("run-*.lock"):
                    self._remove_if_dead(lock)
                name = f"run-{secrets.token_hex(8)}"
                self._lock_path = base / f"{name}.lock"
                self._lock_file: Any = self._lock_path.open("ab")
                _lock(self._lock_file, wait=False)
                self.path = base / name
                self.path.mkdir(mode=0o700)
        except OSError as error:
            raise ConfigError(f"the work directory {base} cannot be used: {error}") from None
        self._numbers = itertools.count(1)

    @staticmethod
    def _remove_if_dead(lock: Path) -> None:
        with contextlib.suppress(OSError):
            with lock.open("ab") as file:
                if not _lock(file, wait=False):
                    return
                shutil.rmtree(lock.with_suffix(""), ignore_errors=True)
            lock.unlink()

    @contextlib.contextmanager
    def folder(self) -> Iterator[Path]:
        """A new directory for one bundle, removed with all it holds."""
        path = self.path / f"job-{next(self._numbers)}"
        path.mkdir(mode=0o700)
        try:
            yield path
        finally:
            shutil.rmtree(path, ignore_errors=True)

    def close(self) -> None:
        shutil.rmtree(self.path, ignore_errors=True)
        self._lock_file.close()
        with contextlib.suppress(OSError):
            self._lock_path.unlink()
