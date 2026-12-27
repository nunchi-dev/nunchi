"""Raw evidence as adapters see it, and a reader that reports exactly what is missing.

Adapters never read collector output directly. They go through :class:`Reader`, which resolves
a signal record and a path inside its ``raw`` object, decodes JavaScript values that JSON cannot
carry (``NaN``, ``undefined``, typed arrays; see ``jsvalue.decode_js``) and raises
:class:`MissingInput` with a precise reason when something is absent.

Bundles are read and segments merged by W5's ``nunchi_analysis.evidence`` (``evidence-merge-v1``,
whose docstring has the rules); :class:`RawEvidence` adds what W5's ``Evidence`` does not keep and
adapters need: blob bytes, the page information and the network document with its algorithm ids.
"""

from __future__ import annotations

import base64
import re
import struct
from collections.abc import Iterable, Iterator, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from types import MappingProxyType
from typing import TYPE_CHECKING, Any, Final

from nunchi_analysis.adapters.jsvalue import decode_js, encode_js
from nunchi_analysis.adapters.normalize import canonical_bytes
from nunchi_analysis.canonical import canonical_fits, sha256_hex
from nunchi_analysis.contract import SIGNALS, BundleManifest, ContractError, SignalResult
from nunchi_analysis.evidence import (
    NETWORK_VALUES_FILE,
    SERVER,
    BundleFormatError,
    Evidence,
    MemoryBudget,
    Skip,
    _by_source,
    _check_value,
    _envelope,
    _registered,
    load_bundle,
    read_bundle_file,
    read_json,
    record_context,
    skips_from_envelope,
)

if TYPE_CHECKING:
    from nunchi_analysis.adapters.base import Missing

__all__ = [
    "MALFORMED_ERRORS",
    "RAW_MAX",
    "RAW_MAX_OF",
    "RAW_VERSIONS",
    "SAME_IN_EARLIER_VERSIONS",
    "VOICES_MAX",
    "BlobFiles",
    "MissingInput",
    "RawEvidence",
    "Reader",
    "SignalRecord",
    "failed_reason",
    "is_bundle",
    "load_blobs",
    "pcm_samples",
    "png_data_url",
    "supported_version",
    "webgl_image_context",
    "webgl_params_context",
]


RAW_MAX: Final = 128 * 1024
"""The most bytes of canonical JSON in a raw value the adapters read, but for :data:`RAW_MAX_OF`.
The ``connections`` of a server record do not count, as no adapter reads them: they repeat the
fields of each connection of the visit, up to 16 KiB of each of 128.
The largest of the golden vectors holds 17 KB, and what the SDK writes in a real browser about 40 KB
(``env.api-surface``, ``render.fonts``). A client may send one of 16 MiB, for a few KB of compressed
request, and the libraries' own serializers turn that into minutes and GiB of work, in the length
of the value alone."""

RAW_MAX_OF: Final[Mapping[str, int]] = MappingProxyType({"audio.speech-voices": 4 * 2**20})
"""The same limit for a signal whose real records pass :data:`RAW_MAX`: Firefox on Linux lists
every voice of speech-dispatcher, up to 14,805 in 2.4 MB (Mozilla bug 2043374)."""

VOICES_MAX: Final = 30_000
"""The most voices of audio.speech-voices the adapters read."""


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
        "render.canvas2d": 3,
        "render.domrect-svg": 1,
        "render.fonts": 2,
        "render.mathml": 1,
        "render.webgl-image": 2,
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
        # R1 3 and R7 2 (Firefox canvas randomization) only add the top-level ``pngCore``; the
        # variants are the same as in R1 2 and R7 1.
        **{
            ("render.canvas2d", field): frozenset({2})
            for field in (
                "variants",
                "variants[clientjs]",
                "variants[fpjs-geometry]",
                "variants[fpjs-geometry].pngSha256",
                "variants[fpjs-text]",
                "variants[fpjs-text].pngSha256",
                "variants[thumbmark]",
            )
        },
        **{
            ("render.webgl-image", field): frozenset({1})
            for field in ("contextType", "variants", "variants[thumbmark]")
        },
    }
)
"""Earlier raw versions in which a field is what it is in the :data:`RAW_VERSIONS` version.

A reader whose declared fields of a signal are all listed here reads those versions too
(:func:`~nunchi_analysis.adapters.base.earlier_versions`). A reader of any other field, or of the
whole record (``*``), reads the current version only: Signifyd's model hashes every A2 variant,
so a version 1 record would give it another value for the same browser."""


