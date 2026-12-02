"""Raw evidence as adapters see it, and a reader that reports exactly what is missing.

Adapters never read collector output directly. They go through :class:`Reader`, which resolves
a signal record and a path inside its ``raw`` object, decodes JavaScript values that JSON cannot
carry (``NaN``, ``undefined``, typed arrays; see ``jsvalue.decode_js``) and raises
:class:`MissingInput` with a precise reason when something is absent.
"""

from __future__ import annotations

import base64
import hashlib
import json
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

from nunchi_analysis.adapters.jsvalue import decode_js
from nunchi_analysis.contract import SIGNALS, SignalResult

if TYPE_CHECKING:
    from nunchi_analysis.adapters.base import Missing

__all__ = ["MissingInput", "RawEvidence", "Reader", "SignalRecord"]

_CONTEXT_PREFERENCE = ("window", "iframe", "worker", "serviceworker", "server")


@dataclass(frozen=True, slots=True)
class SignalRecord:
    """One observation of a registry signal, from the SDK or from a server-side capture."""

    id: str
    ok: bool
    raw: Any = None
    ctx: str = "window"
    err_name: str | None = None
    blob_refs: tuple[str, ...] = ()

    @classmethod
    def from_result(cls, result: SignalResult) -> SignalRecord:
        return cls(
            id=result.id,
            ok=result.ok,
            raw=result.raw,
            ctx=result.ctx,
            err_name=result.err.name if result.err else None,
            blob_refs=result.blob_refs,
        )


class MissingInput(Exception):
    """Raised by :class:`Reader` when an input is unavailable; carries ``Missing`` entries."""

    def __init__(self, missing: Iterable[Missing]) -> None:
        self.missing = list(missing)
        super().__init__(", ".join(f"{m.signal}:{m.reason}" for m in self.missing))


@dataclass(frozen=True)
class RawEvidence:
    """Everything one session observed, keyed for adapters.

    - ``signals``: one record per registry id (the SDK's window context is preferred when a signal
      ran in several contexts; server-side captures use ``ctx="server"``);
    - ``skipped``: registry id to the reason the SDK gave for not collecting it;
    - ``blobs``: binary artifacts by lowercase SHA-256 hex, as stored in evidence bundles;
    - ``page``: the payload's page information (origin, path).
    """

    signals: Mapping[str, SignalRecord] = field(default_factory=dict)
    skipped: Mapping[str, str] = field(default_factory=dict)
    blobs: Mapping[str, bytes] = field(default_factory=dict)
    page: Mapping[str, Any] = field(default_factory=dict)

    @classmethod
    def from_payload(
        cls,
        payload: Mapping[str, Any],
        blobs: Mapping[str, bytes] | None = None,
        server: Mapping[str, Any] | None = None,
    ) -> RawEvidence:
        """Build evidence from a collect payload (``schemas/collect-payload.schema.json``).

        ``blobs`` supplies uploaded blobs by SHA-256; inline base64 blobs are decoded and checked.
        ``server`` maps server-side registry ids (``net.http.headers``...) to their raw objects.
        """
        records: dict[str, SignalRecord] = {}
        for item in payload.get("signals", ()):
            record = SignalRecord.from_result(SignalResult.from_dict(item))
            current = records.get(record.id)
            if current is None or _rank(record.ctx) < _rank(current.ctx):
                records[record.id] = record
        for signal_id, raw in (server or {}).items():
            if signal_id not in SIGNALS:
                raise ValueError(f"unknown signal id {signal_id!r}")
            records[signal_id] = SignalRecord(id=signal_id, ok=True, raw=raw, ctx="server")
        skipped = {
            s["id"]: s["reason"] for s in payload.get("skipped", ()) if s["id"] not in records
        }
        store = {k.lower(): v for k, v in (blobs or {}).items()}
        for blob in payload.get("blobs", ()):
            if blob.get("encoding") == "base64" and "data" in blob:
                data = base64.b64decode(blob["data"])
                digest = hashlib.sha256(data).hexdigest()
                if digest != blob["sha256"]:
                    raise ValueError(f"blob {blob['ref']} does not match its sha256")
                store[digest] = data
        return cls(
            signals=records, skipped=skipped, blobs=store, page=dict(payload.get("page", {}))
        )

    @classmethod
    def from_directory(cls, directory: Path | str) -> RawEvidence:
        """Load ``payload.json`` (+ optional ``server.json``) and ``blobs/<sha256>.*`` files."""
        root = Path(directory)
        payload = json.loads((root / "payload.json").read_text(encoding="utf-8"))
        server_path = root / "server.json"
        server = (
            json.loads(server_path.read_text(encoding="utf-8")) if server_path.exists() else None
        )
        blobs: dict[str, bytes] = {}
        blob_dir = root / "blobs"
        if blob_dir.is_dir():
            for path in blob_dir.iterdir():
                data = path.read_bytes()
                digest = hashlib.sha256(data).hexdigest()
                if path.stem != digest:
                    raise ValueError(f"{path.name} does not match its content hash")
                blobs[digest] = data
        return cls.from_payload(payload, blobs, server)

    def replace(
        self,
        *,
        drop: Iterable[str] = (),
        skip: Mapping[str, str] | None = None,
        raw: Mapping[str, Any] | None = None,
    ) -> RawEvidence:
        """A copy with signals removed (``drop``), marked skipped, or with replaced raw objects."""
        signals = {k: v for k, v in self.signals.items() if k not in set(drop)}
        skipped = dict(self.skipped)
        for signal_id, reason in (skip or {}).items():
            signals.pop(signal_id, None)
            skipped[signal_id] = reason
        for signal_id, new_raw in (raw or {}).items():
            old = signals.get(signal_id)
            ctx = old.ctx if old else "window"
            signals[signal_id] = SignalRecord(id=signal_id, ok=True, raw=new_raw, ctx=ctx)
        return RawEvidence(signals=signals, skipped=skipped, blobs=self.blobs, page=self.page)


