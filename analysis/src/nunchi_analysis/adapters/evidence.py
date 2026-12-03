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
   (left out by the collection plan) only counts when no segment gave another reason;
3. server captures: a signal whose registry ``contexts`` include ``server`` takes its ``server``
   record first; its record in a context the registry does not list, and a client record (a
   payload or ``client/signals.jsonl``) that claims ``server``, are set aside and read by nothing;
4. unregistered ids: a record whose id the registry does not know is kept apart as stored, and a
   ``skipped`` entry for such an id gives no skip reason; neither makes the evidence unreadable.

A bundle keeps one envelope per segment in ``client/payloads/<payloadId>.json`` (the accepted
payload without inline blob data); the skip reasons come from there. ``client/signals.jsonl`` may
be absent (a bundle sealed before the first payload), JSON lines end at ``\\n`` only, and every
file is strict I-JSON. Blob references are SHA-256 content addresses.

Until W5's module is on ``main``, ``read_json``, ``BundleFormatError``, ``CONTEXT_PREFERENCE``,
``record_context``, ``Skip``, ``skips_from_envelope`` and ``merge_skip_reasons`` below reproduce
its signatures and behavior, so that importing them from ``nunchi_analysis.evidence`` instead
changes no result, and ``from_bundle`` can then delegate to its ``load_bundle``.
:meth:`RawEvidence.from_evidence` reads W5's in-memory ``Evidence`` without importing that module.
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
import re
import struct
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from types import MappingProxyType
from typing import TYPE_CHECKING, Any, Final, Protocol

from nunchi_analysis.adapters.jsvalue import UNDEFINED, decode_js, encode_js
from nunchi_analysis.adapters.normalize import canonical_bytes
from nunchi_analysis.contract import SIGNALS, BundleManifest, ContractError, SignalResult

if TYPE_CHECKING:
    from nunchi_analysis.adapters.base import Missing

