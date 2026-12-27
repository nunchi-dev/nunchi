"""Analysis in a child process that may be killed.

A bundle that takes too long, or too much memory, costs its own process and nothing else. The
child reads the tar of one bundle after another, writes the documents into files and answers
over a pipe. It is warm: the package is imported before the first bundle arrives. The parent
kills it when a bundle takes too much time or memory, or after ``BUNDLES_PER_CHILD`` bundles, and
starts another.

The memory limit is ``RLIMIT_AS``, where the system has one that counts (Linux). Elsewhere only
the time is limited.
"""

from __future__ import annotations

import contextlib
import errno
import json
import multiprocessing
import signal
import sys
import threading
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from multiprocessing.connection import Connection
from pathlib import Path
from typing import Any, Final

from nunchi_analysis.worker.result import Record

__all__ = [
    "BUNDLES_PER_CHILD",
    "DISK",
    "Early",
    "Failed",
    "Outcome",
    "Sandbox",
    "Stopped",
    "Terms",
]

BUNDLES_PER_CHILD: Final = 200
_START_TIME: Final = 60.0
_MAX_ANSWER: Final = 4 * 1024 * 1024
_SLICE: Final = 0.25
DISK: Final = "disk"
"""The reason of a ``Failed`` that is no bundle's fault: the work directory takes no more."""
_DISK_ERRORS: Final = frozenset(
    getattr(errno, name)
    for name in ("ENOSPC", "EDQUOT", "EROFS", "EIO", "EMFILE", "ENFILE")
    if hasattr(errno, name)
)

_context = multiprocessing.get_context("spawn")  # no threads or sockets of the parent in a child
_processes = threading.Lock()
"""Held where multiprocessing looks at child processes: it waits for those of every thread."""


class Failed(Exception):
    """A bundle could not be analysed. ``reason`` is a word or two that hold nothing of the
    bundle: ``timeout``, ``memory``, ``crash``, ``disk``, ``bundle <code>`` or ``error <type>``.
    ``transient`` says whether another try may do better."""

    def __init__(self, reason: str, *, transient: bool) -> None:
        super().__init__(reason)
        self.reason = reason
        self.transient = transient


class Early(Exception):
    """The bundle holds no payload yet."""


class Stopped(Exception):
    """The worker stops: the analysis was given up."""


@dataclass(frozen=True, slots=True)
class Outcome:
    """A bundle's analysis: its parts, as files by the parts' names, its record, and the values
    behind the record's signal digests (``result.Analysis.values``)."""

    suite: str
    parts: Mapping[str, Path]
    record: Record
    values: Mapping[str, str] = field(default_factory=dict)

    def read(self) -> dict[str, bytes]:
        return {name: path.read_bytes() for name, path in self.parts.items()}


@dataclass(frozen=True, slots=True)
class Terms:
    """What a bundle's manifest says beside its evidence: until when it is kept, and where it
    comes from."""

    retain_until: str | None
    origin: str | None


