"""The raw evidence of one session, as the derivations see it.

``Evidence`` is built from an evidence bundle on disk (``load_bundle``) or from collect payloads
in memory (``evidence_from_payloads``). It holds raw records exactly as stored; every derived value
in this package is a pure function of an ``Evidence`` and an algorithm suite.

Bundle files read (docs/specs/evidence-bundle.md):

- ``manifest.json``: parsed with the contract model when present;
- ``client/signals.jsonl``: one ``SignalResult`` per line; absent from a bundle the server sealed
  before the first payload, which then has no client records;
- ``client/payloads/<payloadId>.json``: the envelope of every accepted payload (one per segment),
  when present; only envelope fields are used (``skipped``, ``envDigest``, ``startedAt``…);
- ``network/signals.jsonl``: server-side signal records (``ctx: server``), when present;
- ``derived/network.json``: network adapter outputs computed by the capture server (JA4, Akamai
  HTTP/2, JA4T, JA4H), when present. They are inputs to the network layer (L4).

Merging segments (``evidence-merge-v1``)
-----------------------------------------

A bundle grows one segment per accepted payload (``full``, then ``delta`` and ``heartbeat``), in
the order ingest accepted them (manifest ``segments``; ``client/signals.jsonl`` is appended in the
same order). The rules below give one view of the session; the reproducibility tools and the
adapters use the same rules through this module.

1. **Records**: ``client/signals.jsonl`` is the only source of ``SignalResult`` records (the
   envelopes repeat them; they are not read twice). For each ``(signal id, ctx)`` the last record
   wins, so a later collection supersedes an earlier one. A ``worker`` record whose raw
   ``globalScope`` is a ``SharedWorkerGlobalScope`` counts as context ``sharedworker``: the SDK
   runs the context snapshot in both a dedicated and a shared worker and labels both ``worker``.
2. **Absence reasons**: a signal that has at least one record has no absence reason, whatever a
   segment's ``skipped`` list says (a later collection overrides an earlier skip, and a later skip
   never hides a record). For a signal without records, the reason is that of the latest segment
   that skipped it, where ``plan`` (left out by the collection plan) only counts when no segment
   gave another reason: it says that the signal was not attempted, not why it is missing.
3. **Server captures**: the client cannot stand in for what the server observed. A signal whose
   registry ``contexts`` include ``server`` takes its ``server`` record first; a record of such a
   signal in a context the registry does not list for it is set aside (``Evidence.set_aside``), and
   so is a record from the client files (or a payload) that claims the ``server`` context. Records
   set aside are kept for audit and used by nothing.
4. **Unregistered ids**: ingest accepts any pattern-valid signal id, and an SDK may be newer than
   this package. A record whose id the registry does not know goes to ``Evidence.unknown`` (kept as
   stored, used by nothing); a ``skipped`` entry for such an id stays in ``Evidence.skips`` but
   gives no absence reason. Neither makes the bundle unreadable.
"""

from __future__ import annotations

import itertools
import json
import math
import os
import re
import stat
from collections.abc import Iterable, Iterator, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from types import MappingProxyType
from typing import Any, Final

from nunchi_analysis.contract import (
    SIGNALS,
    BundleManifest,
    CollectPayload,
    ContractError,
    SignalResult,
)