def _rank(ctx: str) -> int:
    return (
        _CONTEXT_PREFERENCE.index(ctx) if ctx in _CONTEXT_PREFERENCE else len(_CONTEXT_PREFERENCE)
    )


_ABSENT = object()


class Reader:
    """Typed, gap-reporting access to raw evidence for one component of one adapter."""

    def __init__(
        self,
        evidence: RawEvidence,
        component: str | None = None,
        cache: dict[str, Any] | None = None,
    ) -> None:
        self.evidence = evidence
        self.component = component
        self.cache: dict[str, Any] = {} if cache is None else cache

    # -- records -------------------------------------------------------------------------------

    def status(self, signal: str) -> str:
        """``ok``, ``skipped:<reason>``, ``failed:<ErrorName>`` or ``not-collected``."""
        record = self.evidence.signals.get(signal)
        if record is not None:
            if record.ok:
                return "ok"
            return f"failed:{record.err_name or 'Error'}"
        reason = self.evidence.skipped.get(signal)
        return f"skipped:{reason}" if reason else "not-collected"

    def skip_reason(self, signal: str) -> str | None:
        status = self.status(signal)
        return status.partition(":")[2] if status.startswith("skipped:") else None

    def record(self, signal: str) -> SignalRecord:
        status = self.status(signal)
        if status != "ok":
            raise MissingInput([self.missing(signal, status)])
        return self.evidence.signals[signal]

    # -- raw values ----------------------------------------------------------------------------

    def get(self, signal: str, *path: str, default: Any = _ABSENT) -> Any:
        """The decoded raw value at ``path``, one segment per object key or list index."""
        record = self.record(signal)
        node: Any = record.raw
        segments = list(path)
        for index, segment in enumerate(segments):
            if isinstance(node, Mapping) and segment in node:
                node = node[segment]
            elif isinstance(node, list) and segment.isdigit() and int(segment) < len(node):
                node = node[int(segment)]
            else:
                if default is not _ABSENT:
                    return default
                where = ".".join(segments[: index + 1])
                raise MissingInput([self.missing(signal, "field-missing", where)])
        return decode_js(node)

    def has(self, signal: str, *path: str) -> bool:
        try:
            self.get(signal, *path)
        except MissingInput:
            return False
        return True

    def fields(self, signal: str, *names: str) -> tuple[Any, ...]:
        """Several top-level fields at once; reports every absent one, not just the first."""
        record = self.record(signal)
        raw = record.raw if isinstance(record.raw, Mapping) else {}
        absent = [name for name in names if name not in raw]
        if absent:
            raise MissingInput([self.missing(signal, "field-missing", name) for name in absent])
        return tuple(decode_js(raw[name]) for name in names)

    def variant(
        self, signal: str, name: str, *, list_field: str = "variants", run: int | None = None
    ) -> Mapping[str, Any]:
        """An entry of a variant list (``variants``) selected by ``name`` (and ``run``)."""
        entries = self.get(signal, list_field)
        for entry in entries if isinstance(entries, list) else ():
            if (
                isinstance(entry, Mapping)
                and entry.get("name") == name
                and (run is None or entry.get("run", 0) == run)
            ):
                return entry
        label = name if run is None else f"{name}#{run}"
        raise MissingInput([self.missing(signal, "variant-missing", f"{list_field}[{label}]")])

    def blob(self, signal: str, sha256: Any) -> bytes:
        data = self.evidence.blobs.get(str(sha256).lower()) if isinstance(sha256, str) else None
        if data is None:
            raise MissingInput([self.missing(signal, "blob-missing", str(sha256))])
        return data

    # -- helpers -------------------------------------------------------------------------------

    def missing(self, signal: str, reason: str, where: str | None = None) -> Missing:
        """A ``Missing`` entry attributed to this reader's component."""
        from nunchi_analysis.adapters.base import Missing

        return Missing(signal=signal, reason=reason, field=where, component=self.component)
