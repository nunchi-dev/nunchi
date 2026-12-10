"""Recompute: rebuild a bundle's derived files from its raw files and compare them bit-for-bit.

Every file under ``derived/`` is a pure function of the raw files and the algorithm ids recorded
in the bundle (ADR 0002). Each derived file has exactly one writer, which also rebuilds it
(``docs/specs/evidence-bundle.md``, "Derived documents"):

- ``replay``: the Go capture code through ``nunchi-replay recompute`` for
  ``derived/network.json``, so that capture and recompute run the same code;
- ``analysis``: ``nunchi_analysis.recompute`` (track W5) for ``derived/fingerprints.json``,
  ``derived/anomalies.json`` and ``derived/adapters.json``, with the suite recorded in the bundle.

Producers run in that order: the analysis pipeline reads the network adapter outputs, so it gets
the recomputed ``derived/network.json`` through a working copy of the bundle.

A run fails when a stored file differs from its recomputation, when a producer raises, or when an
``--algo`` override was not applied by any producer. Derived files are optional caches, so a
producer that is not installed (its files are ``not-recomputed``) and a recomputed file the bundle
does not store (``not-stored``) fail the run only with ``strict``. Running out of memory is no
failure of the run: it says nothing about the bundle, so the error is raised instead.
"""

from __future__ import annotations

import fnmatch
import importlib
import re
import shutil
import subprocess
import tempfile
from collections.abc import Callable, Mapping, Sequence
from contextlib import ExitStack
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol

from nunchi_repro.bundle import (
    MANIFEST,
    Bundle,
    BundleError,
    OutOfMemoryError,
    VerifyReport,
    file_digest,
    parse_json,
)
from nunchi_repro.canonical import canonical_bytes
from nunchi_repro.diff import Change, json_changes
from nunchi_repro.terminal import printable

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

FINGERPRINTS = "derived/fingerprints.json"
# The analysis pipeline's files. A suite without rules or adapters (derive-v1) writes the first.
ANALYSIS_FILES = (FINGERPRINTS, "derived/anomalies.json", "derived/adapters.json")
# Algorithm ids and suites (docs/specs/evidence-bundle.md): <name>-v<N>.
ALGORITHM_ID = re.compile(r"^[a-z0-9]+([.-][a-z0-9]+)*-v[1-9][0-9]*$")
SUITE = re.compile(r"^derive-v[1-9][0-9]*$")
# Names of manifest.algorithms entries, "slot or output name" in the spec: outputs (ja4), slots of
# the analysis suite (signalHash, norm:*, norm:env.navigator, env.screen:taskbarInsets) and suite.
# They reach nunchi-replay's command line after "--", so a name still starts with a letter and holds
# no "=", whitespace or control character.
ALGORITHM_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9_.:*-]*$")


def check_algorithms(algorithms: Mapping[Any, Any], source: str) -> None:
    """Refuses entries whose name is not a slot or output name or whose value is not an id."""
    for name, version in algorithms.items():
        if not isinstance(name, str) or not ALGORITHM_NAME.fullmatch(name):
            raise ValueError(f"{source}: {name!r} is not a slot or output name")
        if not isinstance(version, str) or not ALGORITHM_ID.fullmatch(version):
            raise ValueError(f"{source}: {name} has no valid algorithm id ({version!r})")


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
    """Analysis derivations through ``nunchi_analysis.recompute`` (track W5, analysis/docs/api.md).

    Calls ``recompute(bundle_dir, suite=...)`` and takes ``Derived.files()``. The suite is, in
    order: an explicit override (``--algo derive-v1``), ``algorithms.suite`` of the manifest, the
    ``suite`` recorded in the stored ``derived/fingerprints.json``, else the package's latest.
    """

    name: str = "analysis"
    module: str = "nunchi_analysis.recompute"

    def _load(self) -> Any:
        return importlib.import_module(self.module)

    def unavailable(self) -> str | None:
        try:
            module = self._load()
        except ImportError:
            return f"{self.module} is not available (track W5)"
        if not callable(getattr(module, "recompute", None)):
            return f"{self.module} has no recompute()"
        return None

    def owns(self, path: str) -> bool:
        return path in ANALYSIS_FILES

    @staticmethod
    def suite(bundle: Bundle, algorithms: Mapping[str, str]) -> str | None:
        if algorithms.get("suite"):
            return algorithms["suite"]
        if bundle.has(FINGERPRINTS):
            try:
                stored = bundle.read_document(FINGERPRINTS)
                recorded = parse_json(stored, FINGERPRINTS).get("suite")
            except OutOfMemoryError:
                raise
            except (ValueError, AttributeError):
                return None
            if isinstance(recorded, str):
                return recorded
        return None

    def recompute(self, bundle: Bundle, algorithms: Mapping[str, str]) -> dict[str, bytes]:
        derived = self._load().recompute(bundle.root, suite=self.suite(bundle, algorithms))
        files = derived.files() if hasattr(derived, "files") else derived
        return {str(path): _as_bytes(data) for path, data in files.items()}


