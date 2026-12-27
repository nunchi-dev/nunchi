"""Golden fixtures for signals that a pinned environment regenerates bit-for-bit.

The fixture scope is the generated registry metadata: every signal whose ``golden_fixture`` flag is
set (``repro: emulator`` signals implicitly, plus ``raw`` signals marked ``goldenFixture``). A
signal without a collector in the SDK build under test is reported as pending, not as a failure.

A golden record is the deterministic projection of one collector result: everything except the
volatile timing (``ms``) and the raw values that the environment does not pin
(:data:`UNPINNED_RAW`, and for some engines :data:`HOST_DEPENDENT_RAW`), with payload-local blob
references replaced by content digests. It is stored as ``<fixtures>/<env>/<signal id>/<ctx>.json``
together with its canonical SHA-256.
"""

from __future__ import annotations

import json
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from nunchi_analysis.contract import SIGNAL_IDS, SIGNALS

from nunchi_repro.canonical import sha256_hex
from nunchi_repro.diff import Change, json_changes

__all__ = [
    "FIXTURE_VERSION",
    "HOST_DEPENDENT_RAW",
    "UNORDERED_RAW",
    "UNPINNED_RAW",
    "GoldenComparison",
    "GoldenError",
    "GoldenRecord",
    "GoldenSet",
    "compare",
    "golden_record",
    "golden_set",
    "golden_signal_ids",
    "load_fixtures",
    "write_fixtures",
]

FIXTURE_VERSION = 1
# Skip reasons that describe the environment (and are therefore part of the golden state). The
# reasons "context" (collector never runs in that context) and "plan" carry no information.
INFORMATIVE_SKIPS = frozenset(
    {
        "consent",
        "secure-context",
        "cross-origin-isolation",
        "user-activation",
        "permission",
        "unsupported",
    }
)


# Raw members of golden signals that the pinned environment does not fix, so that no golden record
# holds them: the physical memory and the motion sensors of the host, which the container sees
# (repro/images/README.md), the clock, and the lines of a stack trace, which give the positions of
# the SDK's own code and move with its edits. "*" stands for every item of an array.
UNPINNED_RAW = {
    "engine.context-consistency": ("deviceMemory",),
    "engine.errors": ("stackHead",),
    "env.intl": ("year", "timezoneOffsetNow"),
    "hw.generic-sensors": ("sensors/*/observedHz", "sensors/*/error"),
}


# Raw lists whose order an engine does not keep from run to run, so that golden records hold them
# sorted for that engine. Firefox lists the global object's own properties in the order its lazy
# globals were first resolved, which follows what ran before the collector.
UNORDERED_RAW = {
    "firefox": {"env.api-surface": ("globalInterfaces",)},
}


# Raw members that an engine computes differently on different host CPUs, so that golden records of
# that engine leave them out, together with the blobs that hold the same bytes. Firefox draws 2D
# canvases with Skia's software raster, which picks its code for the host's vector instructions:
# the gradients and blend modes of render.canvas2d's "gradients-blend" scene come out a few values
# apart on an AVX-512 host and on CI's runners, while every other scene, and the same scene in
# Chromium and WebKit, stays the same (repro/images/README.md); the scene's PNG core goes with its
# PNG. "key=value" stands for the items
# of an array whose member ``key`` is ``value``.
HOST_DEPENDENT_RAW = {
    "firefox": {
        "render.canvas2d": (
            "variants/name=gradients-blend/pngSha256",
            "variants/name=gradients-blend/rgbaSha256",
            "pngCore/name=gradients-blend/sha256",
        ),
    },
}


class GoldenError(ValueError):
    """Raised for malformed fixtures or runs that cannot be compared."""


def golden_signal_ids() -> tuple[str, ...]:
    """Signals CI keeps golden fixtures for, in registry order (from the generated metadata)."""
    return tuple(signal_id for signal_id in SIGNAL_IDS if SIGNALS[signal_id]["golden_fixture"])


@dataclass(frozen=True, slots=True)
class GoldenRecord:
    signal: str
    ctx: str
    record: dict[str, Any]

    @property
    def digest(self) -> str:
        return sha256_hex(self.record)


def _without(value: Any, path: str, removed: list[Any] | None = None) -> Any:
    """A copy of ``value`` that lacks the member at ``path``, as :data:`UNPINNED_RAW` writes it.

    The values left out are appended to ``removed`` when it is given.
    """
    name, _, rest = path.partition("/")
    if isinstance(value, list):
        if name == "*":
            return [_without(item, rest, removed) for item in value]
        key, matcher, wanted = name.partition("=")
        if matcher:
            return [
                _without(item, rest, removed)
                if isinstance(item, dict) and item.get(key) == wanted
                else item
                for item in value
            ]
        return value
    if not isinstance(value, dict) or name not in value:
        return value
    if rest:
        return value | {name: _without(value[name], rest, removed)}
    if removed is not None:
        removed.append(value[name])
    return {key: item for key, item in value.items() if key != name}