__all__ = [
    "CONTEXT_PREFERENCE",
    "EVIDENCE_MERGE",
    "MALFORMED_ERRORS",
    "MAX_FILE_BYTES",
    "MAX_JSON_DEPTH",
    "PLAN_REASON",
    "RAW_VERSIONS",
    "SAME_IN_EARLIER_VERSIONS",
    "SERVER",
    "SHARED_WORKER",
    "BundleFormatError",
    "EvidenceLike",
    "MissingInput",
    "RawEvidence",
    "Reader",
    "SignalRecord",
    "Skip",
    "failed_reason",
    "is_bundle",
    "merge_skip_reasons",
    "read_json",
    "record_context",
    "skips_from_envelope",
    "supported_version",
    "webgl_image_context",
    "webgl_params_context",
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
"""Order in which a context is picked when a signal ran in several (W5's order), except that a
signal the server captures (registry ``contexts`` include ``server``) takes ``server`` first."""

SERVER: Final = "server"
SHARED_WORKER: Final = "sharedworker"

EVIDENCE_MERGE: Final = "evidence-merge-v1"
"""Id of W5's segment-merging rules, summarized in the module docstring."""

PLAN_REASON: Final = "plan"

MAX_JSON_DEPTH: Final = 64
"""Deepest nesting of arrays and objects a bundle file or payload may hold (``[]`` is one level),
as W5's loader enforces. Without a limit the stacks disagree: Go's decoder accepts 10,000 levels,
Python's parser and the recursive code after it stop near 1,000. The limit is that of
evidence-bundle.md (limits on bundle files); a payload nests at most 56 levels, which ingest
enforces, so a reader accepts any payload and sets no tighter limit of its own."""

MAX_FILE_BYTES: Final = 64 * 1024 * 1024
"""Largest bundle file a reader accepts: ``manifest.json`` and the JSON and JSON Lines files under
``client/``, ``network/`` and ``derived/`` (evidence-bundle.md, limits on bundle files). A larger
file is malformed. Client blobs are opaque bytes outside this limit: a reader checks only their
digest."""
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
        "audio.offline.variants": 2,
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
shape or other values (``env.navigator`` 1 lists plugin names, 2 plugin objects;
``audio.offline.variants`` 1 has ``panner-hrtf`` where 2 has ``panner-equalpower``), so reading
it is a gap, ``raw-version:<v>``, never a guess, unless the reader declares only fields that are
the same in that version (:data:`SAME_IN_EARLIER_VERSIONS`); a new registry version needs the
adapters updated first."""

SAME_IN_EARLIER_VERSIONS: Final[Mapping[tuple[str, str], frozenset[int]]] = MappingProxyType(
    {
        # A2 2 (W2, nunchi-dev/nunchi#60) replaced panner-hrtf with panner-equalpower; the
        # thumbmark variant is the same code in both versions.
        ("audio.offline.variants", "variants[thumbmark]"): frozenset({1}),
    }
)
"""Earlier raw versions in which a field is what it is in the :data:`RAW_VERSIONS` version.

A reader whose declared fields of a signal are all listed here reads those versions too
(:func:`~nunchi_analysis.adapters.base.earlier_versions`). A reader of any other field, or of the
whole record (``*``), reads the current version only: Signifyd's model hashes every A2 variant,
so a version 1 record would give it another value for the same browser."""


def supported_version(record: SignalRecord, earlier: frozenset[int] = frozenset()) -> bool:
    """Whether the adapters can read the record's raw shape: its version is the one in
    :data:`RAW_VERSIONS`, or one of the ``earlier`` versions the reader declared it reads the same
    (:data:`SAME_IN_EARLIER_VERSIONS`)."""
    expected = RAW_VERSIONS.get(record.id)
    return record.v is None or expected is None or record.v == expected or record.v in earlier


def failed_reason(error_name: str | None) -> str:
    """The gap reason of a collector, or of a variant read, that threw: ``failed:<ErrorName>``, or
    ``failed:Error`` when the SDK recorded no name. The name is client text, so a gap cuts a long
    one to the report's limit (:data:`~nunchi_analysis.adapters.base.DETAIL_MAX`)."""
    return f"failed:{error_name or 'Error'}"


class MissingInput(Exception):
    """Raised by :class:`Reader` when an input is unavailable; carries ``Missing`` entries."""

    def __init__(self, missing: Iterable[Missing]) -> None:
        self.missing = list(missing)
        super().__init__(", ".join(f"{m.signal}:{m.reason}" for m in self.missing))

    def unsupported(self) -> bool:
        """Whether every gap is a feature the browser lacks (``skipped:unsupported``): an
        observation in its own right, which the research models record as ``undefined``."""
        return bool(self.missing) and all(m.reason == "skipped:unsupported" for m in self.missing)


class BundleFormatError(ContractError):
    """Raised when a bundle file is missing, unreadable or malformed (W5's error type)."""


def _reject_constant(name: str) -> Any:
    raise ValueError(f"non-standard JSON constant {name}")


def _parse_float(text: str) -> float:
    value = float(text)
    if not math.isfinite(value):
        raise ValueError(f"number {text} is beyond the range of a double")
    return value


def _parse_int(text: str) -> int:
    value = int(text)
    try:
        float(value)
    except OverflowError as error:
        raise ValueError(f"number {text[:40]} is beyond the range of a double") from error
    return value


_UNPAIRED: Final = re.compile("[" + chr(0xD800) + "-" + chr(0xDFFF) + "]")


def _check_value(value: Any) -> None:
    """Reject nesting deeper than ``MAX_JSON_DEPTH`` and unpaired surrogates (the decoder leaves a
    surrogate in a str only when it is unpaired). Iterative, so depth costs no stack."""
    pending: list[tuple[Any, int]] = [(value, 0)]
    while pending:
        item, depth = pending.pop()
        if isinstance(item, str):
            if _UNPAIRED.search(item):
                raise ValueError("string holds an unpaired surrogate (not I-JSON)")
        elif isinstance(item, Mapping | list | tuple):
            if depth >= MAX_JSON_DEPTH:
                raise ValueError(f"JSON nested deeper than {MAX_JSON_DEPTH} levels")
            children = [*item.keys(), *item.values()] if isinstance(item, Mapping) else item
            pending.extend((child, depth + 1) for child in children)


def read_json(text: str | bytes) -> Any:
    """Strict I-JSON parsing (RFC 7493), as every bundle file is written.

    ``NaN`` and ``Infinity``, numbers beyond the range of a double, unpaired surrogates and nesting
    too deep to parse raise ``ValueError``, like any other invalid input.
    """
    try:
        value = json.loads(
            text,
            parse_constant=_reject_constant,
            parse_float=_parse_float,
            parse_int=_parse_int,
        )
    except RecursionError as error:
        raise ValueError(f"JSON nested deeper than {MAX_JSON_DEPTH} levels") from error
    _check_value(value)
    return value


@dataclass(frozen=True, slots=True)
class Skip:
    """One ``skipped`` entry of a payload envelope: a collector that did not run, and why."""

    signal_id: str
    reason: str
    payload_id: str | None = None


def skips_from_envelope(envelope: Mapping[str, Any]) -> list[Skip]:
    """The ``skipped`` entries of one payload envelope, in their order, including ids the
    registry does not know (rule 4: they give no absence reason)."""
    entries = envelope.get("skipped", [])
    if not isinstance(entries, list):
        raise ContractError("'skipped' must be an array")
    payload_id = envelope.get("payloadId") if isinstance(envelope.get("payloadId"), str) else None
    out: list[Skip] = []
    for entry in entries:
        if not isinstance(entry, Mapping):
            raise ContractError("a 'skipped' entry must be an object")
        signal_id, reason = entry.get("id"), entry.get("reason")
        if not isinstance(signal_id, str) or not signal_id:
            raise ContractError(f"a 'skipped' entry needs a signal id, got {signal_id!r}")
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


def _absence(skips: Iterable[Skip], recorded: Iterable[str]) -> dict[str, str]:
    """Rule 2 over the skips of registered ids (rule 4)."""
    return merge_skip_reasons((s for s in skips if s.signal_id in SIGNALS), recorded)


def record_context(record: SignalRecord | SignalResult) -> str:
    """Execution context a record is filed under (rule 1): its ``ctx``, except ``sharedworker``
    for a ``worker`` record whose raw ``globalScope`` names a ``SharedWorkerGlobalScope``."""
    if record.ctx == "worker" and isinstance(record.raw, Mapping):
        scope = record.raw.get("globalScope")
        if isinstance(scope, str) and "SharedWorkerGlobalScope" in scope:
            return SHARED_WORKER
    return record.ctx


def _registry_contexts(signal_id: str) -> tuple[str, ...]:
    meta = SIGNALS.get(signal_id)
    contexts = meta.get("contexts") if isinstance(meta, Mapping) else None
    return tuple(contexts) if isinstance(contexts, list | tuple) else ()


def _context_rank(signal_id: str, ctx: str) -> tuple[int, int]:
    if ctx == SERVER and SERVER in _registry_contexts(signal_id):
        return (0, 0)  # rule 3: the server's own capture outranks anything a client sent
    try:
        return (1, CONTEXT_PREFERENCE.index(ctx))
    except ValueError:
        return (1, len(CONTEXT_PREFERENCE))


def _misplaced(record: SignalRecord) -> bool:
    """A record of a server-captured signal in a context the registry does not list for it."""
    contexts = _registry_contexts(record.id)
    return SERVER in contexts and record.ctx not in contexts


def _rule_3(
    client: Iterable[SignalRecord], server: Iterable[SignalRecord]
) -> tuple[list[SignalRecord], tuple[SignalRecord, ...]]:
    """Rule 3: only the server writes the ``server`` context, and it writes nothing else; a
    server-captured signal's record in a context the registry does not list is set aside too.
    Returns the accepted records (client first, then server) and those set aside."""
    client, server = list(client), list(server)
    accepted = [r for r in client if r.ctx != SERVER] + [r for r in server if r.ctx == SERVER]
    refused = [r for r in client if r.ctx == SERVER] + [r for r in server if r.ctx != SERVER]
    misplaced = [r for r in accepted if _misplaced(r)]
    return [r for r in accepted if not _misplaced(r)], (*refused, *misplaced)


Contexts = dict[str, dict[str, SignalRecord]]


def _select(records: Iterable[SignalRecord]) -> tuple[dict[str, SignalRecord], Contexts]:
    """The primary record per signal, and the latest record per (signal, context) in preference
    order (rules 1 and 3)."""
    latest: Contexts = {}
    for record in records:
        latest.setdefault(record.id, {})[record_context(record)] = record
    contexts = {
        signal_id: dict(
            sorted(by_ctx.items(), key=lambda item, sid=signal_id: _context_rank(sid, item[0]))
        )
        for signal_id, by_ctx in latest.items()
    }
    chosen = {signal_id: next(iter(by_ctx.values())) for signal_id, by_ctx in contexts.items()}
    return chosen, contexts


def _registered(item: Mapping[str, Any]) -> bool:
    """False for a record whose string id the registry does not know (rule 4)."""
    signal_id = item.get("id")
    return not isinstance(signal_id, str) or signal_id in SIGNALS


def _record(item: Mapping[str, Any] | SignalResult | SignalRecord) -> SignalRecord:
    if isinstance(item, SignalRecord):
        return item
    if isinstance(item, SignalResult):
        return SignalRecord.from_result(item)
    return SignalRecord.from_result(SignalResult.from_dict(dict(item)))


def _split_unknown(
    items: Iterable[Mapping[str, Any] | SignalResult | SignalRecord],
) -> tuple[list[SignalRecord], list[Mapping[str, Any]]]:
    """Records, and apart the records of unregistered ids, kept as given (rule 4)."""
    records: list[SignalRecord] = []
    unknown: list[Mapping[str, Any]] = []
    for item in items:
        if isinstance(item, Mapping) and not _registered(item):
            unknown.append(item)
        else:
            records.append(_record(item))
    return records, unknown


def _load_blob_dir(directory: Path) -> dict[str, bytes]:
    blobs: dict[str, bytes] = {}
    if directory.is_dir():
        for path in sorted(directory.iterdir()):
            data = path.read_bytes()
            digest = hashlib.sha256(data).hexdigest()
            if path.name.split(".")[0] != digest:
                raise BundleFormatError(f"{path.name} does not match its content hash")
            blobs[digest] = data
    return blobs


def _describe(error: Exception) -> str:
    """The message of a parsing error; type errors and missing keys also name their type."""
    return str(error) if isinstance(error, ValueError) else f"{type(error).__name__}: {error}"


def _read_file(path: Path) -> bytes:
    """The bytes of a bundle file, which holds at most :data:`MAX_FILE_BYTES`."""
    try:
        with path.open("rb") as file:
            data = file.read(MAX_FILE_BYTES + 1)
    except OSError as error:
        raise BundleFormatError(f"cannot read {path}: {error}") from error
    if len(data) > MAX_FILE_BYTES:
        raise BundleFormatError(f"{path} is larger than {MAX_FILE_BYTES} bytes")
    return data


def _read_jsonl(path: Path) -> tuple[list[SignalRecord], list[Mapping[str, Any]]]:
    """One record per line, and apart the records of unregistered ids (rule 4). Lines end at
    ``\\n`` only: canonical JSON writes U+2028, U+2029 and U+0085 literally inside strings, where
    ``str.splitlines`` would cut a record apart."""
    records: list[SignalRecord] = []
    unknown: list[Mapping[str, Any]] = []
    lines = _read_file(path).split(b"\n")
    for number, line in enumerate(lines, start=1):
        if not line.strip():
            continue
        try:
            data = read_json(line.decode("utf-8"))
            if not isinstance(data, dict):
                raise ContractError("a line must hold one JSON object")
            if not _registered(data):
                unknown.append(data)
                continue
            records.append(_record(data))
        except (ValueError, TypeError, KeyError, ContractError) as error:
            raise BundleFormatError(f"{path}:{number}: {_describe(error)}") from error
    return records, unknown


def _read_object(path: Path) -> dict[str, Any]:
    content = _read_file(path)
    try:
        data = read_json(content)
    except ValueError as error:
        raise BundleFormatError(f"cannot read {path}: {error}") from error
    if not isinstance(data, dict):
        raise BundleFormatError(f"{path} must hold a JSON object")
    return data


def is_bundle(directory: Path | str) -> bool:
    """Whether :meth:`RawEvidence.from_bundle` reads ``directory``: it has ``manifest.json``, or
    ``client/signals.jsonl`` before the manifest is written. A bundle sealed before the first
    payload has only the manifest."""
    root = Path(directory)
    return (root / "manifest.json").is_file() or (root / "client" / "signals.jsonl").is_file()


def _read_manifest(root: Path) -> BundleManifest | None:
    path = root / "manifest.json"
    if not path.is_file():
        return None
    try:
        return BundleManifest.from_dict(_read_object(path))
    except (ContractError, ValueError, TypeError, KeyError) as error:
        if isinstance(error, BundleFormatError):
            raise
        raise BundleFormatError(f"{path}: {_describe(error)}") from error


def _read_envelopes(root: Path, manifest: BundleManifest | None) -> list[dict[str, Any]]:
    """Segment envelopes in segment order: manifest ``segments``, else ``startedAt``."""
    folder = root / "client" / "payloads"
    if not folder.is_dir():
        return []
    envelopes: dict[str, dict[str, Any]] = {}
    for path in sorted(folder.glob("*.json")):
        envelope = _read_object(path)
        if envelope.get("payloadId") != path.stem:
            raise BundleFormatError(f"{path}: payloadId does not match the file name")
        envelopes[path.stem] = envelope
    if manifest is not None and manifest.segments:
        order = [segment.payload_id for segment in manifest.segments]
        stray = sorted(set(envelopes) - set(order))
        if stray:
            raise BundleFormatError(f"payload envelopes without a manifest segment: {stray}")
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
    - ``session_id``: the bundle's ``sessionId`` (the payloads' ``sid``), when known;
    - ``set_aside`` and ``unknown``: the records rules 3 and 4 keep out, for audit only.
    """

    signals: Mapping[str, SignalRecord] = field(default_factory=dict)
    skipped: Mapping[str, str] = field(default_factory=dict)
    blobs: Mapping[str, bytes] = field(default_factory=dict)
    network: Mapping[str, Any] = field(default_factory=dict)
    page: Mapping[str, Any] = field(default_factory=dict)
    contexts: Mapping[str, Mapping[str, SignalRecord]] = field(default_factory=dict)
    session_id: str | None = None
    set_aside: tuple[SignalRecord, ...] = ()
    unknown: tuple[Mapping[str, Any], ...] = ()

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
        ``derived/network.json`` document. A JSON object nested deeper than ``MAX_JSON_DEPTH``
        raises ``ContractError``, as a bundle file that deep is refused.
        """
        payloads = list(payloads)
        server_signals = list(server_signals)
        for item in (*payloads, *server_signals):
            if isinstance(item, Mapping):
                try:
                    _check_value(item)
                except ValueError as error:
                    raise ContractError(str(error)) from error
        client: list[SignalRecord] = []
        unknown: list[Mapping[str, Any]] = []
        skips: list[Skip] = []
        store = {k.lower(): v for k, v in (blobs or {}).items()}
        page: dict[str, Any] = {}
        sids: set[str] = set()
        for payload in payloads:
            if isinstance(payload.get("sid"), str):
                sids.add(payload["sid"])
            records, strangers = _split_unknown(payload.get("signals", ()))
            client.extend(records)
            unknown.extend(strangers)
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
        server, strangers = _split_unknown(server_signals)
        unknown.extend(strangers)
        accepted, set_aside = _rule_3(client, server)
        chosen, contexts = _select(accepted)
        return cls(
            signals=chosen,
            skipped=_absence(skips, chosen),
            blobs=store,
            network=dict(network or {}),
            page=page,
            contexts=contexts,
            session_id=next(iter(sids), None),
            set_aside=set_aside,
            unknown=tuple(unknown),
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

        Records come from ``client/signals.jsonl``, which a bundle sealed before the first
        payload does not have, and, when present, the server-side ``network/signals.jsonl``.
        Skip reasons and page information come from the segment envelopes
        ``client/payloads/<payloadId>.json``, in manifest ``segments`` order (by ``startedAt``
        without a manifest); the envelopes' copies of the records are not read. Blobs come from
        ``client/blobs/<sha256>.<ext>`` and the network document from ``derived/network.json``,
        when present. A malformed file raises :class:`BundleFormatError`, as does one past the
        limits of bundle files (:data:`MAX_JSON_DEPTH` levels, :data:`MAX_FILE_BYTES`); every file
        within them is read, and a blob is checked against its digest only.
        """
        root = Path(directory)
        if not root.is_dir():
            raise BundleFormatError(f"{root} is not a bundle directory")
        client_path = root / "client" / "signals.jsonl"
        if not is_bundle(root):
            raise BundleFormatError(
                f"{root} holds no bundle: manifest.json and {client_path} are missing"
            )
        manifest = _read_manifest(root)
        server_path = root / "network" / "signals.jsonl"
        client, client_unknown = _read_jsonl(client_path) if client_path.is_file() else ([], [])
        server, server_unknown = _read_jsonl(server_path) if server_path.is_file() else ([], [])
        accepted, set_aside = _rule_3(client, server)
        chosen, contexts = _select(accepted)
        skips: list[Skip] = []
        page: dict[str, Any] = {}
        for envelope in _read_envelopes(root, manifest):
            try:
                skips.extend(skips_from_envelope(envelope))
            except (ContractError, TypeError, KeyError) as error:
                name = f"client/payloads/{envelope.get('payloadId')}.json"
                raise BundleFormatError(f"{name}: {error}") from error
            page.update(envelope.get("page", {}))
        network_path = root / "derived" / "network.json"
        network = _read_object(network_path) if network_path.is_file() else {}
        return cls(
            signals=chosen,
            skipped=_absence(skips, chosen),
            blobs=_load_blob_dir(root / "client" / "blobs"),
            network=network,
            page=page,
            contexts=contexts,
            # Like W5's load_bundle: the manifest's sessionId, else the directory name.
            session_id=manifest.session_id if manifest is not None else root.name,
            set_aside=set_aside,
            unknown=(*client_unknown, *server_unknown),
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
        # W5's Evidence applies rules 3 and 4 itself: its signals hold the accepted records only.
        records = [_record(item) for item in evidence.signals]
        accepted = [record for record in records if not _misplaced(record)]
        chosen, contexts = _select(accepted)
        page: dict[str, Any] = {}
        for envelope in evidence.envelopes:
            page.update(envelope.get("page", {}))
        values = dict(evidence.network)
        set_aside = tuple(_record(item) for item in getattr(evidence, "set_aside", ()))
        return cls(
            signals=chosen,
            skipped=dict(evidence.absent()),
            blobs={key.lower(): data for key, data in (blobs or {}).items()},
            network={"values": values} if values else {},
            page=page,
            contexts=contexts,
            session_id=evidence.session_id,
            set_aside=(*set_aside, *(r for r in records if _misplaced(r))),
            unknown=tuple(getattr(evidence, "unknown", ())),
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
            version = old.v if old else None
            record = SignalRecord(id=signal_id, ok=True, raw=new_raw, ctx=ctx, v=version)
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
            set_aside=self.set_aside,
            unknown=self.unknown,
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
    RecursionError,  # a hand-built value too deep for the decoders (loaders refuse such input)
)
"""What adapter code raises on a raw value of an unexpected shape (see :meth:`Reader.malformed`)."""

_LAST_READ: Final = "__last_read__"
"""Key in a computation's shared cache: the ``(signal, field)`` read last, by any reader (the
fields :meth:`Reader.fields` reads together are one entry, ``None`` a record read whole)."""

_SHA256: Final = re.compile(r"[0-9a-fA-F]{64}")
"""A blob reference: the SHA-256 of the blob, in hex (W9-contract section 1.3)."""


class Reader:
    """Typed, gap-reporting access to raw evidence for one component of one adapter.

    Readers of one computation share ``cache``, which also remembers the value read last (an
    engine object may read through the reader that created it). Creating a reader starts a new
    component, measurement or attribute, and forgets that value. ``earlier`` holds, per signal, the
    earlier raw versions the component also reads (:data:`SAME_IN_EARLIER_VERSIONS`).
    """

    def __init__(
        self,
        evidence: RawEvidence,
        component: str | None = None,
        cache: dict[str, Any] | None = None,
        earlier: Mapping[str, frozenset[int]] | None = None,
    ) -> None:
        self.evidence = evidence
        self.component = component
        self.earlier: Mapping[str, frozenset[int]] = earlier or {}
        self.cache: dict[str, Any] = {} if cache is None else cache
        self.cache.pop(_LAST_READ, None)

    def _read(self, signal: str, where: str | None) -> None:
        self.cache[_LAST_READ] = (signal, where)

    def malformed(self, error: BaseException) -> Missing:
        """The gap for a raw value of an unexpected shape: ``malformed``, on the field read last.

        Raw objects come from the client and nothing upstream checks their shape, so a component
        that fails on one is a gap (report reason ``error``), not a failed report. The field read
        last holds the value at fault because a component uses a raw value before it reads the
        next one, or checks the value where it reads it when it has to keep it while reading
        others (:meth:`text`); the fields a step reads together are named together. The adapter
        fuzz (tests/adapters/test_adapters_fuzz.py) holds every adapter to this. When nothing was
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
            return failed_reason(record.err_name)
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
        if not supported_version(record, self.earlier.get(signal, frozenset())):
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
        """``node`` decoded; an object with a ``$js`` member that is no tag of a raw value (a
        broken or unknown tag, or the report's ``error`` tag), or a value no canonical JSON can
        hold (a number beyond the range of a double, a key with a lone surrogate), is
        ``malformed`` here, where the signal and field are known."""
        try:
            value = decode_js(node)
            canonical_bytes(encode_js(value))
        except (ValueError, TypeError) as error:
            raise MissingInput([self.missing(signal, "malformed", where)]) from error
        return value

    def text(self, signal: str, *path: str, absent: str | None = None) -> str:
        """The string at ``path``, for a field W9-contract section 2 defines as a string, read by
        a component that keeps it while it reads other fields. Any other value is ``malformed``
        here, where it is read: a later step failing on it would be blamed on the field read last
        (:meth:`malformed`). With ``absent``, ``null`` and ``undefined`` read as that string: W1
        writes ``null`` for a navigator property the browser does not have, where the library
        sees ``undefined``."""
        value = self.get(signal, *path)
        if absent is not None and (value is None or value is UNDEFINED):
            return absent
        if not isinstance(value, str):
            raise MissingInput([self.missing(signal, "malformed", ".".join(path) or None)])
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
        self,
        signal: str,
        name: str,
        *,
        list_field: str = "variants",
        run: int | None = None,
        key: str = "name",
    ) -> Mapping[str, Any]:
        """An entry of a variant list (``variants``) selected by ``name`` (and ``run``): the entry
        whose ``key`` member is ``name`` (``request`` for render.webgpu's ``adapters``)."""
        entries = self.get(signal, list_field)
        label = name if run is None else f"{name}#{run}"
        for entry in entries if isinstance(entries, list) else ():
            if (
                isinstance(entry, Mapping)
                and entry.get(key) == name
                and (run is None or entry.get("run", 0) == run)
            ):
                self._read(signal, f"{list_field}[{label}]")
                return entry
        raise MissingInput([self.missing(signal, "variant-missing", f"{list_field}[{label}]")])

    def blob(self, signal: str, sha256: Any, where: str | None = None) -> bytes:
        """The blob whose SHA-256 is ``sha256``, which the raw field ``where`` holds. A value that
        is not a SHA-256 (:data:`_SHA256`) names no blob and is ``malformed`` there, as a value of
        another type is; a hash the bundle has no blob for is ``blob-missing``, named by the
        hash."""
        if not isinstance(sha256, str) or _SHA256.fullmatch(sha256) is None:
            raise MissingInput([self.missing(signal, "malformed", where)])
        self._read(signal, sha256)
        data = self.evidence.blobs.get(sha256.lower())
        if data is None:
            raise MissingInput([self.missing(signal, "blob-missing", sha256)])
        return data

    def variant_blob(self, signal: str, name: str, key: str, *, run: int | None = None) -> bytes:
        """The blob a variant entry names in ``key`` (``pngSha256``, ``rgbaSha256``).

        A variant whose drawing threw holds the error and no hash, as W2's SDK records each run
        without an image: the gap is ``failed:<ErrorName>`` on that variant, as for a collector
        that failed, rather than a blob named ``None``. A missing hash without an error is
        ``malformed``."""
        entry = self.variant(signal, name, run=run)
        label = f"variants[{name if run is None else f'{name}#{run}'}]"
        digest, error = entry.get(key), entry.get("error")
        if digest is None and isinstance(error, Mapping) and isinstance(error.get("name"), str):
            raise MissingInput([self.missing(signal, failed_reason(error["name"]), label)])
        return self.blob(signal, digest, f"{label}.{key}")

    # -- helpers -------------------------------------------------------------------------------

    def missing(self, signal: str, reason: str, where: str | None = None) -> Missing:
        """A ``Missing`` entry attributed to this reader's component."""
        from nunchi_analysis.adapters.base import Missing

        return Missing(signal=signal, reason=reason, field=where, component=self.component)


