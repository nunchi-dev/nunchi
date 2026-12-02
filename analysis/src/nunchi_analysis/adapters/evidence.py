"""Raw evidence as adapters see it, and a reader that reports exactly what is missing.

Adapters never read collector output directly. They go through :class:`Reader`, which resolves
a signal record and a path inside its ``raw`` object, decodes JavaScript values that JSON cannot
carry (``NaN``, ``undefined``, typed arrays; see ``jsvalue.decode_js``) and raises
:class:`MissingInput` with a precise reason when something is absent.

Evidence follows W5's segment-merging rules (``evidence-merge-v1`` in ``nunchi_analysis.evidence``,
nunchi-dev/nunchi#7):

1. records: for each ``(signal id, context)`` the last record in arrival order wins, and a
   signal that ran in several contexts is read from the first context in ``CONTEXT_PREFERENCE``;
   the context is the record's ``ctx``, except that a ``worker`` record whose raw
   ``globalScope`` names a ``SharedWorkerGlobalScope`` is filed as ``sharedworker``
   (:func:`record_context`);
2. skip reasons: a signal with at least one record has none, whatever a segment's ``skipped``
   list says; otherwise the reason is that of the latest segment that skipped it, where ``plan``
   (left out by the collection plan) only counts when no segment gave another reason.

A bundle keeps one envelope per segment in ``client/payloads/<payloadId>.json`` (the accepted
payload without inline blob data); the skip reasons come from there. Blob references are SHA-256
content addresses.

Until W5's module is on ``main``, ``read_json``, ``CONTEXT_PREFERENCE``, ``record_context``,
``Skip``, ``skips_from_envelope`` and ``merge_skip_reasons`` below reproduce its signatures and
behavior, so that importing them from ``nunchi_analysis.evidence`` instead changes no result,
and ``from_bundle`` can then delegate to its ``load_bundle``. :meth:`RawEvidence.from_evidence`
reads W5's in-memory ``Evidence`` without importing that module.
"""

from __future__ import annotations

import base64
import hashlib
import json
import struct
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from types import MappingProxyType
from typing import TYPE_CHECKING, Any, Final, Protocol

from nunchi_analysis.adapters.jsvalue import decode_js, encode_js
from nunchi_analysis.adapters.normalize import canonical_bytes
from nunchi_analysis.contract import SIGNALS, BundleManifest, ContractError, SignalResult

if TYPE_CHECKING:
    from nunchi_analysis.adapters.base import Missing

__all__ = [
    "CONTEXT_PREFERENCE",
    "EVIDENCE_MERGE",
    "MALFORMED_ERRORS",
    "PLAN_REASON",
    "RAW_VERSIONS",
    "EvidenceLike",
    "MissingInput",
    "RawEvidence",
    "Reader",
    "SignalRecord",
    "Skip",
    "merge_skip_reasons",
    "read_json",
    "record_context",
    "skips_from_envelope",
    "supported_version",
]

CONTEXT_PREFERENCE: Final = (
    "window",
    "server",
    "worker",
    "sharedworker",
    "serviceworker",
    "iframe",
    "css",
)
"""Order in which a context is picked when a signal ran in several (W5's order)."""

SHARED_WORKER: Final = "sharedworker"

EVIDENCE_MERGE: Final = "evidence-merge-v1"
"""Id of W5's segment-merging rules, summarized in the module docstring."""

PLAN_REASON: Final = "plan"
"""Skip reason of a signal the collection plan left out: it was not attempted."""


@dataclass(frozen=True, slots=True)
class SignalRecord:
    """One observation of a registry signal, from the SDK or from a server-side capture."""

    id: str
    ok: bool
    raw: Any = None
    ctx: str = "window"
    err_name: str | None = None
    blob_refs: tuple[str, ...] = ()
    v: int | None = None
    """Registry version of the collector, which fixes the raw shape (``None`` in synthetic
    records built by hand, read as the shape the adapters expect)."""

    @classmethod
    def from_result(cls, result: SignalResult) -> SignalRecord:
        return cls(
            id=result.id,
            ok=result.ok,
            raw=result.raw,
            ctx=result.ctx,
            err_name=result.err.name if result.err else None,
            blob_refs=result.blob_refs,
            v=result.v,
        )


