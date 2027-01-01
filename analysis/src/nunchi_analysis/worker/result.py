"""What the analysis of one bundle gives: the parts of the upload, and the session's record.

The sealed parts are ``recompute``'s documents byte for byte. ``index/anomalies.json`` is made
from the verdicts here (docs/specs/demo-api.md, "GET /v1/anomalies"). ``index/uniqueness.json``
is not: it depends on the dataset, which the process that computes this never sees.

A ``Record`` is all that the dataset keeps of a contributed session, and the visitor whom
uniqueness compares with it: digests, never a raw value. It leaves out the signals that identify
a visit or a visitor instead of a browser: those the registry calls volatile (addresses, round
trips, behaviour), those of storage, and those in ``PER_VISIT``.

An analysis also gives the values behind the record's signal digests (``Analysis.values``): the
normalized fields of each recorded signal that its L1 hash covers. Only a copy in ClickHouse
keeps them (``nunchi_analysis.worker.mirror``); the index holds them only until ClickHouse took
them (its ``outbox``), and its row of the session never does.
"""

from __future__ import annotations

import hashlib
import ipaddress
from collections.abc import Mapping
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Final

from nunchi_analysis.adapters.evidence import load_blobs
from nunchi_analysis.canonical import canonical_bytes, digest
from nunchi_analysis.contract import SIGNALS, BundleManifest
from nunchi_analysis.evidence import Evidence, load_bundle, merged
from nunchi_analysis.metrics import os_family, stored_ids_from_audit
from nunchi_analysis.normalize import UA_PARSE_V2, UserAgent, normalize_evidence, parse_user_agent
from nunchi_analysis.recompute import Derived, recompute
from nunchi_analysis.rules import VERDICT_NAMES, RuleContext
from nunchi_analysis.versioning import get_suite

__all__ = [
    "ANOMALIES_PART",
    "FINGERPRINTS",
    "MAX_VALUE_BYTES",
    "PARTS_OF",
    "PER_VISIT",
    "RECORDED_SIGNALS",
    "UNIQUENESS_PART",
    "Analysis",
    "Record",
    "analyse",
    "parse_time",
    "reduced_params",
]

ANOMALIES_PART: Final = "index/anomalies.json"
UNIQUENESS_PART: Final = "index/uniqueness.json"

FINGERPRINTS: Final = ("browserFP", "deviceFP", "networkFP")

MAX_VALUE_BYTES: Final = 64 * 1024
"""The largest value (``Analysis.values``) that is given as it is: a larger one is given in its
digest form, ``{"$digest": SHA-256 of its canonical JSON, "bytes": its length}``."""

PER_VISIT: Final[Mapping[str, str]] = {
    "audio.live.fft": "a sample of a tone when it was first heard, and whether it came in time",
    "css.nojs-probes": "which of the loads came before the payload, after which none is taken",
    "hw.pointer": "how often the pointer moved, how hard it was pressed, and the time between",
    "net.dns.resolver": "whether a lookup came: no more of it is hashed",
    "net.http3.quic": "whether the browser came over HTTP/3, too: no more of it is hashed",
}
"""Signals that the registry has as stable, though what the latest suite hashes of them depends
on the visit: which loads came in time, only that the signal came, or a sample and whether it came
in time. Since ``derive-v3``, the others that hold a count, a time, a sample or a random value of
the visit (or of the visitor) have normalizers that leave it out (issue #84); what would be left of
``audio.live.fft`` and ``hw.pointer`` is recorded already, in ``audio.live.props`` and
``env.hardware``. They were found by reading every implemented collector, and by experiments
(analysis/docs/worker.md, "Signals that are left out")."""

RECORDED_SIGNALS: Final = tuple(
    sorted(
        signal_id
        for signal_id, meta in SIGNALS.items()
        if meta["stability"] != "V" and meta["category"] != "storage" and signal_id not in PER_VISIT
    )
)
"""The signals a record holds."""

_SIGNAL_OF: Final[Mapping[str, Mapping[str, str]]] = {
    "deviceFP": {
        "cores": "env.hardware",
        "cpuArch": "engine.math",
        "gpuVendor": "render.webgl-params",
        "os": "env.navigator",
        "screen": "env.screen",
        "timeZone": "env.intl",
        "touchPoints": "env.hardware",
    },
    "networkFP": {
        "akamaiH2": "net.http2.frames",
        "ja4": "net.tls.clienthello",
        "p0f": "net.tcp.syn",
    },
}
"""The signal behind each component of a layer; ``browserFP`` names its components after them."""