WEBGL_PARAMS_CONTEXTS: Final = ("webgl", "experimental-webgl", None)
WEBGL_IMAGE_CONTEXTS: Final = ("webgl", None)
_NO_CONTEXT_TYPE: Final = object()


def _context_type(r: Reader, signal: str, allowed: tuple[str | None, ...]) -> str | None:
    if r.skip_reason(signal) == "unsupported":  # no WebGL interface: no context either
        return None
    value = r.get(signal, "contextType", default=_NO_CONTEXT_TYPE)
    if value is _NO_CONTEXT_TYPE or value not in allowed:
        raise MissingInput([r.missing(signal, "malformed", "contextType")])
    return value


def webgl_params_context(r: Reader) -> str | None:
    """``contextType`` of render.webgl-params: the WebGL 1 context obtained in FingerprintJS's order
    (``"webgl"``, then ``"experimental-webgl"``), or ``None`` when the browser has the WebGL
    interface and created no context, or has no WebGL interface (the signal skipped as
    ``unsupported``), where the libraries give the same values (adapters-r4-5).

    No context is a known state of the browser, not a gap (adapters-w9-5): each reader gives what
    its library or model gives without one, as for render.webgl-image
    (:func:`webgl_image_context`). A record without the member, or with any other value, is
    ``malformed``."""
    return _context_type(r, "render.webgl-params", WEBGL_PARAMS_CONTEXTS)


def webgl_image_context(r: Reader) -> str | None:
    """``contextType`` of render.webgl-image: ``"webgl"`` when the images were drawn, ``None`` when
    the browser has the WebGL interface and created no context.

    W2's SDK records that browser (headless Firefox on Linux without GL, ``webgl.disabled``,
    Chromium's ``--disable-3d-apis``) as a successful signal with ``contextType: null`` and every
    variant carrying the error and no image; a browser without the interface is skipped as
    ``unsupported`` and reads as ``None`` too (adapters-r4-5). Readers test this member, never
    the error text (review sdk-render-r3-1). The raw version stayed 1 when the member was added,
    so a record without it cannot be told apart by its version: it is ``malformed``, as is any
    other value, rather than read as having images or not.
    """
    return _context_type(r, "render.webgl-image", WEBGL_IMAGE_CONTEXTS)