PNG_MAX: Final = 2**20
"""The most bytes of a canvas image. The largest canvas the libraries draw is 300 x 150 pixels,
180,000 bytes of RGBA; a client may name any blob, of up to 16 MiB."""


def png_data_url(png: bytes) -> str:
    """``canvas.toDataURL()`` of the image. A blob over :data:`PNG_MAX` is no image of a canvas the
    libraries draw, and raises ``ValueError``."""
    if len(png) > PNG_MAX:
        raise ValueError(f"a canvas image of {len(png)} bytes")
    return "data:image/png;base64," + base64.b64encode(png).decode("ascii")


PCM_FRAMES: Final = 5000
"""The frames of the buffer the libraries render (``params.context.length`` of A1 and A2)."""


def pcm_samples(pcm: bytes) -> tuple[float, ...]:
    """The float32 little-endian samples of the rendered buffer. A longer blob is none, and raises
    ``ValueError``."""
    if len(pcm) > PCM_FRAMES * 4:
        raise ValueError(f"an audio buffer of {len(pcm)} bytes")
    return struct.unpack(f"<{len(pcm) // 4}f", pcm)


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


def _records(
    items: Iterable[Mapping[str, Any] | SignalResult], unknown: list[Mapping[str, Any]]
) -> list[SignalResult]:
    """Parsed records; those of unregistered ids go to ``unknown`` as given (rule 4)."""
    records: list[SignalResult] = []
    for item in items:
        if isinstance(item, SignalResult):
            records.append(item)
        elif _registered(item):
            records.append(SignalResult.from_dict(dict(item)))
        else:
            unknown.append(item)
    return records


class BlobFiles(Mapping[str, bytes]):
    """The blobs of a directory, ``<sha256>.<ext>``, by SHA-256 in lowercase hex.

    A session may hold a GiB of blobs, and the adapters read a handful. So a blob is read when it
    is asked for, then checked against its digest only, and not kept. One that cannot be read or
    does not match its name raises :class:`BundleFormatError`. With a ``budget``, a blob that
    would not fit in what is left of it, at twice its size while it is read and used, raises
    :class:`~nunchi_analysis.evidence.BundleTooLargeError` before it is read.
    """

    checks_digests: Final = True
    """Every blob read is checked against its SHA-256 (``derive``'s ``sha256-v1`` relies on it)."""

    def __init__(self, root: Path, directory: Path, budget: MemoryBudget | None = None) -> None:
        self._root = root
        self._budget = budget
        paths = sorted(directory.iterdir()) if directory.is_dir() else []
        self._paths = {path.name.partition(".")[0]: path for path in reversed(paths)}

    def __getitem__(self, digest: str) -> bytes:
        path = self._paths[digest]
        if self._budget is not None and self._budget.limit is not None:
            try:
                size = path.stat().st_size
            except OSError:  # gone, or a dangling link: reading it says what is wrong
                size = 0
            self._budget.take(path, 2 * size)
        data = read_bundle_file(self._root, path)  # refuses a FIFO or a link out of the bundle
        if data is None:
            raise BundleFormatError(f"{path} was removed")
        if sha256_hex(data) != digest:
            raise BundleFormatError(f"{path.name} does not match its content hash")
        return data

    def __contains__(self, digest: object) -> bool:
        return digest in self._paths

    def __iter__(self) -> Iterator[str]:
        return iter(self._paths)

    def __len__(self) -> int:
        return len(self._paths)


_BLOBS: Final = "client/blobs/"