def _sorted_at(value: Any, path: str) -> Any:
    """A copy of ``value`` whose list at ``path`` is sorted, as :data:`UNORDERED_RAW` writes it."""
    name, _, rest = path.partition("/")
    if not isinstance(value, dict) or name not in value:
        return value
    if rest:
        return value | {name: _sorted_at(value[name], rest)}
    item = value[name]
    if isinstance(item, list) and all(isinstance(entry, str) for entry in item):
        return value | {name: sorted(item)}
    return value


def golden_record(
    result: Mapping[str, Any],
    blobs: Mapping[str, Mapping[str, Any]] | None = None,
    engine: str | None = None,
    host_dependent: bool = False,
) -> GoldenRecord:
    """Projects a collector result (``SignalResult``) onto its deterministic part.

    ``host_dependent`` keeps the members of :data:`HOST_DEPENDENT_RAW`, for comparing runs on one
    host; fixtures leave them out.
    """
    record = {key: value for key, value in result.items() if key not in {"id", "ctx", "ms"}}
    for path in UNPINNED_RAW.get(result["id"], ()):
        record["raw"] = _without(record["raw"], path)
    for path in UNORDERED_RAW.get(engine or "", {}).get(result["id"], ()):
        record["raw"] = _sorted_at(record["raw"], path)
    left_out: list[Any] = []
    dependent = (
        () if host_dependent else HOST_DEPENDENT_RAW.get(engine or "", {}).get(result["id"], ())
    )
    for path in dependent:
        record["raw"] = _without(record["raw"], path, left_out)
    # A blob holds the bytes whose digest the raw value names, so it goes with that value, unless
    # a raw value that stays names the same bytes.
    kept = json.dumps(record["raw"])
    dropped_digests = {
        digest for digest in left_out if isinstance(digest, str) and f'"{digest}"' not in kept
    }
    refs = record.pop("blobRefs", None)
    if refs:
        resolved = []
        for ref in refs:
            blob = (blobs or {}).get(ref)
            if blob is None:
                raise GoldenError(f"{result['id']}: blob reference {ref!r} has no blob entry")
            if blob["sha256"] in dropped_digests:
                continue
            resolved.append({"sha256": blob["sha256"], "mediaType": blob["mediaType"]})
        # A collector attaches its blobs in the order they get ready; which is which, the raw
        # values say by digest.
        record["blobs"] = sorted(resolved, key=lambda blob: (blob["sha256"], blob["mediaType"]))
    return GoldenRecord(signal=str(result["id"]), ctx=str(result["ctx"]), record=record)


@dataclass
class GoldenSet:
    """Golden records of one run, keyed by ``(signal, ctx)``, plus pending golden signals."""

    records: dict[tuple[str, str], GoldenRecord] = field(default_factory=dict)
    pending: tuple[str, ...] = ()

    def digests(self) -> dict[str, str]:
        return {f"{s}@{c}": r.digest for (s, c), r in sorted(self.records.items())}


def golden_set(
    runs: Sequence[Mapping[str, Any]],
    scope: Iterable[str] | None = None,
    engine: str | None = None,
    host_dependent: bool = False,
) -> GoldenSet:
    """Golden records of one browser run: a sequence of SDK outputs, one per context.

    Each output holds ``signals``, ``skipped`` and optionally ``blobs`` as the collect payload
    does. ``scope`` defaults to :func:`golden_signal_ids`; ``engine`` (the Playwright engine of
    the run) selects the lists of :data:`UNORDERED_RAW` that are sorted and the members of
    :data:`HOST_DEPENDENT_RAW` that are left out, unless ``host_dependent`` keeps them.
    """
    wanted = tuple(scope) if scope is not None else golden_signal_ids()
    wanted_set = set(wanted)
    result = GoldenSet()
    seen: set[str] = set()
    for output in runs:
        blobs = {blob["ref"]: blob for blob in output.get("blobs", ())}
        ctx = output.get("ctx")
        for signal in output.get("signals", ()):
            if signal["id"] not in wanted_set:
                continue
            record = golden_record(signal, blobs, engine, host_dependent)
            key = (record.signal, record.ctx)
            if key in result.records:
                raise GoldenError(f"{key[0]} reported twice in context {key[1]}")
            result.records[key] = record
            seen.add(record.signal)
        for skipped in output.get("skipped", ()):
            seen.add(skipped["id"])
            if skipped["id"] not in wanted_set or skipped["reason"] not in INFORMATIVE_SKIPS:
                continue
            if ctx is None:
                raise GoldenError("outputs with skipped collectors must name their context")
            key = (skipped["id"], ctx)
            result.records[key] = GoldenRecord(
                signal=skipped["id"], ctx=ctx, record={"skipped": skipped["reason"]}
            )
    result.pending = tuple(signal_id for signal_id in wanted if signal_id not in seen)
    return result