PARTS_OF: Final[Mapping[str, tuple[str, ...]]] = {
    "browserFP": (
        "audio.offline.compressor",
        "env.hardware",
        "env.intl",
        "env.navigator",
        "env.screen",
        "render.canvas2d",
    ),
    **{name: tuple(sorted(set(signals.values()))) for name, signals in _SIGNAL_OF.items()},
}
"""The signals each identifier layer is made of."""

_BROWSERS: Final[Mapping[str, str]] = {
    "chrome": "Chrome",
    "edge": "Edge",
    "firefox": "Firefox",
    "opera": "Opera",
    "safari": "Safari",
    "samsung": "Samsung Internet",
    "vivaldi": "Vivaldi",
    "whale": "Whale",
    "yandex": "Yandex Browser",
}


@dataclass(frozen=True, slots=True)
class Record:
    """One session, as the dataset and a visitor's uniqueness see it.

    - ``observed_at``: when its last payload arrived, or when it started;
    - ``full``: whether a payload of it covered the whole browser, so that its fingerprints may be
      compared (docs/specs/dedup.md, "Unit of counting");
    - ``automation``: whether its ``bot`` verdict is ``detected``;
    - ``stored_ids``: the first-party ids the browser held, the last one first;
    - ``fingerprints`` and ``algorithms``: each identifier layer's value and algorithm;
    - ``parts``: per layer, a digest of what each of its signals put into it, ``None`` for nothing;
    - ``signals``: the L1 hash of each of ``RECORDED_SIGNALS`` that was collected, ``None`` when
      the collector failed;
    - ``rules``: the status of each rule.
    """

    observed_at: str
    retain_until: str | None
    origin: str | None
    os: str
    full: bool
    automation: bool
    stored_ids: tuple[str, ...] = field(default=(), repr=False)
    fingerprints: Mapping[str, str | None] = field(default_factory=dict, repr=False)
    algorithms: Mapping[str, str] = field(default_factory=dict, repr=False)
    parts: Mapping[str, Mapping[str, str | None]] = field(default_factory=dict, repr=False)
    signals: Mapping[str, str | None] = field(default_factory=dict, repr=False)
    rules: Mapping[str, str] = field(default_factory=dict, repr=False)

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> Record:
        return cls(**{**data, "stored_ids": tuple(data["stored_ids"])})


@dataclass(frozen=True, slots=True)
class Analysis:
    """The analysis of one bundle: the parts of the upload by name, the session's record, and the
    canonical JSON of the value behind each of its signal digests (``_values``)."""

    suite: str
    parts: Mapping[str, bytes]
    record: Record
    values: Mapping[str, str] = field(default_factory=dict)


def parse_time(text: str) -> datetime:
    """An RFC 3339 time, in UTC."""
    at = datetime.fromisoformat(text)
    return at.replace(tzinfo=UTC) if at.tzinfo is None else at.astimezone(UTC)


def analyse(bundle: Path) -> Analysis:
    """Analyses the bundle directory ``bundle`` with the latest suite."""
    loaded = load_bundle(bundle)
    derived = recompute(loaded, blobs=load_blobs(bundle, loaded.manifest))
    evidence = merged(loaded, get_suite(derived.suite).merge)
    manifest = evidence.manifest
    if manifest is None:  # bundletar.unpack has read one
        raise ValueError("a bundle without a manifest")
    claimed = RuleContext(evidence, None).claimed_ua()
    agent = claimed[0] if claimed is not None else parse_user_agent(None, UA_PARSE_V2)
    record = _record(evidence, derived, manifest, agent)
    anomalies = _anomalies(derived, evidence.session_id, record, agent)
    parts = {**derived.files(), ANOMALIES_PART: canonical_bytes(anomalies) + b"\n"}
    values = _values(evidence, derived.suite, record)
    return Analysis(suite=derived.suite, parts=parts, record=record, values=values)


def _observed_at(manifest: BundleManifest) -> str:
    received = [segment.received_at for segment in manifest.segments]
    at = parse_time(received[-1] if received else manifest.created_at)
    return at.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _signals(evidence: Evidence, derived: Derived) -> dict[str, str | None]:
    entries = derived.fingerprints["signals"]
    out: dict[str, str | None] = {}
    for signal_id in RECORDED_SIGNALS:
        contexts = list(evidence.records(signal_id))  # in order of preference
        if contexts:
            by_context = entries.get(signal_id, {})
            hashes = (by_context.get(ctx, {}).get("hash") for ctx in contexts)
            out[signal_id] = next((value for value in hashes if value is not None), None)
    return out