__all__ = [
    "CONTEXT_PREFERENCE",
    "EVIDENCE_MERGE",
    "MAX_BUNDLE_ELEMENTS",
    "MAX_BUNDLE_FILE_BYTES",
    "MAX_JSON_DEPTH",
    "MAX_JSON_ELEMENTS",
    "PLAN_REASON",
    "SERVER",
    "SHARED_WORKER",
    "BundleFormatError",
    "Evidence",
    "Skip",
    "evidence_from_payloads",
    "load_bundle",
    "merge_skip_reasons",
    "read_bundle_file",
    "read_json",
    "record_context",
    "skips_from_envelope",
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
"""Order in which ``Evidence.primary`` picks a context when a signal ran in several, except that a
signal the server captures (registry ``contexts`` include ``server``) takes ``server`` first."""

SERVER: Final = "server"
SHARED_WORKER: Final = "sharedworker"

EVIDENCE_MERGE: Final = "evidence-merge-v1"
"""Id of the segment-merging rules in the module docstring."""

PLAN_REASON: Final = "plan"

CLIENT_RECORDS: Final = "client/signals.jsonl"
SERVER_RECORDS: Final = "network/signals.jsonl"
NETWORK_VALUES_FILE: Final = "derived/network.json"

MAX_BUNDLE_FILE_BYTES: Final = 64 * 1024 * 1024
"""Largest bundle file analysis reads, and the most the payload envelopes of one bundle may hold
together: the limit on every bundle file (evidence-bundle.md, "Limits on bundle files"), so a
larger file is malformed. Ingest counts a payload at the larger of its decompressed and its stored
(canonical) size, and the payloads of a session hold at most 16 MiB at that size
(collect-payload.md, "Limits"), so the client files ingest writes, and the envelopes together,
stay far below it."""

MAX_JSON_ELEMENTS: Final = 16 * 1024 * 1024
"""Most elements one JSON text (a bundle file, or all payload envelopes of a bundle together) may
hold. Elements are counted on the text before it is parsed, as its commas and opening brackets,
so those inside strings count too. Parsed JSON takes far more memory than its text when it is
made of tiny values (about 25 times for ``{},{},…``), so the byte limit alone does not bound
memory. A text holds at most one element per byte, and the client records and the envelopes of
a session each hold at most 16 MiB at their stored size (``MAX_BUNDLE_FILE_BYTES``), so no client
file ingest writes is refused."""

MAX_BUNDLE_ELEMENTS: Final = 2 * MAX_JSON_ELEMENTS
"""Most elements the files of one bundle may hold at once while ``load_bundle`` reads it, counted
as for ``MAX_JSON_ELEMENTS``: the manifest, the client and server records, the network values,
the fields kept from the payload envelopes, and the envelope being read. The envelopes repeat the
client records, so they are read first, one at a time, and only their other fields are kept: the
records count once. The client records of a session hold at most ``MAX_JSON_ELEMENTS`` (see
there), and the budget leaves as much again for the rest. Parsed JSON takes at most about 190
bytes per element (objects that each hold one object), so a bundle, however it is built, cannot
make ``load_bundle`` hold more than about 6 GiB of parsed JSON; one written from SDK payloads
takes a small fraction of that."""

_READ_CHUNK: Final = 1024 * 1024

MAX_JSON_DEPTH: Final = 64
"""Deepest nesting of arrays and objects a bundle file or payload may hold (``[]`` is one level).
Raw values need far less. Without a limit the stacks disagree: Go's decoder accepts 10,000 levels,
Python's parser and the recursive code after it stop near 1,000. The capture server is asked to
reject deeper payloads at ingest with the same limit (W5-contract.md)."""


class BundleFormatError(ContractError):
    """Raised when a bundle file is missing, unreadable or malformed."""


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
    surrogate in a str only when it is unpaired). Walks with one iterator per open container: no
    recursion, and no memory per element."""
    stack: list[Iterator[Any]] = [iter((value,))]
    while stack:
        for item in stack[-1]:
            if isinstance(item, str):
                if _UNPAIRED.search(item):
                    raise ValueError("string holds an unpaired surrogate (not I-JSON)")
            elif isinstance(item, (Mapping, list, tuple)):
                if len(stack) > MAX_JSON_DEPTH:  # the stack holds the root's wrapper too
                    raise ValueError(f"JSON nested deeper than {MAX_JSON_DEPTH} levels")
                if isinstance(item, Mapping):
                    stack.append(itertools.chain(item.keys(), item.values()))
                else:
                    stack.append(iter(item))
                break
        else:
            stack.pop()


def _elements(text: str | bytes | bytearray) -> int:
    """An upper bound on the elements of a JSON text: its commas and opening brackets."""
    if isinstance(text, str):
        return text.count(",") + text.count("[") + text.count("{")
    return text.count(b",") + text.count(b"[") + text.count(b"{")


def _value_elements(value: Any) -> int:
    """The elements of a parsed value, as ``_elements`` counts its text: an opening bracket for
    each array and object, and a comma between its members. Walks like ``_check_value``."""
    count = 0
    stack: list[Iterator[Any]] = [iter((value,))]
    while stack:
        for item in stack[-1]:
            if isinstance(item, Mapping):
                count += max(len(item), 1)
                stack.append(iter(item.values()))
                break
            if isinstance(item, (list, tuple)):
                count += max(len(item), 1)
                stack.append(iter(item))
                break
        else:
            stack.pop()
    return count


def read_json(text: str | bytes) -> Any:
    """Strict I-JSON parsing (RFC 7493), as every bundle file is written.

    ``NaN`` and ``Infinity``, numbers beyond the range of a double, unpaired surrogates, nesting
    deeper than ``MAX_JSON_DEPTH`` and more than ``MAX_JSON_ELEMENTS`` elements raise
    ``ValueError``, like any other invalid input.
    """
    if _elements(text) > MAX_JSON_ELEMENTS:
        raise ValueError(f"JSON holds more than {MAX_JSON_ELEMENTS} elements")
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


def record_context(record: SignalResult) -> str:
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
    return tuple(contexts) if isinstance(contexts, (list, tuple)) else ()


def _context_rank(signal_id: str, ctx: str) -> tuple[int, int]:
    if ctx == SERVER and SERVER in _registry_contexts(signal_id):
        return (0, 0)  # rule 3: the server's own capture outranks anything a client sent
    try:
        return (1, CONTEXT_PREFERENCE.index(ctx))
    except ValueError:
        return (1, len(CONTEXT_PREFERENCE))


def _misplaced(record: SignalResult) -> bool:
    """A record of a server-captured signal in a context the registry does not list for it."""
    contexts = _registry_contexts(record.id)
    return SERVER in contexts and record.ctx not in contexts


@dataclass(frozen=True, slots=True)
class Skip:
    """One ``skipped`` entry of a payload envelope: a collector that did not run, and why."""

    signal_id: str
    reason: str
    payload_id: str | None = None


def skips_from_envelope(envelope: Mapping[str, Any]) -> list[Skip]:
    """The ``skipped`` entries of one payload envelope, in their order. Entries with a string id
    are kept whether or not the registry knows the id, the empty string included (rule 4: they
    give no absence reason). Entries without a string id and a non-empty string reason are
    ignored, as is a ``skipped`` member that is not an array: a skip only explains an absence,
    which no derivation reads, so it never makes a bundle unreadable."""
    entries = envelope.get("skipped", [])
    if not isinstance(entries, list):
        return []
    payload_id = envelope.get("payloadId") if isinstance(envelope.get("payloadId"), str) else None
    out: list[Skip] = []
    for entry in entries:
        if not isinstance(entry, Mapping):
            continue
        signal_id, reason = entry.get("id"), entry.get("reason")
        if isinstance(signal_id, str) and isinstance(reason, str) and reason:
            out.append(Skip(signal_id=signal_id, reason=reason, payload_id=payload_id))
    return out


def merge_skip_reasons(skips: Iterable[Skip], recorded: Iterable[str] = ()) -> dict[str, str]:
    """Absence reason per signal (rule 2 of ``evidence-merge-v1``).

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