def load_blobs(
    root: Path,
    manifest: BundleManifest | None = None,
    *,
    memory_budget: int | MemoryBudget | None = None,
) -> BlobFiles:
    """The blobs of a bundle (``client/blobs/``). One the ``manifest`` lists must be there, like
    any other file analysis reads: a partial copy cannot be recomputed. ``memory_budget`` is
    checked before each blob is read (:class:`BlobFiles`)."""
    for entry in manifest.files if manifest is not None else ():
        if entry.path.startswith(_BLOBS) and not (root / entry.path).is_file():
            raise BundleFormatError(
                f"{root / entry.path} is missing although the manifest lists it"
            )
    return BlobFiles(root, root / _BLOBS, MemoryBudget.of(memory_budget))


def _network_document(root: Path, budget: MemoryBudget | None = None) -> dict[str, Any]:
    """``derived/network.json`` whole: ``load_bundle`` keeps only its ``values``."""
    path = root / NETWORK_VALUES_FILE
    data = read_bundle_file(root, path) if budget is None else budget.read(root, path)
    if data is None:
        return {}
    if budget is not None:
        budget.parse(path, data, keeps=True)
    document = read_json(data)  # load_bundle has checked that it is an object
    if budget is not None:
        budget.release(len(data))
    if not isinstance(document.get("algorithms", {}), dict):
        raise BundleFormatError(f"{path}: 'algorithms' must be an object")
    return document