RAW_VERSIONS: Final[Mapping[str, int]] = MappingProxyType(
    {
        # The W9-contract §2 shapes: the registry version each collector writes them under.
        "audio.live.props": 1,
        "audio.offline.compressor": 2,
        "audio.offline.variants": 1,
        "audio.speech-voices": 1,
        "css.media-queries": 1,
        "css.system-colors": 1,
        "css.system-fonts": 1,
        "engine.math": 1,
        "env.api-surface": 1,
        "env.auth-payment": 1,
        "env.hardware": 1,
        "env.intl": 1,
        "env.navigator": 2,
        "env.privacy-traces": 1,
        "env.screen": 2,
        "env.storage": 1,
        "env.uach": 2,
        "ext.adblock": 1,
        "media.eme": 1,
        "media.sdp": 1,
        "media.video-codecs": 1,
        "net.http.headers": 1,
        "net.ip.intel": 1,
        "render.canvas2d": 2,
        "render.domrect-svg": 1,
        "render.fonts": 2,
        "render.mathml": 1,
        "render.webgl-image": 1,
        "render.webgl-params": 1,
        "render.webgpu": 1,
        "storage.persistence-audit": 1,
    }
)
"""The raw version the adapters read for each signal. A record of another version has another
shape (``env.navigator`` 1 lists plugin names, 2 plugin objects), so reading it is a gap,
``raw-version:<v>``, never a guess; a new registry version needs the adapters updated first."""


def supported_version(record: SignalRecord) -> bool:
    """Whether the adapters can read the record's raw shape (see :data:`RAW_VERSIONS`)."""
    expected = RAW_VERSIONS.get(record.id)
    return record.v is None or expected is None or record.v == expected


class MissingInput(Exception):
    """Raised by :class:`Reader` when an input is unavailable; carries ``Missing`` entries."""

    def __init__(self, missing: Iterable[Missing]) -> None:
        self.missing = list(missing)
        super().__init__(", ".join(f"{m.signal}:{m.reason}" for m in self.missing))

    def unsupported(self) -> bool:
        """Whether every gap is a feature the browser lacks (``skipped:unsupported``): an
        observation in its own right, which the research models record as ``undefined``."""
        return bool(self.missing) and all(m.reason == "skipped:unsupported" for m in self.missing)


def _reject_constant(name: str) -> Any:
    raise ValueError(f"non-standard JSON constant {name}")


def read_json(text: str | bytes) -> Any:
    """Strict JSON parsing: ``NaN`` and ``Infinity`` are rejected, as W5's reader does."""
    return json.loads(text, parse_constant=_reject_constant)


@dataclass(frozen=True, slots=True)
class Skip:
    """One ``skipped`` entry of a payload envelope: a collector that did not run, and why."""

    signal_id: str
    reason: str
    payload_id: str | None = None


def skips_from_envelope(envelope: Mapping[str, Any]) -> list[Skip]:
    """The ``skipped`` entries of one payload envelope, in their order."""
    entries = envelope.get("skipped", [])
    if not isinstance(entries, list):
        raise ContractError("'skipped' must be an array")
    payload_id = envelope.get("payloadId") if isinstance(envelope.get("payloadId"), str) else None
    out: list[Skip] = []
    for entry in entries:
        if not isinstance(entry, Mapping):
            raise ContractError("a 'skipped' entry must be an object")
        signal_id, reason = entry.get("id"), entry.get("reason")
        if not isinstance(signal_id, str) or signal_id not in SIGNALS:
            raise ContractError(f"unknown signal id {signal_id!r} in 'skipped'")
        if not isinstance(reason, str) or not reason:
            raise ContractError(f"'skipped' entry for {signal_id} has no reason")
        out.append(Skip(signal_id=signal_id, reason=reason, payload_id=payload_id))
    return out


def merge_skip_reasons(skips: Iterable[Skip], recorded: Iterable[str] = ()) -> dict[str, str]:
    """Skip reason per signal (rule 2 of ``evidence-merge-v1``).

    ``skips`` are the ``skipped`` entries of all segments in segment order; ``recorded`` the ids
    that have at least one record. Returns ``{signal id: reason}`` for absent signals only.
    """
    have_records = set(recorded)
    reasons: dict[str, str] = {}
    for skip in skips:
        if skip.signal_id in have_records:
            continue
        if skip.reason == PLAN_REASON and reasons.get(skip.signal_id, PLAN_REASON) != PLAN_REASON:
            continue  # "not attempted this time" never hides why the signal is missing
        reasons[skip.signal_id] = skip.reason
    return dict(sorted(reasons.items()))