@dataclass
class CommandProducer:
    """Runs an external recompute command that writes derived files into an output directory.

    ``command`` is an argument list in which ``{bundle}`` and ``{out}`` are substituted and
    ``{algo}`` expands to ``--`` followed by one ``name=version`` argument per algorithm: the
    end-of-flags marker keeps names that come from a bundle from ever being parsed as flags.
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
                    args.append("--")
                    args.extend(f"{name}={version}" for name, version in sorted(algorithms.items()))
                else:
                    args.append(part.replace("{bundle}", str(bundle.root)).replace("{out}", out))
            completed = self.runner(
                args,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
            )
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
    """Network adapters first, then the analysis suite that reads their outputs."""
    return [
        CommandProducer(
            name="replay",
            command=(replay_bin, "recompute", "-bundle", "{bundle}", "-out", "{out}", "{algo}"),
            patterns=("derived/network.json",),
        ),
        AnalysisProducer(),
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
    # Producers that raised, with the error: always a failure, whatever the bundle stores.
    failed: dict[str, str] = field(default_factory=dict)
    # --algo overrides that no producer applied, with the reason: always a failure.
    not_applied: dict[str, str] = field(default_factory=dict)

    def ok(self, *, strict: bool = False) -> bool:
        bad = {"mismatch", "error"}
        if strict:
            bad |= {"not-recomputed", "not-stored"}
        return (
            self.verify.ok
            and not self.failed
            and not self.not_applied
            and not any(item.status in bad for item in self.files)
        )

    def to_json(self) -> dict[str, Any]:
        return {
            "integrity": {
                "ok": self.verify.ok,
                "merkleRoot": self.verify.merkle_root,
                "problems": [str(problem) for problem in self.verify.problems],
            },
            "algorithms": self.algorithms,
            "unavailable": self.unavailable,
            "failed": self.failed,
            "notApplied": self.not_applied,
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
        for name, error in sorted(self.failed.items()):
            lines.append(f"producer {name}: FAILED ({error})")
        for name, reason in sorted(self.not_applied.items()):
            lines.append(f"override {name}={self.algorithms.get(name)}: NOT applied ({reason})")
        if not self.files:
            lines.append("no derived files to recompute")
        for item in self.files:
            suffix = f" [{item.producer}]" if item.producer else ""
            detail = f": {item.detail}" if item.detail else ""
            lines.append(f"{item.status:>14}  {item.path}{suffix}{detail}")
            lines.extend("                  " + change.describe() for change in item.changes)
        # Paths, problem details, producer errors and changed values come from the bundle.
        return "\n".join(printable(line) for line in lines)


def _working_copy(bundle: Bundle, destination: Path) -> Bundle:
    """The manifest and every listed file that reads as the manifest lists it (a regular file of
    its listed size, within what such a file may hold), copied for the next producer to read along
    with the earlier producers' outputs. Nothing else is copied: an unlisted file, or a symbolic
    link to a device or a FIFO, could hold anything or never end. Files are copied in pieces, so
    the copy holds none of them in memory."""
    destination.mkdir(parents=True)
    (destination / MANIFEST).write_bytes(canonical_bytes(bundle.manifest) + b"\n")
    for path in bundle.file_entries:
        chunks = bundle.chunks(path)
        try:
            start = next(chunks, b"")  # opens the file before anything is created for it
        except BundleError:
            continue  # verify reports it
        target = destination / path
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            with target.open("wb") as copy:
                copy.write(start)
                copy.writelines(chunks)
        except BundleError:  # it changed while it was copied
            target.unlink()
    return Bundle(root=destination, manifest=bundle.manifest)


def parse_algorithm_overrides(values: Sequence[str]) -> dict[str, str]:
    """``--algo`` values: ``name=id`` for one slot or output, or a bare suite (``derive-v1``)."""
    overrides = {}
    for value in values:
        name, sep, version = value.partition("=")
        if not sep and SUITE.fullmatch(value):
            overrides["suite"] = value
            continue
        if not sep or not ALGORITHM_NAME.fullmatch(name) or not ALGORITHM_ID.fullmatch(version):
            raise ValueError(f"--algo expects a suite or name=<name>-v<N>, got {value!r}")
        overrides[name] = version
    return overrides


def _recorded_algorithms(produced: Mapping[str, tuple[str, bytes]]) -> dict[str, tuple[str, str]]:
    """``name -> (id, producer)`` as the recomputed documents record them: their ``algorithms``
    maps and the analysis ``suite``."""
    recorded: dict[str, tuple[str, str]] = {}
    for path, (producer, data) in sorted(produced.items()):
        if not path.endswith(".json"):
            continue
        try:
            document = parse_json(data, path)
        except OutOfMemoryError:
            raise
        except (ValueError, UnicodeDecodeError):
            continue
        if not isinstance(document, dict):
            continue
        algorithms = document.get("algorithms")
        if isinstance(algorithms, dict):
            for name, version in algorithms.items():
                if isinstance(version, str):
                    recorded[name] = (version, producer)
        if isinstance(document.get("suite"), str):
            recorded["suite"] = (document["suite"], producer)
    return recorded


def _unapplied(
    overrides: Mapping[str, str],
    recorded: Mapping[str, tuple[str, str]],
    unavailable: Mapping[str, str],
    failed: Mapping[str, str],
) -> dict[str, str]:
    """Overrides that no recomputed document records with the requested id, with the reason."""
    missing = {}
    for name, version in sorted(overrides.items()):
        used = recorded.get(name)
        if used is not None and used[0] == version:
            continue
        if used is not None:
            missing[name] = f"{used[1]} used {used[0]}"
            continue
        reason = "no recomputed document records it"
        skipped = sorted({*unavailable, *failed})
        if skipped:
            reason += f" (not run: {', '.join(skipped)})"
        missing[name] = reason
    return missing


def recompute(
    bundle: Bundle,
    producers: Sequence[Producer],
    *,
    algorithms: Mapping[str, str] | None = None,
    out: Path | None = None,
) -> RecomputeReport:
    """Verifies integrity, recomputes every derived file and compares it with the stored one.

    The manifest's algorithms and the overrides are checked first: their names and ids reach
    producers' command lines. A producer that raises is reported in ``failed`` (and on the files
    it owns), never only through the files the bundle happens to store. One that runs out of
    memory is not: that error is raised.
    """
    verify = bundle.verify()
    manifest_algorithms = bundle.manifest.get("algorithms", {})
    if not isinstance(manifest_algorithms, dict):
        raise ValueError("manifest algorithms must be an object")
    check_algorithms(manifest_algorithms, "manifest algorithms")
    overrides = dict(algorithms or {})
    check_algorithms(overrides, "--algo")
    effective = dict(manifest_algorithms) | overrides
    stored = {path for path in bundle.file_entries if path.startswith("derived/")}
    unavailable: dict[str, str] = {}
    failed: dict[str, str] = {}
    produced: dict[str, tuple[str, bytes]] = {}
    errors: dict[str, str] = {}
    available = []
    for producer in producers:
        reason = producer.unavailable()
        if reason is None:
            available.append(producer)
        else:
            unavailable[producer.name] = reason
    with ExitStack() as stack:
        current = bundle  # later producers see the files earlier ones recomputed
        for producer in available:
            try:
                files = producer.recompute(current, effective)
            except (MemoryError, OutOfMemoryError):
                raise
            except Exception as error:  # reported, never hides other producers' results
                failed[producer.name] = f"{type(error).__name__}: {error}"
                for path in stored:
                    if producer.owns(path):
                        errors[path] = f"{producer.name}: {error}"
                continue
            for path, data in files.items():
                produced[path] = (producer.name, data)
            if files and producer is not available[-1]:
                if current is bundle:
                    work = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="nunchi-")))
                    current = _working_copy(bundle, work / "bundle")
                for path, data in files.items():
                    target = current.root / path
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(data)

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
            if owner is None:
                reason = "no producer owns this file"
            else:
                reason = unavailable.get(owner, f"{owner} produced no value for this bundle")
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
                    detail="recomputed; the bundle stores no copy of this optional cache",
                )
            )
            continue
        if recomputed == entry["sha256"]:
            results.append(FileResult(path, "match", name, entry["sha256"], recomputed))
            continue
        changes: tuple[Change, ...] = ()
        detail = "bytes differ"
        try:
            changes = tuple(
                json_changes(parse_json(bundle.read_document(path), path), parse_json(data, path))
            )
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
    recorded = _recorded_algorithms(produced) if overrides else {}
    not_applied = _unapplied(overrides, recorded, unavailable, failed)
    return RecomputeReport(verify, effective, tuple(results), unavailable, failed, not_applied)