@dataclass(frozen=True)
class GoldenComparison:
    """Outcome of comparing an observed golden set with the stored fixtures."""

    matched: tuple[tuple[str, str], ...]
    changed: dict[tuple[str, str], tuple[Change, ...]]
    missing: tuple[tuple[str, str], ...]  # fixture exists, run did not produce the record
    new: tuple[tuple[str, str], ...]  # run produced a record without fixture
    pending: tuple[str, ...]

    @property
    def ok(self) -> bool:
        return not self.changed and not self.missing and not self.new

    def render(self) -> str:
        lines = []
        for key, changes in sorted(self.changed.items()):
            lines.append(f"CHANGED {key[0]} [{key[1]}]")
            lines.extend("  " + change.describe() for change in changes)
        lines.extend(f"MISSING {s} [{c}] (fixture exists, not observed)" for s, c in self.missing)
        lines.extend(f"NEW     {s} [{c}] (observed, no fixture)" for s, c in self.new)
        lines.append(
            f"{len(self.matched)} golden records match, {len(self.changed)} changed, "
            f"{len(self.missing)} missing, {len(self.new)} new; "
            f"{len(self.pending)} golden signals pending (no collector yet)"
        )
        return "\n".join(lines)


def compare(expected: GoldenSet, observed: GoldenSet) -> GoldenComparison:
    matched, missing, new = [], [], []
    changed: dict[tuple[str, str], tuple[Change, ...]] = {}
    for key in sorted(expected.records.keys() | observed.records.keys()):
        if key not in observed.records:
            missing.append(key)
        elif key not in expected.records:
            new.append(key)
        else:
            changes = json_changes(expected.records[key].record, observed.records[key].record)
            if changes:
                changed[key] = tuple(changes)
            else:
                matched.append(key)
    return GoldenComparison(
        matched=tuple(matched),
        changed=changed,
        missing=tuple(missing),
        new=tuple(new),
        pending=observed.pending,
    )


def _fixture_path(root: Path, signal: str, ctx: str) -> Path:
    return root / signal / f"{ctx}.json"


def write_fixtures(directory: str | Path, golden: GoldenSet, meta: Mapping[str, Any]) -> list[Path]:
    """Replaces the fixtures in ``directory`` (one environment) with ``golden``."""
    root = Path(directory)
    root.mkdir(parents=True, exist_ok=True)
    for stale in root.glob("*/*.json"):
        stale.unlink()
    written = []
    for (signal, ctx), record in sorted(golden.records.items()):
        path = _fixture_path(root, signal, ctx)
        path.parent.mkdir(parents=True, exist_ok=True)
        document = {
            "fixtureVersion": FIXTURE_VERSION,
            "signal": signal,
            "ctx": ctx,
            "sha256": record.digest,
            "record": record.record,
        }
        _write_json(path, document)
        written.append(path)
    for empty in sorted(root.iterdir()):
        if empty.is_dir() and not any(empty.iterdir()):
            empty.rmdir()
    _write_json(root / "meta.json", dict(meta) | {"pending": list(golden.pending)})
    return written


def load_fixtures(directory: str | Path) -> GoldenSet:
    """Loads one environment's fixtures and checks every stored digest."""
    root = Path(directory)
    result = GoldenSet()
    for path in sorted(root.glob("*/*.json")):
        document = json.loads(path.read_text(encoding="utf-8"))
        if document.get("fixtureVersion") != FIXTURE_VERSION:
            raise GoldenError(f"{path}: unsupported fixtureVersion")
        record = GoldenRecord(document["signal"], document["ctx"], document["record"])
        if path != _fixture_path(root, record.signal, record.ctx):
            raise GoldenError(f"{path}: file name does not match signal and context")
        if record.digest != document["sha256"]:
            raise GoldenError(f"{path}: sha256 does not match the record (edited by hand?)")
        result.records[(record.signal, record.ctx)] = record
    meta_path = root / "meta.json"
    if meta_path.is_file():
        result.pending = tuple(json.loads(meta_path.read_text(encoding="utf-8")).get("pending", ()))
    return result


def _write_json(path: Path, value: Any) -> None:
    path.write_text(
        json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n"
    )