def is_bundle(directory: Path | str) -> bool:
    """Whether :meth:`RawEvidence.from_bundle` reads ``directory``: it has ``manifest.json``, or
    ``client/signals.jsonl`` before the manifest is written. A bundle sealed before the first
    payload has only the manifest."""
    root = Path(directory)
    return (root / "manifest.json").is_file() or (root / "client" / "signals.jsonl").is_file()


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
    fits: dict[int, bool] = field(default_factory=dict, init=False, repr=False, compare=False)
    """Whether a record's raw value is within its limit, by the record's ``id``."""

    def too_large(self, record: SignalRecord) -> bool:
        """Whether the record's raw value is over the limit of its signal (:data:`RAW_MAX`,
        :data:`RAW_MAX_OF`, :data:`VOICES_MAX`), so that no adapter reads it."""
        known = self.fits
        if id(record) not in known:
            raw = record.raw
            if record.ctx == SERVER and isinstance(raw, Mapping):
                raw = {name: value for name, value in raw.items() if name != "connections"}
            voices = raw.get("voices") if isinstance(raw, Mapping) else None
            known[id(record)] = not (
                record.id == "audio.speech-voices"
                and isinstance(voices, list)
                and len(voices) > VOICES_MAX
            ) and canonical_fits(raw, RAW_MAX_OF.get(record.id, RAW_MAX))
        return not known[id(record)]

    def records(self, signal_id: str) -> tuple[SignalRecord, ...]:
        """The latest record per context in W5's ``CONTEXT_PREFERENCE`` order, the primary first."""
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
        server_signals: Iterable[Mapping[str, Any] | SignalResult] = (),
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
        client: list[SignalResult] = []
        unknown: list[Mapping[str, Any]] = []
        skips: list[Skip] = []
        store = {k.lower(): v for k, v in (blobs or {}).items()}
        sids: set[str] = set()
        for payload in payloads:
            if isinstance(payload.get("sid"), str):
                sids.add(payload["sid"])
            client.extend(_records(payload.get("signals", ()), unknown))
            skips.extend(skips_from_envelope(payload))
            for blob in payload.get("blobs", ()):
                if blob.get("encoding") == "base64" and "data" in blob:
                    data = base64.b64decode(blob["data"])
                    digest = sha256_hex(data)
                    if digest != blob["sha256"]:
                        raise ValueError(f"blob {blob['ref']} does not match its sha256")
                    store[digest] = data
        if len(sids) > 1:
            raise ContractError(f"payloads from several sessions: {sorted(sids)}")
        accepted, refused = _by_source(client, _records(server_signals, unknown))
        merged = Evidence(
            session_id=next(iter(sids), ""),
            signals=accepted,
            skips=tuple(skips),
            envelopes=tuple(map(_envelope, payloads)),  # the fields load_bundle keeps
            set_aside=refused,
            unknown=tuple(unknown),
        )
        return cls.from_evidence(merged, store, network)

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
            version = RAW_VERSIONS.get(signal_id, 1)
            server_signals.append(
                {"id": signal_id, "v": version, "ctx": "server", "ok": True, "ms": 0, "raw": raw}
            )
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
        return cls.from_payload(payload, BlobFiles(root, root / "blobs"), server)

    @classmethod
    def from_bundle(
        cls, directory: Path | str, *, memory_budget: int | MemoryBudget | None = None
    ) -> RawEvidence:
        """An evidence-bundle directory (``docs/specs/evidence-bundle.md``), read as W5's
        ``load_bundle`` reads it.

        Records, skip reasons and page information are W5's (:meth:`from_evidence`). Blobs come
        from ``client/blobs/<sha256>.<ext>`` (:func:`load_blobs`), and the network document, with
        its algorithm ids, from ``derived/network.json``. A malformed file raises
        :class:`BundleFormatError`: a blob when an adapter reads it, any other file here.
        ``memory_budget`` bounds the memory all of this takes, as in ``load_bundle``.
        """
        root = Path(directory)
        budget = MemoryBudget.of(memory_budget)
        evidence = load_bundle(root, memory_budget=budget)
        blobs = load_blobs(root, evidence.manifest, memory_budget=budget)
        return cls.from_evidence(evidence, blobs, _network_document(root, budget))

    @classmethod
    def from_evidence(
        cls,
        evidence: Evidence,
        blobs: Mapping[str, bytes] | None = None,
        network: Mapping[str, Any] | None = None,
    ) -> RawEvidence:
        """Adapter evidence from W5's in-memory ``Evidence``.

        W5's evidence keeps no blob bytes, and the fidelity-A adapters read canvas, WebGL and
        audio blobs: pass them as ``blobs`` (SHA-256 to bytes), or those components report
        ``blob-missing``. It keeps only the ``values`` of ``derived/network.json``: pass the
        document as ``network``, or the report lists no network entries.
        """
        contexts = {
            signal_id: {
                ctx: SignalRecord.from_result(record)
                for ctx, record in evidence.records(signal_id).items()
            }
            for signal_id in evidence.signal_ids()
        }
        page: dict[str, Any] = {}
        for envelope in evidence.envelopes:
            if isinstance(envelope.get("page"), Mapping):
                page.update(envelope["page"])
        if network is None:
            network = {"values": dict(evidence.network)} if evidence.network else {}
        return cls(
            signals={key: next(iter(by_ctx.values())) for key, by_ctx in contexts.items()},
            skipped=dict(evidence.absent()),
            blobs=blobs
            if isinstance(blobs, BlobFiles)
            else {key.lower(): data for key, data in (blobs or {}).items()},
            network=dict(network),
            page=page,
            contexts=contexts,
            session_id=evidence.session_id or None,
            set_aside=tuple(SignalRecord.from_result(item) for item in evidence.set_aside),
            unknown=evidence.unknown,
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
        again; so is a :class:`BundleFormatError`, a blob file that is not what its name says.
        """
        last = self.cache.get(_LAST_READ)
        if last is None or isinstance(error, BundleFormatError):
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
        if self.evidence.too_large(record):
            raise MissingInput([self.missing(signal, "malformed", ".".join(path) or None)])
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

    def text(self, signal: str, *path: str) -> str:
        """The string at ``path``, for a field W9-contract section 2 defines as a string, read by
        a component that keeps it while it reads other fields. Any other value is ``malformed``
        here, where it is read: a later step failing on it would be blamed on the field read last
        (:meth:`malformed`)."""
        value = self.get(signal, *path)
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
        if self.evidence.too_large(record):
            raise MissingInput([self.missing(signal, "malformed", name) for name in names])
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