def record_context(record: SignalRecord | SignalResult) -> str:
    """Execution context a record is filed under (rule 1): its ``ctx``, except ``sharedworker``
    for a ``worker`` record whose raw ``globalScope`` names a ``SharedWorkerGlobalScope``."""
    if record.ctx == "worker" and isinstance(record.raw, Mapping):
        scope = record.raw.get("globalScope")
        if isinstance(scope, str) and "SharedWorkerGlobalScope" in scope:
            return SHARED_WORKER
    return record.ctx


def _rank(ctx: str) -> int:
    return CONTEXT_PREFERENCE.index(ctx) if ctx in CONTEXT_PREFERENCE else len(CONTEXT_PREFERENCE)


Contexts = dict[str, dict[str, SignalRecord]]


def _select(records: Iterable[SignalRecord]) -> tuple[dict[str, SignalRecord], Contexts]:
    """The primary record per signal, and the latest record per (signal, ctx) in preference
    order (rule 1)."""
    latest: Contexts = {}
    for record in records:
        latest.setdefault(record.id, {})[record_context(record)] = record
    contexts = {
        signal_id: dict(sorted(by_ctx.items(), key=lambda item: _rank(item[0])))
        for signal_id, by_ctx in latest.items()
    }
    chosen = {signal_id: next(iter(by_ctx.values())) for signal_id, by_ctx in contexts.items()}
    return chosen, contexts


def _record(item: Mapping[str, Any] | SignalResult | SignalRecord) -> SignalRecord:
    if isinstance(item, SignalRecord):
        return item
    if isinstance(item, SignalResult):
        return SignalRecord.from_result(item)
    return SignalRecord.from_result(SignalResult.from_dict(dict(item)))


def _load_blob_dir(directory: Path) -> dict[str, bytes]:
    blobs: dict[str, bytes] = {}
    if directory.is_dir():
        for path in sorted(directory.iterdir()):
            data = path.read_bytes()
            digest = hashlib.sha256(data).hexdigest()
            if path.name.split(".")[0] != digest:
                raise ValueError(f"{path.name} does not match its content hash")
            blobs[digest] = data
    return blobs


def _read_jsonl(path: Path) -> list[Any]:
    if not path.exists():
        return []
    lines = path.read_text(encoding="utf-8").splitlines()
    return [read_json(line) for line in lines if line.strip()]


def _read_object(path: Path) -> dict[str, Any]:
    data = read_json(path.read_bytes())
    if not isinstance(data, dict):
        raise ContractError(f"{path} must hold a JSON object")
    return data


def _read_manifest(root: Path) -> BundleManifest | None:
    path = root / "manifest.json"
    if not path.is_file():
        return None
    try:
        return BundleManifest.from_dict(_read_object(path))
    except ContractError as error:
        raise ContractError(f"{path}: {error}") from error


def _read_envelopes(root: Path, manifest: BundleManifest | None) -> list[dict[str, Any]]:
    """Segment envelopes in segment order: manifest ``segments``, else ``startedAt``."""
    folder = root / "client" / "payloads"
    if not folder.is_dir():
        return []
    envelopes: dict[str, dict[str, Any]] = {}
    for path in sorted(folder.glob("*.json")):
        envelope = _read_object(path)
        if envelope.get("payloadId") != path.stem:
            raise ContractError(f"{path}: payloadId does not match the file name")
        envelopes[path.stem] = envelope
    if manifest is not None and manifest.segments:
        order = [segment.payload_id for segment in manifest.segments]
        stray = sorted(set(envelopes) - set(order))
        if stray:
            raise ContractError(f"payload envelopes without a manifest segment: {stray}")
        return [envelopes[payload_id] for payload_id in order if payload_id in envelopes]
    return sorted(
        envelopes.values(), key=lambda e: (str(e.get("startedAt", "")), str(e["payloadId"]))
    )


class EvidenceLike(Protocol):
    """What :meth:`RawEvidence.from_evidence` reads from W5's ``Evidence``."""

    @property
    def session_id(self) -> str: ...
    @property
    def signals(self) -> Iterable[SignalResult]: ...
    @property
    def network(self) -> Mapping[str, Any]: ...
    @property
    def envelopes(self) -> Iterable[Mapping[str, Any]]: ...
    def absent(self) -> Mapping[str, str]: ...


