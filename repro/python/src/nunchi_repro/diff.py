"""Signal-by-signal comparison of two evidence bundles.

Client signals are compared per ``(signal id, execution context)`` using the latest record of each
pair (later segments supersede earlier ones), network files by content digest, derived files
structurally. Timing (``ms``) is volatile by design and ignored unless asked for.
"""

from __future__ import annotations

import json
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

from nunchi_repro.bundle import Bundle, parse_json
from nunchi_repro.terminal import printable

__all__ = [
    "BundleDiff",
    "Change",
    "FileDiff",
    "SignalDiff",
    "diff_bundles",
    "json_changes",
    "latest_records",
    "pointer",
]

VOLATILE_FIELDS = frozenset({"ms"})


def pointer(parts: Iterable[str | int]) -> str:
    """JSON Pointer (RFC 6901) for a path of keys and indexes."""
    escaped = (str(part).replace("~", "~0").replace("/", "~1") for part in parts)
    return "".join("/" + part for part in escaped)


@dataclass(frozen=True, slots=True)
class Change:
    path: str
    kind: str  # added, removed, changed
    before: Any = None
    after: Any = None

    def describe(self) -> str:
        if self.kind == "added":
            return f"{self.path or '/'}: added {_short(self.after)}"
        if self.kind == "removed":
            return f"{self.path or '/'}: removed {_short(self.before)}"
        return f"{self.path or '/'}: {_short(self.before)} -> {_short(self.after)}"


def _short(value: Any, limit: int = 80) -> str:
    text = json.dumps(value, ensure_ascii=False, sort_keys=True)
    return text if len(text) <= limit else text[: limit - 3] + "..."


def json_changes(before: Any, after: Any, path: tuple[str | int, ...] = ()) -> list[Change]:
    """Structural differences between two JSON values, leaves first, in document order.

    Numbers compare by value and type family (``1`` equals ``1.0``; ``True`` never equals ``1``).
    """
    if isinstance(before, dict) and isinstance(after, dict):
        changes: list[Change] = []
        for key in sorted(before.keys() | after.keys()):
            if key not in after:
                changes.append(Change(pointer((*path, key)), "removed", before=before[key]))
            elif key not in before:
                changes.append(Change(pointer((*path, key)), "added", after=after[key]))
            else:
                changes.extend(json_changes(before[key], after[key], (*path, key)))
        return changes
    if isinstance(before, list) and isinstance(after, list):
        changes = []
        for index in range(max(len(before), len(after))):
            if index >= len(after):
                changes.append(Change(pointer((*path, index)), "removed", before=before[index]))
            elif index >= len(before):
                changes.append(Change(pointer((*path, index)), "added", after=after[index]))
            else:
                changes.extend(json_changes(before[index], after[index], (*path, index)))
        return changes
    if _same_leaf(before, after):
        return []
    return [Change(pointer(path), "changed", before=before, after=after)]


def _same_leaf(before: Any, after: Any) -> bool:
    if isinstance(before, bool) or isinstance(after, bool):
        return type(before) is type(after) and before == after
    before_number = isinstance(before, int | float)
    after_number = isinstance(after, int | float)
    if before_number or after_number:
        return before_number and after_number and before == after
    return type(before) is type(after) and before == after


def latest_records(records: Iterable[Mapping[str, Any]]) -> dict[tuple[str, str], dict[str, Any]]:
    """The last record of every ``(id, ctx)`` pair: later segments supersede earlier ones."""
    latest: dict[tuple[str, str], dict[str, Any]] = {}
    for record in records:
        latest[(str(record["id"]), str(record["ctx"]))] = dict(record)
    return latest


def _strip(record: Mapping[str, Any], include_timing: bool) -> dict[str, Any]:
    if include_timing:
        return dict(record)
    return {key: value for key, value in record.items() if key not in VOLATILE_FIELDS}


@dataclass(frozen=True, slots=True)
class SignalDiff:
    signal: str
    ctx: str
    status: str  # same, changed, added, removed
    changes: tuple[Change, ...] = ()


@dataclass(frozen=True, slots=True)
class FileDiff:
    path: str
    status: str  # same, changed, added, removed
    before: str | None = None
    after: str | None = None
    changes: tuple[Change, ...] = ()


