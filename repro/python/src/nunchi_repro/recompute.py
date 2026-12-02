"""Recompute: rebuild a bundle's derived files from its raw files and compare them bit-for-bit.

Every file under ``derived/`` is a pure function of the raw files and the algorithm versions in
``manifest.algorithms`` (ADR 0002). Each derived file has exactly one producer, the component that
wrote it at ingest time (proposal: ``docs/proposals/W6-contract.md``, item 3):

- ``analysis``: the Python analysis package (track W5) for client-side derivations;
- ``replay``: the Go capture code (track W3) through ``nunchi-replay recompute`` for network
  derivations, so that capture and recompute run the same code.

A producer that is not installed is reported as unavailable, and the files it owns as
``not-recomputed``; they fail the run only with ``strict``.
"""

from __future__ import annotations

import fnmatch
import importlib
import json
import shutil
import subprocess
import tempfile
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol

from nunchi_repro.bundle import Bundle, VerifyReport, file_digest
from nunchi_repro.canonical import canonical_bytes
from nunchi_repro.diff import Change, json_changes

__all__ = [
    "AnalysisProducer",
    "CommandProducer",
    "FileResult",
    "Producer",
    "RecomputeReport",
    "default_producers",
    "parse_algorithm_overrides",
    "recompute",
]


class Producer(Protocol):
    """Rebuilds the derived files it owns."""

    name: str

    def unavailable(self) -> str | None:
        """Why the producer cannot run here, or ``None`` when it can."""
        ...

    def owns(self, path: str) -> bool: ...

    def recompute(self, bundle: Bundle, algorithms: Mapping[str, str]) -> dict[str, bytes]:
        """Returns the recomputed derived files, keyed by bundle path."""
        ...


def _as_bytes(value: Any) -> bytes:
    if isinstance(value, bytes):
        return value
    if isinstance(value, str):
        return value.encode("utf-8")
    return canonical_bytes(value) + b"\n"


@dataclass
class AnalysisProducer:
    """Client-side derivations from ``nunchi_analysis.recompute`` (track W5).

    Expected API (see the proposal): ``OWNED`` lists the derived paths (glob patterns allowed) and
    ``recompute(bundle_dir, algorithms)`` returns ``{path: bytes}``. Until W5 publishes it, the
    producer reports itself unavailable.
    """

    name: str = "analysis"
    module: str = "nunchi_analysis.recompute"
    patterns: tuple[str, ...] = ("derived/fingerprints.json", "derived/anomalies.json")

    def _load(self) -> Any:
        return importlib.import_module(self.module)

    def unavailable(self) -> str | None:
        try:
            module = self._load()
        except ImportError:
            return f"{self.module} is not available yet (track W5)"
        if not callable(getattr(module, "recompute", None)):
            return f"{self.module} has no recompute()"
        return None

    def owns(self, path: str) -> bool:
        patterns = self.patterns
        if self.unavailable() is None:
            patterns = tuple(getattr(self._load(), "OWNED", patterns))
        return any(fnmatch.fnmatchcase(path, pattern) for pattern in patterns)

    def recompute(self, bundle: Bundle, algorithms: Mapping[str, str]) -> dict[str, bytes]:
        produced = self._load().recompute(bundle.root, dict(algorithms))
        return {str(path): _as_bytes(data) for path, data in produced.items()}


@dataclass
class CommandProducer:
    """Runs an external recompute command that writes derived files into an output directory.

    ``command`` is an argument list in which ``{bundle}`` and ``{out}`` are substituted and
    ``{algo}`` expands to one ``name=version`` argument per algorithm.
    """

    name: str
    command: Sequence[str]
    patterns: tuple[str, ...]
    runner: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run

    def unavailable(self) -> str | None:
        if not self.command:
            return "no command configured"
        if shutil.which(self.command[0]) is None and not Path(self.command[0]).is_file():
            return f"{self.command[0]} not found"
        return None

    def owns(self, path: str) -> bool:
        return any(fnmatch.fnmatchcase(path, pattern) for pattern in self.patterns)

    def recompute(self, bundle: Bundle, algorithms: Mapping[str, str]) -> dict[str, bytes]:
        with tempfile.TemporaryDirectory(prefix="nunchi-recompute-") as out:
            args: list[str] = []
            for part in self.command:
                if part == "{algo}":
                    args.extend(f"{name}={version}" for name, version in sorted(algorithms.items()))
                else:
                    args.append(part.replace("{bundle}", str(bundle.root)).replace("{out}", out))
            completed = self.runner(args, capture_output=True, text=True, check=False)
            if completed.returncode != 0:
                raise RuntimeError(
                    f"{self.name}: {' '.join(args)} exited {completed.returncode}: "
                    f"{completed.stderr.strip()}"
                )
            root = Path(out)
            return {
                item.relative_to(root).as_posix(): item.read_bytes()
                for item in sorted(root.rglob("*"))
                if item.is_file()
            }


def default_producers(replay_bin: str = "nunchi-replay") -> list[Producer]:
    return [
        AnalysisProducer(),
        CommandProducer(
            name="replay",
            command=(replay_bin, "recompute", "-bundle", "{bundle}", "-out", "{out}"),
            patterns=("derived/network.json",),
        ),
    ]