@dataclass(frozen=True, slots=True)
class Evidence:
    """Raw records of one session.

    ``signals`` keeps every accepted record in arrival order. ``network`` maps network adapter
    names (``ja4``, ``akamaiH2``, ``p0f``…) to the values the capture server computed.
    ``skips`` lists every ``skipped`` entry of every segment in segment order and ``envelopes``
    the payload envelopes (without their ``signals``), when the source provided them.
    ``set_aside`` holds the records rule 3 refuses: those the source refused (a client record
    claiming the ``server`` context) and, moved out of ``signals``, records of a server-captured
    signal in a context the registry does not list for it. ``unknown`` holds, as stored, the
    records whose signal id the registry does not know (rule 4).
    """

    session_id: str
    signals: tuple[SignalResult, ...] = ()
    network: Mapping[str, Any] = field(default_factory=dict)
    manifest: BundleManifest | None = None
    skips: tuple[Skip, ...] = ()
    envelopes: tuple[Mapping[str, Any], ...] = ()
    set_aside: tuple[SignalResult, ...] = ()
    unknown: tuple[Mapping[str, Any], ...] = ()
    _latest: Mapping[str, Mapping[str, SignalResult]] = field(
        init=False, repr=False, compare=False, hash=False
    )
    _absent: Mapping[str, str] = field(init=False, repr=False, compare=False, hash=False)

    def __post_init__(self) -> None:
        accepted = tuple(record for record in self.signals if not _misplaced(record))
        misplaced = tuple(record for record in self.signals if _misplaced(record))
        object.__setattr__(self, "signals", accepted)
        object.__setattr__(self, "set_aside", (*tuple(self.set_aside), *misplaced))
        object.__setattr__(
            self, "unknown", tuple(MappingProxyType(dict(item)) for item in self.unknown)
        )
        object.__setattr__(self, "network", MappingProxyType(dict(self.network)))
        object.__setattr__(self, "skips", tuple(self.skips))
        object.__setattr__(
            self,
            "envelopes",
            tuple(MappingProxyType(dict(envelope)) for envelope in self.envelopes),
        )
        latest: dict[str, dict[str, SignalResult]] = {}
        for record in self.signals:
            latest.setdefault(record.id, {})[record_context(record)] = record
        object.__setattr__(
            self,
            "_latest",
            MappingProxyType(
                {
                    signal_id: MappingProxyType(
                        dict(
                            sorted(
                                by_ctx.items(),
                                key=lambda item, sid=signal_id: _context_rank(sid, item[0]),
                            )
                        )
                    )
                    for signal_id, by_ctx in sorted(latest.items())
                }
            ),
        )
        registered = (skip for skip in self.skips if skip.signal_id in SIGNALS)  # rule 4
        object.__setattr__(
            self, "_absent", MappingProxyType(merge_skip_reasons(registered, latest))
        )

    def signal_ids(self) -> tuple[str, ...]:
        """Ids with at least one record, sorted."""
        return tuple(self._latest)

    def records(self, signal_id: str) -> Mapping[str, SignalResult]:
        """The latest record per execution context, in ``CONTEXT_PREFERENCE`` order (``server``
        first for a signal the server captures)."""
        return self._latest.get(signal_id, MappingProxyType({}))

    def primary(self, signal_id: str) -> SignalResult | None:
        """The record analysis uses for fingerprints: the first context in preference order."""
        for record in self.records(signal_id).values():
            return record
        return None

    def raw(self, signal_id: str, ctx: str | None = None) -> Any:
        """Raw value of a successful record (``None`` when absent or failed)."""
        record = self.primary(signal_id) if ctx is None else self.records(signal_id).get(ctx)
        if record is None or not record.ok:
            return None
        return record.raw

    def skip_reason(self, signal_id: str) -> str | None:
        """Why a signal without records is absent (rule 2), or ``None`` when it has records or no
        segment explained its absence."""
        return self._absent.get(signal_id)

    def absent(self) -> Mapping[str, str]:
        """Every signal without records that a segment explained: ``{signal id: reason}``."""
        return self._absent