class Sandbox:
    """One child process, started when it is needed. For one thread."""

    def __init__(self, memory: int = 0, stopping: Callable[[], bool] = lambda: False) -> None:
        self._memory = memory
        self._stopping = stopping
        self._process: Any = None
        self._pipe: Connection | None = None
        self._bundles = 0

    def start(self) -> None:
        """Starts the child, unless it runs."""
        with _processes:
            if self._process is not None and self._process.is_alive():
                return
        self.close()
        ours, theirs = _context.Pipe()
        # A daemon: should the worker end without closing it, it takes the child along.
        process = _context.Process(target=_child, args=(theirs, self._memory), daemon=True)
        with _processes:
            process.start()
        theirs.close()
        self._process, self._pipe, self._bundles = process, ours, 0

    def analyse(
        self,
        archive: Path,
        folder: Path,
        *,
        session_id: str,
        manifest: str,
        max_bytes: int,
        timeout: float,
        early: bool = True,
    ) -> Outcome:
        """Analyses the tar ``archive`` of the session's bundle with that manifest, with files in
        the existing directory ``folder``. Raises ``Failed``, ``Stopped``, or ``Early`` for a
        bundle without a payload, unless ``early`` ones are to be analysed, too."""
        job = {
            "archive": str(archive),
            "early": early,
            "folder": str(folder),
            "manifest": manifest,
            "maxBytes": max_bytes,
            "sessionId": session_id,
        }
        answer = self._ask(job, timeout)
        if answer.get("early"):
            raise Early
        return Outcome(
            suite=answer["suite"],
            parts={name: Path(path) for name, path in answer["parts"].items()},
            record=Record.from_dict(answer["record"]),
            values=answer.get("values", {}),
        )

    def terms(
        self,
        archive: Path,
        folder: Path,
        *,
        session_id: str,
        manifest: str,
        max_bytes: int,
        timeout: float,
    ) -> Terms:
        """Reads a bundle's manifest alone, like ``analyse``."""
        job = {
            "archive": str(archive),
            "folder": str(folder),
            "manifest": manifest,
            "maxBytes": max_bytes,
            "sessionId": session_id,
            "terms": True,
        }
        return Terms(**self._ask(job, timeout)["terms"])

    def _ask(self, job: Mapping[str, Any], timeout: float) -> dict[str, Any]:
        """Gives the child a bundle. Its answer, unless that is a failure."""
        self.start()
        assert self._pipe is not None
        try:
            if self._bundles == 0:
                self._answer(_START_TIME)  # it says when it is ready
            self._pipe.send_bytes(json.dumps(job).encode("utf-8"))
            answer = self._answer(timeout)
        except (EOFError, OSError):  # it died: out of memory, or killed
            self.close()
            raise Failed("crash", transient=True) from None
        except BaseException:
            self.close()
            raise
        self._bundles += 1
        failure = answer.get("failed")
        if failure == "memory" or self._bundles >= BUNDLES_PER_CHILD:
            self.close()
        if failure is not None:
            raise Failed(failure, transient=failure in ("memory", DISK, "error OSError"))
        return answer

    def _answer(self, timeout: float) -> dict[str, Any]:
        assert self._pipe is not None
        deadline = time.monotonic() + timeout
        while not self._stopping():
            left = deadline - time.monotonic()
            if self._pipe.poll(min(_SLICE, max(0.0, left))):
                return json.loads(self._pipe.recv_bytes(_MAX_ANSWER))
            if left <= 0:
                raise Failed("timeout", transient=True)
        raise Stopped

    def close(self) -> None:
        """Kills the child, if there is one."""
        process, pipe = self._process, self._pipe
        self._process = self._pipe = None
        if pipe is not None:
            pipe.close()
        if process is not None:
            with _processes:
                process.kill()
                process.join()
                process.close()


# ── In the child ────────────────────────────────────────────────────────────────────────────────


def _limit(memory: int) -> None:
    with contextlib.suppress(ValueError, OSError):  # ^C reaches the whole group: the parent's job
        signal.signal(signal.SIGINT, signal.SIG_IGN)
    if sys.platform == "linux":
        import resource

        if memory:
            _, hard = resource.getrlimit(resource.RLIMIT_AS)
            limit = memory if hard == resource.RLIM_INFINITY else min(memory, hard)
            resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
        # A container that runs out of memory loses this process first.
        with contextlib.suppress(OSError):
            Path("/proc/self/oom_score_adj").write_text("1000", encoding="ascii")


def _failure(error: Exception) -> str:
    """What went wrong, without the error's message: that may hold a raw value."""
    if isinstance(error, MemoryError):
        return "memory"
    if isinstance(error, OSError) and error.errno in _DISK_ERRORS:
        return DISK
    return f"error {type(error).__name__}"


def _child(pipe: Connection, memory: int) -> None:
    _limit(memory)
    from nunchi_analysis.worker import bundletar, result

    pipe.send_bytes(b"{}")
    while True:
        try:
            job = json.loads(pipe.recv_bytes())
        except (EOFError, OSError):  # the parent is gone
            return
        try:
            answer = _run(job, bundletar, result)
        except bundletar.BundleRejected as error:
            answer = {"failed": f"bundle {error.code}"}
        except Exception as error:
            answer = {"failed": _failure(error)}
        pipe.send_bytes(json.dumps(answer).encode("utf-8"))


def _run(job: Mapping[str, Any], bundletar: Any, result: Any) -> dict[str, Any]:
    folder, archive = Path(job["folder"]), Path(job["archive"])
    bundle = folder / "bundle"
    bundletar.unpack(
        archive,
        bundle,
        session_id=job["sessionId"],
        manifest_digest=job["manifest"],
        max_bytes=job["maxBytes"],
    )
    archive.unlink()  # its room may be memory
    if job.get("terms"):
        retain_until, origin = bundletar.terms(bundle)
        return {"terms": {"retain_until": retain_until, "origin": origin}}
    if not job["early"] and not bundletar.has_payload(bundle):
        return {"early": True}
    analysis = result.analyse(bundle)
    parts: dict[str, str] = {}
    for number, (name, data) in enumerate(sorted(analysis.parts.items())):
        path = folder / f"part-{number}.json"
        path.write_bytes(data)
        parts[name] = str(path)
    return {
        "parts": parts,
        "record": analysis.record.as_dict(),
        "suite": analysis.suite,
        "values": dict(analysis.values),
    }