@dataclass(frozen=True)
class RawEvidence:
    """Everything one session observed, keyed for adapters.

    - ``signals``: one record per registry id, chosen as described in the module docstring
      (server-side captures have ``ctx="server"``);
    - ``skipped``: registry id to the reason the SDK gave for not collecting it, for signals
      without records (rule 2 in the module docstring);
    - ``blobs``: binary artifacts by lowercase SHA-256 hex, as stored in evidence bundles;
    - ``network``: the capture server's ``derived/network.json`` (``algorithms`` and ``values``);
    - ``page``: the payload's page information (origin, path);
    - ``contexts``: the latest record of every context a signal ran in, for the few inputs that
      live in a context other than the primary one (see :meth:`records`);
    - ``session_id``: the bundle's ``sessionId`` (the payloads' ``sid``), when known.
    """

    signals: Mapping[str, SignalRecord] = field(default_factory=dict)
    skipped: Mapping[str, str] = field(default_factory=dict)
    blobs: Mapping[str, bytes] = field(default_factory=dict)
    network: Mapping[str, Any] = field(default_factory=dict)
    page: Mapping[str, Any] = field(default_factory=dict)
    contexts: Mapping[str, Mapping[str, SignalRecord]] = field(default_factory=dict)
    session_id: str | None = None

    def records(self, signal_id: str) -> tuple[SignalRecord, ...]:
        """The latest record per context in ``CONTEXT_PREFERENCE`` order, the primary first."""
        by_ctx = self.contexts.get(signal_id)
        if by_ctx:
            return tuple(by_ctx.values())
        record = self.signals.get(signal_id)
        return () if record is None else (record,)

    @classmethod
    def from_payloads(
        cls,
        payloads: Iterable[Mapping[str, Any]],
        blobs: Mapping[str, bytes] | None = None,
        *,
        server_signals: Iterable[Mapping[str, Any] | SignalResult | SignalRecord] = (),
        network: Mapping[str, Any] | None = None,
    ) -> RawEvidence:
        """Build evidence from collect payloads in ingest order, like W5's
        ``evidence_from_payloads``.

        Each payload's ``skipped`` entries are merged by ``merge_skip_reasons``. ``blobs``
        supplies uploaded blobs by SHA-256; inline base64 blobs are decoded and checked.
        ``server_signals`` are server-side records (``ctx`` ``"server"``); ``network`` is the
        ``derived/network.json`` document.
        """
        records: list[SignalRecord] = []
        skips: list[Skip] = []
        store = {k.lower(): v for k, v in (blobs or {}).items()}
        page: dict[str, Any] = {}
        sids: set[str] = set()
        for payload in payloads:
            if isinstance(payload.get("sid"), str):
                sids.add(payload["sid"])
            records.extend(_record(item) for item in payload.get("signals", ()))
            skips.extend(skips_from_envelope(payload))
            for blob in payload.get("blobs", ()):
                if blob.get("encoding") == "base64" and "data" in blob:
                    data = base64.b64decode(blob["data"])
                    digest = hashlib.sha256(data).hexdigest()
                    if digest != blob["sha256"]:
                        raise ValueError(f"blob {blob['ref']} does not match its sha256")
                    store[digest] = data
            page.update(payload.get("page", {}))
        if len(sids) > 1:
            raise ContractError(f"payloads from several sessions: {sorted(sids)}")
        records.extend(_record(item) for item in server_signals)
        chosen, contexts = _select(records)
        return cls(
            signals=chosen,
            skipped=merge_skip_reasons(skips, chosen),
            blobs=store,
            network=dict(network or {}),
            page=page,
            contexts=contexts,
            session_id=next(iter(sids), None),
        )

    @classmethod
    def from_payload(
        cls,
        payload: Mapping[str, Any],
        blobs: Mapping[str, bytes] | None = None,
        server: Mapping[str, Any] | None = None,
    ) -> RawEvidence:
        """One payload; ``server`` maps server-side signal ids to their raw objects."""
        server_signals = []
        for signal_id, raw in (server or {}).items():
            if signal_id not in SIGNALS:
                raise ValueError(f"unknown signal id {signal_id!r}")
            server_signals.append(SignalRecord(id=signal_id, ok=True, raw=raw, ctx="server"))
        return cls.from_payloads([payload], blobs, server_signals=server_signals)

    @classmethod
    def from_directory(cls, directory: Path | str) -> RawEvidence:
        """A golden-vector directory: ``payload.json``, ``blobs/`` and optional ``server.json``."""
        root = Path(directory)
        payload = read_json((root / "payload.json").read_text(encoding="utf-8"))
        server_path = root / "server.json"
        server = (
            read_json(server_path.read_text(encoding="utf-8")) if server_path.exists() else None
        )
        return cls.from_payload(payload, _load_blob_dir(root / "blobs"), server)

    @classmethod
    def from_bundle(cls, directory: Path | str) -> RawEvidence:
        """An evidence-bundle directory (``docs/specs/evidence-bundle.md``), read as W5's
        ``load_bundle`` reads it.

        Records come from ``client/signals.jsonl`` and, when present, the server-side
        ``network/signals.jsonl``. Skip reasons and page information come from the segment
        envelopes ``client/payloads/<payloadId>.json``, in manifest ``segments`` order (by
        ``startedAt`` without a manifest); the envelopes' copies of the records are not read.
        Blobs come from ``client/blobs/<sha256>.<ext>`` and the network document from
        ``derived/network.json``, when present.
        """
        root = Path(directory)
        client = root / "client" / "signals.jsonl"
        if not client.is_file():
            raise ContractError(f"{client} is missing")
        records = [_record(item) for item in _read_jsonl(client)]
        records += [_record(item) for item in _read_jsonl(root / "network" / "signals.jsonl")]
        chosen, contexts = _select(records)
        manifest = _read_manifest(root)
        skips: list[Skip] = []
        page: dict[str, Any] = {}
        for envelope in _read_envelopes(root, manifest):
            try:
                skips.extend(skips_from_envelope(envelope))
            except ContractError as error:
                name = f"client/payloads/{envelope.get('payloadId')}.json"
                raise ContractError(f"{name}: {error}") from error
            page.update(envelope.get("page", {}))
        network_path = root / "derived" / "network.json"
        network = (
            read_json(network_path.read_text(encoding="utf-8")) if network_path.exists() else {}
        )
        return cls(
            signals=chosen,
            skipped=merge_skip_reasons(skips, chosen),
            blobs=_load_blob_dir(root / "client" / "blobs"),
            network=network,
            page=page,
            contexts=contexts,
            # Like W5's load_bundle: the manifest's sessionId, else the directory name.
            session_id=manifest.session_id if manifest is not None else root.name,
        )

    @classmethod
    def from_evidence(
        cls, evidence: EvidenceLike, blobs: Mapping[str, bytes] | None = None
    ) -> RawEvidence:
        """Adapter evidence from W5's in-memory ``Evidence`` (``nunchi_analysis.evidence``).

        Reads its records (``signals``, in arrival order), its merged absence reasons
        (``absent()``), the page information of its segment envelopes, its ``session_id`` and its
        network ``values``; the result equals :meth:`from_bundle` on the same bundle. W5's
        evidence keeps no blob bytes, and the fidelity-A adapters read canvas, WebGL and audio
        blobs: pass them as ``blobs`` (SHA-256 to bytes), or those components report
        ``blob-missing``. Without network ``algorithms``, the report lists no network entries.
        """
        records = [_record(item) for item in evidence.signals]
        chosen, contexts = _select(records)
        page: dict[str, Any] = {}
        for envelope in evidence.envelopes:
            page.update(envelope.get("page", {}))
        values = dict(evidence.network)
        return cls(
            signals=chosen,
            skipped=dict(evidence.absent()),
            blobs={key.lower(): data for key, data in (blobs or {}).items()},
            network={"values": values} if values else {},
            page=page,
            contexts=contexts,
            session_id=evidence.session_id,
        )

    def replace(
        self,
        *,
        drop: Iterable[str] = (),
        skip: Mapping[str, str] | None = None,
        raw: Mapping[str, Any] | None = None,
        network: Mapping[str, Any] | None = None,
    ) -> RawEvidence:
        """A copy with signals removed (``drop``), marked skipped, given new raw objects, or with
        another network document. A new raw object replaces the primary record."""
        removed = set(drop) | set(skip or {})
        signals = {k: v for k, v in self.signals.items() if k not in removed}
        contexts = {k: dict(v) for k, v in self.contexts.items() if k not in removed}
        skipped = dict(self.skipped)
        skipped.update(skip or {})
        for signal_id, new_raw in (raw or {}).items():
            old = signals.get(signal_id)
            ctx = old.ctx if old else "window"
            record = SignalRecord(id=signal_id, ok=True, raw=new_raw, ctx=ctx)
            signals[signal_id] = record
            if signal_id in contexts:
                contexts[signal_id][record_context(record)] = record
        return RawEvidence(
            signals=signals,
            skipped=skipped,
            blobs=self.blobs,
            network=self.network if network is None else network,
            page=self.page,
            contexts=contexts,
            session_id=self.session_id,
        )