def _envelope(payload: Mapping[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in payload.items() if key != "signals"}


def evidence_from_payloads(
    payloads: Iterable[CollectPayload | Mapping[str, Any]],
    *,
    session_id: str | None = None,
    server_signals: Iterable[SignalResult | Mapping[str, Any]] = (),
    network: Mapping[str, Any] | None = None,
    manifest: BundleManifest | None = None,
) -> Evidence:
    """Build evidence from collect payloads (in ingest order) and server-side records.

    Payloads given as JSON objects also contribute their envelope and ``skipped`` entries;
    ``CollectPayload`` objects only contribute their records. A JSON object nested deeper than
    ``MAX_JSON_DEPTH`` raises ``ContractError``, as ``load_bundle`` refuses such a file.
    """
    items = list(payloads)
    server_signals = list(server_signals)
    for item in (*items, *server_signals):
        if isinstance(item, Mapping):
            try:
                _check_value(item)
            except ValueError as error:
                raise ContractError(str(error)) from error
    unknown: list[Mapping[str, Any]] = []
    parsed = [
        p if isinstance(p, CollectPayload) else CollectPayload.from_dict(_known(p, unknown))
        for p in items
    ]
    sids = {payload.sid for payload in parsed}
    if len(sids) > 1:
        raise ContractError(f"payloads from several sessions: {sorted(sids)}")
    sid = session_id or (manifest.session_id if manifest else None) or next(iter(sids), None)
    if sid is None:
        raise ContractError("session_id is required when no payload is given")
    client = [signal for payload in parsed for signal in payload.signals]
    server: list[SignalResult] = []
    for item in server_signals:
        if isinstance(item, SignalResult):
            server.append(item)
        elif _registered(item):
            server.append(SignalResult.from_dict(item))
        else:
            unknown.append(item)
    raw_payloads = [item for item in items if isinstance(item, Mapping)]
    accepted, refused = _by_source(client, server)
    return Evidence(
        session_id=sid,
        signals=accepted,
        network=dict(network or {}),
        manifest=manifest,
        skips=tuple(skip for payload in raw_payloads for skip in skips_from_envelope(payload)),
        envelopes=tuple(_envelope(payload) for payload in raw_payloads),
        set_aside=refused,
        unknown=tuple(unknown),
    )


def _registered(item: Mapping[str, Any]) -> bool:
    """False for a record whose string id the registry does not know (rule 4)."""
    signal_id = item.get("id")
    return not isinstance(signal_id, str) or signal_id in SIGNALS


def _known(payload: Mapping[str, Any], unknown: list[Mapping[str, Any]]) -> Mapping[str, Any]:
    """The payload without its records of unregistered ids, which go to ``unknown``."""
    signals = payload.get("signals")
    if not isinstance(signals, list):
        return payload
    kept = []
    for item in signals:
        if isinstance(item, Mapping) and not _registered(item):
            unknown.append(item)
        else:
            kept.append(item)
    return {**payload, "signals": kept}


def _by_source(
    client: Iterable[SignalResult], server: Iterable[SignalResult]
) -> tuple[tuple[SignalResult, ...], tuple[SignalResult, ...]]:
    """Rule 3 by source: only the server writes the ``server`` context, and it writes nothing
    else. Returns the accepted records (client first, then server) and the refused ones."""
    client, server = list(client), list(server)
    accepted = [r for r in client if r.ctx != SERVER] + [r for r in server if r.ctx == SERVER]
    refused = [r for r in client if r.ctx == SERVER] + [r for r in server if r.ctx != SERVER]
    return tuple(accepted), tuple(refused)


def read_bundle_file(root: Path, path: Path) -> bytes | None:
    """The bytes of one bundle file, or ``None`` when nothing exists at ``path``.

    Bundles are untrusted, and extracting an archive can recreate FIFOs, devices and links. The
    file must be a regular file inside the bundle directory once symlinks are resolved, of at most
    ``MAX_BUNDLE_FILE_BYTES``; anything else is a ``BundleFormatError``, so a bundle can neither
    block the reader nor make it read without end. The file is read in chunks of 1 MiB, so the
    memory used follows the file's size, not the limit.
    """
    if not path.exists() and not path.is_symlink():
        return None
    try:
        resolved = path.resolve(strict=True)
        base = root.resolve(strict=True)
    except (OSError, RuntimeError) as error:  # a dangling link or a loop
        raise BundleFormatError(f"cannot read {path}: {error}") from error
    if resolved != base and base not in resolved.parents:
        raise BundleFormatError(f"{path} leads outside the bundle directory")
    if not stat.S_ISREG(resolved.stat().st_mode):
        raise BundleFormatError(f"{path} is not a regular file")
    chunks: list[bytes] = []
    size = 0
    try:
        with resolved.open("rb") as handle:
            while chunk := handle.read(_READ_CHUNK):
                size += len(chunk)
                if size > MAX_BUNDLE_FILE_BYTES:  # also a file that grows while it is read
                    raise BundleFormatError(f"{path} is larger than {MAX_BUNDLE_FILE_BYTES} bytes")
                chunks.append(chunk)
    except OSError as error:
        raise BundleFormatError(f"cannot read {path}: {error}") from error
    return b"".join(chunks)


class _Budget:
    """Elements the files of one bundle hold at once (``MAX_BUNDLE_ELEMENTS``)."""

    def __init__(self) -> None:
        self.held = 0

    def take(self, elements: int, path: Path, *, keep: bool = True) -> None:
        """Count a file's elements, or only check that they fit (``keep=False``: an envelope
        while it is parsed). A bundle that does not fit is a ``BundleFormatError``."""
        if self.held + elements > MAX_BUNDLE_ELEMENTS:
            raise BundleFormatError(
                f"{path}: the files of the bundle hold more than {MAX_BUNDLE_ELEMENTS} elements"
            )
        if keep:
            self.held += elements


def _read_jsonl(
    path: Path, data: bytes, budget: _Budget
) -> tuple[list[SignalResult], list[Mapping[str, Any]]]:
    """One record per line, and apart the records of unregistered ids (rule 4). Lines end at
    ``\\n`` only: canonical JSON writes U+2028, U+2029 and U+0085 literally inside strings, where
    ``str.splitlines`` would cut a record apart."""
    records: list[SignalResult] = []
    unknown: list[Mapping[str, Any]] = []
    elements = _elements(data)
    if elements > MAX_JSON_ELEMENTS:  # the records of every line are kept together
        raise BundleFormatError(f"{path} holds more than {MAX_JSON_ELEMENTS} elements")
    budget.take(elements, path)
    for number, line in enumerate(data.split(b"\n"), start=1):
        if not line.strip():
            continue
        try:
            data = read_json(line.decode("utf-8"))
            if not isinstance(data, dict):
                raise ContractError("a line must hold one JSON object")
            if not _registered(data):
                unknown.append(data)
                continue
            records.append(SignalResult.from_dict(data))
        except (ValueError, TypeError, KeyError, ContractError) as error:
            raise BundleFormatError(f"{path}:{number}: {_describe(error)}") from error
    return records, unknown


def _describe(error: Exception) -> str:
    """The message of a parsing error; type errors and missing keys also name their type."""
    return str(error) if isinstance(error, ValueError) else f"{type(error).__name__}: {error}"


def _parse_object(path: Path, raw: bytes) -> dict[str, Any]:
    try:
        data = read_json(raw)
    except ValueError as error:
        raise BundleFormatError(f"cannot read {path}: {error}") from error
    if not isinstance(data, dict):
        raise BundleFormatError(f"{path} must hold a JSON object")
    return data


def _read_envelopes(
    root: Path, manifest: BundleManifest | None, budget: _Budget
) -> list[dict[str, Any]]:
    """Payload envelopes in segment order (manifest order, else by ``startedAt``), without
    their ``signals``: the records are read from ``client/signals.jsonl``. A bundle has one
    envelope per payload, so the limits of one file hold for all of them together. Each envelope
    counts against the bundle's budget while it is parsed, and its other fields after."""
    folder = root / "client" / "payloads"
    if not folder.is_dir():
        return []
    envelopes: dict[str, dict[str, Any]] = {}
    size = elements = 0
    for path in sorted(folder.glob("*.json")):
        raw = read_bundle_file(root, path)
        if raw is None:  # removed while listing
            continue
        count = _elements(raw)
        size += len(raw)
        elements += count
        if size > MAX_BUNDLE_FILE_BYTES or elements > MAX_JSON_ELEMENTS:
            raise BundleFormatError(
                f"{folder} holds more than {MAX_BUNDLE_FILE_BYTES} bytes or "
                f"{MAX_JSON_ELEMENTS} elements"
            )
        budget.take(count, path, keep=False)
        envelope = _parse_object(path, raw)
        if envelope.get("payloadId") != path.stem:
            raise BundleFormatError(f"{path}: payloadId does not match the file name")
        envelopes[path.stem] = _envelope(envelope)
        budget.take(_value_elements(envelopes[path.stem]), path)
    if manifest is not None and manifest.segments:
        order = [segment.payload_id for segment in manifest.segments]
        stray = sorted(set(envelopes) - set(order))
        if stray:
            raise BundleFormatError(f"payload envelopes without a manifest segment: {stray}")
        return [envelopes[payload_id] for payload_id in order if payload_id in envelopes]
    return sorted(
        envelopes.values(), key=lambda e: (str(e.get("startedAt", "")), str(e["payloadId"]))
    )


def load_bundle(path: str | os.PathLike[str]) -> Evidence:
    """Load an evidence bundle stored as a directory.

    Archived bundles (``.tar.zst``) must be extracted first: the Python standard library before
    3.14 cannot read Zstandard.
    """
    root = Path(path)
    if not root.is_dir():
        raise BundleFormatError(f"{root} is not a bundle directory")
    budget = _Budget()  # every file counts against it before it is parsed
    manifest = None
    manifest_file = root / "manifest.json"
    manifest_raw = read_bundle_file(root, manifest_file)
    if manifest_raw is not None:
        budget.take(_elements(manifest_raw), manifest_file)
        manifest_data = _parse_object(manifest_file, manifest_raw)
        try:
            manifest = BundleManifest.from_dict(manifest_data)
        except (ContractError, ValueError, TypeError, KeyError) as error:
            raise BundleFormatError(f"{root / 'manifest.json'}: {_describe(error)}") from error
    listed = {entry.path for entry in manifest.files} if manifest is not None else set()

    def read(relative: str) -> bytes | None:
        """A file analysis reads; one the manifest lists must be there (a bundle whose raw files
        were deleted, or a partial copy, cannot be recomputed)."""
        data = read_bundle_file(root, root / relative)
        if data is None and relative in listed:
            raise BundleFormatError(f"{root / relative} is missing although the manifest lists it")
        return data

    client = root / "client" / "signals.jsonl"
    client_data = read(CLIENT_RECORDS)
    if manifest is None and client_data is None:
        raise BundleFormatError(f"{root} holds no bundle: manifest.json and {client} are missing")
    # A bundle without client records has no client/signals.jsonl and does not list it: the
    # capture server's seal before the first payload, or a replay whose payloads carry no records.
    # The envelopes repeat the client records: read them first, so that only one copy is held.
    envelopes = _read_envelopes(root, manifest, budget)
    server = root / "network" / "signals.jsonl"
    server_data = read(SERVER_RECORDS)
    client_records, client_unknown = (
        _read_jsonl(client, client_data, budget) if client_data else ([], [])
    )
    server_records, server_unknown = (
        _read_jsonl(server, server_data, budget) if server_data else ([], [])
    )
    records, refused = _by_source(client_records, server_records)
    network: dict[str, Any] = {}
    network_file = root / "derived" / "network.json"
    network_data = read(NETWORK_VALUES_FILE)
    if network_data is not None:
        budget.take(_elements(network_data), network_file)
        try:
            document = read_json(network_data)
        except ValueError as error:
            raise BundleFormatError(f"cannot read {network_file}: {error}") from error
        values = document.get("values", {}) if isinstance(document, dict) else None
        if not isinstance(values, dict):
            raise BundleFormatError(f"{network_file}: 'values' must be an object")
        network = values
    skips: list[Skip] = []
    for envelope in envelopes:
        try:
            skips.extend(skips_from_envelope(envelope))
        except (ContractError, TypeError, KeyError) as error:
            raise BundleFormatError(
                f"client/payloads/{envelope.get('payloadId')}.json: {error}"
            ) from error
    session_id = manifest.session_id if manifest is not None else root.name
    return Evidence(
        session_id=session_id,
        signals=records,
        network=network,
        manifest=manifest,
        skips=tuple(skips),
        envelopes=tuple(_envelope(envelope) for envelope in envelopes),
        set_aside=refused,
        unknown=(*client_unknown, *server_unknown),
    )