@dataclass(frozen=True)
class BundleDiff:
    signals: tuple[SignalDiff, ...]
    files: tuple[FileDiff, ...]
    manifest: tuple[Change, ...] = field(default=())

    @property
    def identical(self) -> bool:
        return (
            all(item.status == "same" for item in self.signals)
            and all(item.status == "same" for item in self.files)
            and not self.manifest
        )

    def to_json(self) -> dict[str, Any]:
        def changes(items: Iterable[Change]) -> list[dict[str, Any]]:
            return [
                {"path": c.path, "kind": c.kind, "before": c.before, "after": c.after}
                for c in items
            ]

        return {
            "identical": self.identical,
            "signals": [
                {
                    "signal": s.signal,
                    "ctx": s.ctx,
                    "status": s.status,
                    "changes": changes(s.changes),
                }
                for s in self.signals
            ],
            "files": [
                {
                    "path": f.path,
                    "status": f.status,
                    "before": f.before,
                    "after": f.after,
                    "changes": changes(f.changes),
                }
                for f in self.files
            ],
            "manifest": changes(self.manifest),
        }

    def render(self) -> str:
        lines = []
        for item in self.signals:
            if item.status == "same":
                continue
            lines.append(f"signal {item.signal} [{item.ctx}]: {item.status}")
            lines.extend("  " + change.describe() for change in item.changes)
        for item in self.files:
            if item.status == "same":
                continue
            lines.append(f"file {item.path}: {item.status}")
            lines.extend("  " + change.describe() for change in item.changes)
        for change in self.manifest:
            lines.append("manifest " + change.describe())
        same = sum(1 for item in self.signals if item.status == "same")
        lines.append(
            f"{same}/{len(self.signals)} signal records identical, "
            f"{sum(1 for f in self.files if f.status == 'same')}/{len(self.files)} files identical"
        )
        # Record ids, contexts, paths and values come from the bundles.
        return "\n".join(printable(line) for line in lines)


# Manifest fields that identify the observation's environment and code, compared by diff.
MANIFEST_FIELDS = ("registryVersion", "collectors", "env", "algorithms", "sdk", "consentLevel")


def diff_bundles(before: Bundle, after: Bundle, *, include_timing: bool = False) -> BundleDiff:
    a = latest_records(before.signal_records() + before.server_records())
    b = latest_records(after.signal_records() + after.server_records())
    signals = []
    for key in sorted(a.keys() | b.keys()):
        if key not in b:
            signals.append(SignalDiff(key[0], key[1], "removed"))
        elif key not in a:
            signals.append(SignalDiff(key[0], key[1], "added"))
        else:
            changes = json_changes(_strip(a[key], include_timing), _strip(b[key], include_timing))
            signals.append(
                SignalDiff(key[0], key[1], "changed" if changes else "same", tuple(changes))
            )

    files = []
    entries_a = {
        path: e for path, e in before.file_entries.items() if not path.startswith("client/")
    }
    entries_b = {
        path: e for path, e in after.file_entries.items() if not path.startswith("client/")
    }
    for path in sorted(entries_a.keys() | entries_b.keys()):
        old, new = entries_a.get(path), entries_b.get(path)
        if new is None:
            files.append(FileDiff(path, "removed", before=old["sha256"] if old else None))
        elif old is None:
            files.append(FileDiff(path, "added", after=new["sha256"]))
        elif old["sha256"] == new["sha256"]:
            files.append(FileDiff(path, "same", old["sha256"], new["sha256"]))
        else:
            changes: tuple[Change, ...] = ()
            if path.endswith(".json"):
                changes = tuple(
                    json_changes(
                        parse_json(before.read_document(path), path),
                        parse_json(after.read_document(path), path),
                    )
                )
            files.append(FileDiff(path, "changed", old["sha256"], new["sha256"], changes))

    manifest_changes = json_changes(
        {key: before.manifest.get(key) for key in MANIFEST_FIELDS},
        {key: after.manifest.get(key) for key in MANIFEST_FIELDS},
    )
    return BundleDiff(tuple(signals), tuple(files), tuple(manifest_changes))