@dataclass(frozen=True, slots=True)
class FileResult:
    path: str
    # match | mismatch | not-recomputed | not-stored | error
    status: str
    producer: str | None = None
    stored: str | None = None
    recomputed: str | None = None
    changes: tuple[Change, ...] = ()
    detail: str = ""


@dataclass(frozen=True)
class RecomputeReport:
    verify: VerifyReport
    algorithms: dict[str, str]
    files: tuple[FileResult, ...]
    unavailable: dict[str, str] = field(default_factory=dict)

    def ok(self, *, strict: bool = False) -> bool:
        bad = {"mismatch", "error", "not-stored"}
        if strict:
            bad.add("not-recomputed")
        return self.verify.ok and not any(item.status in bad for item in self.files)

    def to_json(self) -> dict[str, Any]:
        return {
            "integrity": {
                "ok": self.verify.ok,
                "merkleRoot": self.verify.merkle_root,
                "problems": [str(problem) for problem in self.verify.problems],
            },
            "algorithms": self.algorithms,
            "unavailable": self.unavailable,
            "files": [
                {
                    "path": item.path,
                    "status": item.status,
                    "producer": item.producer,
                    "stored": item.stored,
                    "recomputed": item.recomputed,
                    "detail": item.detail,
                    "changes": [
                        {"path": c.path, "kind": c.kind, "before": c.before, "after": c.after}
                        for c in item.changes
                    ],
                }
                for item in self.files
            ],
        }

    def render(self) -> str:
        lines = [
            f"integrity: {'ok' if self.verify.ok else 'FAILED'} "
            f"({self.verify.files} files, merkle root {self.verify.merkle_root})"
        ]
        lines.extend(f"  {problem}" for problem in self.verify.problems)
        for name, reason in sorted(self.unavailable.items()):
            lines.append(f"producer {name}: unavailable ({reason})")
        if not self.files:
            lines.append("no derived files to recompute")
        for item in self.files:
            suffix = f" [{item.producer}]" if item.producer else ""
            detail = f": {item.detail}" if item.detail else ""
            lines.append(f"{item.status:>14}  {item.path}{suffix}{detail}")
            lines.extend("                  " + change.describe() for change in item.changes)
        return "\n".join(lines)


def parse_algorithm_overrides(values: Sequence[str]) -> dict[str, str]:
    overrides = {}
    for value in values:
        name, sep, version = value.partition("=")
        if not sep or not name or not version:
            raise ValueError(f"--algo expects name=version, got {value!r}")
        overrides[name] = version
    return overrides


def recompute(
    bundle: Bundle,
    producers: Sequence[Producer],
    *,
    algorithms: Mapping[str, str] | None = None,
    out: Path | None = None,
) -> RecomputeReport:
    """Verifies integrity, recomputes every derived file and compares it with the stored one."""
    verify = bundle.verify()
    effective = dict(bundle.manifest.get("algorithms", {})) | dict(algorithms or {})
    stored = {path for path in bundle.file_entries if path.startswith("derived/")}
    unavailable: dict[str, str] = {}
    produced: dict[str, tuple[str, bytes]] = {}
    errors: dict[str, str] = {}
    for producer in producers:
        reason = producer.unavailable()
        if reason is not None:
            unavailable[producer.name] = reason
            continue
        try:
            files = producer.recompute(bundle, effective)
        except Exception as error:  # surfaced per file, never hides other producers' results
            for path in stored:
                if producer.owns(path):
                    errors[path] = f"{producer.name}: {error}"
            continue
        for path, data in files.items():
            produced[path] = (producer.name, data)

    results = []
    for path in sorted(stored | produced.keys()):
        entry = bundle.file_entries.get(path)
        owner = next((p.name for p in producers if p.owns(path)), None)
        if path in errors:
            results.append(
                FileResult(path, "error", owner, entry and entry["sha256"], None, (), errors[path])
            )
            continue
        if path not in produced:
            reason = unavailable.get(owner or "", "no producer owns this file")
            results.append(
                FileResult(
                    path, "not-recomputed", owner, entry["sha256"] if entry else None, detail=reason
                )
            )
            continue
        name, data = produced[path]
        recomputed = file_digest(data)
        if entry is None:
            results.append(
                FileResult(
                    path,
                    "not-stored",
                    name,
                    None,
                    recomputed,
                    detail="recomputed but absent from the bundle",
                )
            )
            continue
        if recomputed == entry["sha256"]:
            results.append(FileResult(path, "match", name, entry["sha256"], recomputed))
            continue
        changes: tuple[Change, ...] = ()
        detail = "bytes differ"
        try:
            changes = tuple(json_changes(json.loads(bundle.read(path)), json.loads(data)))
            if not changes:
                detail = "bytes differ, same JSON value (serialisation differs)"
        except (ValueError, UnicodeDecodeError):
            pass
        results.append(
            FileResult(path, "mismatch", name, entry["sha256"], recomputed, changes, detail)
        )
    if out is not None:
        for path, (_, data) in produced.items():
            target = out / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
    return RecomputeReport(verify, effective, tuple(results), unavailable)