def _values(evidence: Evidence, suite: str, record: Record) -> dict[str, str]:
    """For each signal that the record has a digest of, the normalized fields that the digest
    covers, of the same record (the first context that has one), as canonical JSON."""
    normalized = normalize_evidence(evidence, suite=suite)
    out: dict[str, str] = {}
    for signal_id, hashed in record.signals.items():
        if hashed is None:
            continue
        by_context = normalized.records(signal_id)
        for ctx in evidence.records(signal_id):
            norm = by_context.get(ctx)
            if norm is not None:
                data = canonical_bytes(norm.hashed)
                if len(data) > MAX_VALUE_BYTES:
                    data = canonical_bytes(
                        {"$digest": hashlib.sha256(data).hexdigest(), "bytes": len(data)}
                    )
                out[signal_id] = data.decode("utf-8")
                break
    return out


def _parts(layer: str, components: Mapping[str, Any]) -> dict[str, str | None]:
    """What each signal put into the layer."""
    signal_of = _SIGNAL_OF.get(layer, {})
    values: dict[str, dict[str, Any]] = {signal: {} for signal in PARTS_OF[layer]}
    for name, value in components.items():
        if value is not None:
            values[signal_of.get(name, name)][name] = value
    return {
        signal: digest("worker-layer-part-v1", found) if found else None
        for signal, found in values.items()
    }


def _record(
    evidence: Evidence, derived: Derived, manifest: BundleManifest, agent: UserAgent
) -> Record:
    layers = derived.fingerprints["layers"]
    anomalies = derived.anomalies or {}
    audit = evidence.records("storage.persistence-audit").get("server")
    stored, others = stored_ids_from_audit(audit.raw if audit is not None else None)
    return Record(
        observed_at=_observed_at(manifest),
        retain_until=manifest.retain_until,
        origin=manifest.origin,
        os=os_family(agent.os),
        full=any(segment.mode == "full" for segment in manifest.segments),
        automation=anomalies.get("verdicts", {}).get("bot", {}).get("outcome") == "detected",
        stored_ids=tuple(i for i in (stored, *others) if i),
        fingerprints={name: layers[name]["value"] for name in FINGERPRINTS},
        algorithms={name: layers[name]["algo"] for name in FINGERPRINTS},
        parts={name: _parts(name, layers[name]["components"]) for name in FINGERPRINTS},
        signals=_signals(evidence, derived),
        rules={result["ruleId"]: result["status"] for result in anomalies.get("results", ())},
    )


def _network(text: str) -> str | None:
    """The network of an address in CIDR notation, ``None`` for any other text."""
    try:
        address = ipaddress.ip_address(text.partition("%")[0])
    except ValueError:
        return None
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        address = address.ipv4_mapped
    prefix = 24 if address.version == 4 else 48
    return str(ipaddress.ip_network((address, prefix), strict=False))


def reduced_params(params: Mapping[str, Any]) -> dict[str, Any]:
    """A hit's params with every address reduced to its network; a list that held one is
    deduplicated and sorted."""
    out: dict[str, Any] = {}
    for name, value in params.items():
        if isinstance(value, str):
            out[name] = _network(value) or value
        elif isinstance(value, list) and any(isinstance(v, str) and _network(v) for v in value):
            out[name] = sorted({(_network(v) or v) if isinstance(v, str) else v for v in value})
        else:
            out[name] = value
    return out


def _anomalies(
    derived: Derived, session_id: str, record: Record, agent: UserAgent
) -> list[dict[str, Any]]:
    """The session's anomaly items (report-stats ``$defs/anomaly``): the evidence of its
    verdicts."""
    name = _BROWSERS.get(agent.browser or "", "Unknown browser")
    major = agent.browser_major
    browser = f"{name} {major}"[:100] if major is not None else name
    verdicts = (derived.anomalies or {}).get("verdicts", {})
    return [
        {
            "browser": browser,
            "finding": item["finding"],
            "kind": kind,
            "observedAt": record.observed_at,
            "os": record.os,
            "params": reduced_params(item["params"]),
            "ruleId": item["ruleId"],
            "sessionId": session_id,
            "severity": item["severity"],
            "signals": item["signals"],
            "summary": item["summary"],
        }
        for kind in VERDICT_NAMES
        for item in verdicts.get(kind, {}).get("evidence", ())
    ]