_ABSENT = object()

MALFORMED_ERRORS: Final = (
    KeyError,
    TypeError,
    AttributeError,
    IndexError,
    ValueError,
    ArithmeticError,
    struct.error,
)
"""What adapter code raises on a raw value of an unexpected shape (see :meth:`Reader.malformed`)."""

_LAST_READ: Final = "__last_read__"
"""Key in a computation's shared cache: the ``(signal, field)`` read last, by any reader."""


class Reader:
    """Typed, gap-reporting access to raw evidence for one component of one adapter.

    Readers of one computation share ``cache``, which also remembers the value read last (an
    engine object may read through the reader that created it). Creating a reader starts a new
    component, measurement or attribute, and forgets that value.
    """

    def __init__(
        self,
        evidence: RawEvidence,
        component: str | None = None,
        cache: dict[str, Any] | None = None,
    ) -> None:
        self.evidence = evidence
        self.component = component
        self.cache: dict[str, Any] = {} if cache is None else cache
        self.cache.pop(_LAST_READ, None)

    def _read(self, signal: str, where: str | None) -> None:
        self.cache[_LAST_READ] = (signal, where)

    def malformed(self, error: BaseException) -> Missing:
        """The gap for a raw value of an unexpected shape: ``malformed``, on the value read last.

        Raw objects come from the client and nothing upstream checks their shape, so a component
        that fails on one is a gap (report reason ``error``), not a failed report. When nothing was
        read since this reader was created, the error cannot come from raw evidence and is raised
        again.
        """
        last = self.cache.get(_LAST_READ)
        if last is None:
            raise error
        signal, where = last
        return self.missing(signal, "malformed", where)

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
        record = self.evidence.signals[signal]
        if not supported_version(record):
            raise MissingInput([self.missing(signal, f"raw-version:{record.v}")])
        return record

    # -- raw values ----------------------------------------------------------------------------

    def get(self, signal: str, *path: str, default: Any = _ABSENT) -> Any:
        """The decoded raw value at ``path``, one segment per object key or list index."""
        self._read(signal, ".".join(path) or None)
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
        return self._decoded(signal, ".".join(segments) or None, node)

    def _decoded(self, signal: str, where: str | None, node: Any) -> Any:
        """``node`` decoded; a broken ``$js`` tag, or a value no canonical JSON can hold (a number
        beyond the range of a double, a key with a lone surrogate), is ``malformed`` here, where
        the signal and field are known."""
        try:
            value = decode_js(node)
            canonical_bytes(encode_js(value))
        except (ValueError, TypeError) as error:
            raise MissingInput([self.missing(signal, "malformed", where)]) from error
        return value

    def has(self, signal: str, *path: str) -> bool:
        try:
            self.get(signal, *path)
        except MissingInput:
            return False
        return True

    def fields(self, signal: str, *names: str) -> tuple[Any, ...]:
        """Several top-level fields at once; reports every absent one, not just the first."""
        self._read(signal, ",".join(names) or None)
        record = self.record(signal)
        raw = record.raw if isinstance(record.raw, Mapping) else {}
        absent = [name for name in names if name not in raw]
        if absent:
            raise MissingInput([self.missing(signal, "field-missing", name) for name in absent])
        return tuple(self._decoded(signal, name, raw[name]) for name in names)

    def variant(
        self, signal: str, name: str, *, list_field: str = "variants", run: int | None = None
    ) -> Mapping[str, Any]:
        """An entry of a variant list (``variants``) selected by ``name`` (and ``run``)."""
        entries = self.get(signal, list_field)
        label = name if run is None else f"{name}#{run}"
        for entry in entries if isinstance(entries, list) else ():
            if (
                isinstance(entry, Mapping)
                and entry.get("name") == name
                and (run is None or entry.get("run", 0) == run)
            ):
                self._read(signal, f"{list_field}[{label}]")
                return entry
        raise MissingInput([self.missing(signal, "variant-missing", f"{list_field}[{label}]")])

    def blob(self, signal: str, sha256: Any) -> bytes:
        self._read(signal, str(sha256))
        data = self.evidence.blobs.get(str(sha256).lower()) if isinstance(sha256, str) else None
        if data is None:
            raise MissingInput([self.missing(signal, "blob-missing", str(sha256))])
        return data

    # -- helpers -------------------------------------------------------------------------------

    def missing(self, signal: str, reason: str, where: str | None = None) -> Missing:
        """A ``Missing`` entry attributed to this reader's component."""
        from nunchi_analysis.adapters.base import Missing

        return Missing(signal=signal, reason=reason, field=where, component=self.component)
