"""The raw evidence of one session, as the derivations see it.

``Evidence`` is built from an evidence bundle on disk (``load_bundle``) or from collect payloads
in memory (``evidence_from_payloads``). It holds raw records exactly as stored; every derived value
in this package is a pure function of an ``Evidence`` and an algorithm suite.

Bundle files read (docs/specs/evidence-bundle.md):

- ``manifest.json``: parsed with the contract model when present;
- ``client/signals.jsonl``: one ``SignalResult`` per line; absent from a bundle the server sealed
  before the first payload, which then has no client records;
- ``client/payloads/<payloadId>.json``: the envelope of every accepted payload (one per segment),
  when present; only envelope fields are used (``skipped``, ``envDigest``, ``startedAt``…), and
  ``Evidence.envelopes`` keeps the scalar ones and the string members of ``sdk`` and ``page``.
  An envelope is parsed one member, and one record, at a time (issue #61);
- ``network/signals.jsonl``: server-side signal records (``ctx: server``), when present;
- ``network/dropped.json``: how many probe observations of each kind the session's budgets
  refused (``Evidence.dropped``), when present;
- ``network/css-probes.jsonl``: the requests for CSS probe URLs, of which only each page nonce's
  hits are kept (``Evidence.css_hits``), when present;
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
   gave another reason: it says that the signal was not attempted, not why it is missing. Only a
   skip in the window counts (an entry without ``ctx``, or with ``window``): what a worker lacks
   tells nothing of the page.
3. **Server captures**: the client cannot stand in for what the server observed. A signal whose
   registry ``contexts`` include ``server`` takes its ``server`` record first; a record of such a
   signal in a context the registry does not list for it is set aside (``Evidence.set_aside``), and
   so is a record from the client files (or a payload) that claims the ``server`` context. Records
   set aside are kept for audit and used by nothing.
4. **Unregistered ids**: ingest accepts any pattern-valid signal id, and an SDK may be newer than
   this package. A record whose id the registry does not know goes to ``Evidence.unknown`` (kept as
   stored, used by nothing); a ``skipped`` entry for such an id stays in ``Evidence.skips`` but
   gives no absence reason. Neither makes the bundle unreadable.

``evidence-merge-v2``, which ``merged`` applies, adds one rule:

5. **Fields kept as a digest**: the capture server replaces a connection's fields that are too
   large for a record, which only a crafted capture is, by ``{connId, $digest, bytes}``. A server
   record whose raw value has that form tells nothing about the signal, so it is set aside too.
"""

from __future__ import annotations

import itertools
import json
import math
import os
import re
import stat
from collections.abc import Callable, Iterable, Iterator, Mapping
from dataclasses import dataclass, field, replace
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
from nunchi_analysis.versioning import UnknownAlgorithmError

__all__ = [
    "CONTEXT_PREFERENCE",
    "EVIDENCE_MERGE",
    "EVIDENCE_MERGE_V2",
    "MAX_BUNDLE_FILE_BYTES",
    "MAX_JSON_DEPTH",
    "PLAN_REASON",
    "SERVER",
    "SHARED_WORKER",
    "BundleFormatError",
    "BundleTooLargeError",
    "Evidence",
    "MemoryBudget",
    "Skip",
    "StoredRecord",
    "evidence_from_payloads",
    "load_bundle",
    "merge_skip_reasons",
    "merged",
    "parse_cost",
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
"""Id of the segment-merging rules 1 to 4 in the module docstring, which ``Evidence`` follows."""

EVIDENCE_MERGE_V2: Final = "evidence-merge-v2"
"""Rules 1 to 5, which ``merged`` applies to an ``Evidence``."""

_WINDOW: Final = "window"
PLAN_REASON: Final = "plan"

CLIENT_RECORDS: Final = "client/signals.jsonl"
SERVER_RECORDS: Final = "network/signals.jsonl"
DROPPED_OBSERVATIONS: Final = "network/dropped.json"
CSS_PROBES: Final = "network/css-probes.jsonl"
NETWORK_VALUES_FILE: Final = "derived/network.json"

MAX_BUNDLE_FILE_BYTES: Final = 64 * 1024 * 1024
"""Largest bundle file analysis reads: the limit on every bundle file (evidence-bundle.md, "Limits
on bundle files"), so a larger file is malformed. Analysis sets no tighter limit of its own, on
elements, string length or the files of a bundle together: readers accept every file within 64
levels and 64 MiB. Ingest counts a payload at the larger of its decompressed and its stored
(canonical) size, and the payloads of a session hold at most 16 MiB at that size
(collect-payload.md, "Limits"), so the client files ingest writes stay far below it. Parsed JSON
made of tiny values takes 20 to 40 times the memory of its text: ``load_bundle`` holds only what
analysis uses of the envelopes and of unregistered records, and its ``memory_budget`` bounds the
rest for a hand-crafted bundle (issue #61)."""

_READ_CHUNK: Final = 1024 * 1024

MAX_JSON_DEPTH: Final = 64
"""Deepest nesting of arrays and objects a bundle file may hold (``[]`` is one level;
evidence-bundle.md, "Limits on bundle files"). A payload nests at most 56 levels
(collect-payload.md, "Limits"), which leaves documents that embed raw values 8 levels to spare.
Raw values need far less. Without a limit the stacks disagree: Go's decoder accepts 10,000
levels, Python's parser and the recursive code after it stop near 1,000."""


class BundleFormatError(ContractError):
    """Raised when a bundle file is missing, unreadable or malformed."""


class BundleTooLargeError(BundleFormatError):
    """Raised by ``load_bundle`` when the caller gave a ``memory_budget`` and the bundle would
    need more. The bundle is not malformed: the caller chose not to read it whole."""


def _unique_members(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """A JSON object, whose canonical form repeats no member name. Decoders disagree on one that
    does: ``json.loads`` would keep the last value, and others merge or refuse them."""
    members = dict(pairs)
    if len(members) < len(pairs):
        seen: set[str] = set()
        name = next(name for name, _ in pairs if name in seen or seen.add(name))
        raise ValueError(f"member {name[:40]!r} appears twice in an object")
    return members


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


_SCALARS: Final = frozenset({int, float, bool, type(None)})


def _check_value(value: Any, level: int = 0) -> None:
    """Reject nesting deeper than ``MAX_JSON_DEPTH`` and unpaired surrogates (the decoder leaves a
    surrogate in a str only when it is unpaired). Walks with one iterator per open container: no
    recursion, and no memory per element. Numbers, booleans and null are passed over by their exact
    type, which costs a third of an ``isinstance`` test against ``Mapping``: a 64 MiB file holds up
    to 32 M of them. ``level``: how many containers hold ``value`` in its file."""
    stack: list[Iterator[Any]] = [iter((value,))]
    while stack:
        for item in stack[-1]:
            if type(item) in _SCALARS:
                continue
            if isinstance(item, str):
                if _UNPAIRED.search(item):
                    raise ValueError("string holds an unpaired surrogate (not I-JSON)")
            elif isinstance(item, (Mapping, list, tuple)):
                if len(stack) + level > MAX_JSON_DEPTH:  # the stack holds the root's wrapper too
                    raise ValueError(f"JSON nested deeper than {MAX_JSON_DEPTH} levels")
                if isinstance(item, Mapping):
                    stack.append(itertools.chain(item.keys(), item.values()))
                else:
                    stack.append(iter(item))
                break
        else:
            stack.pop()


def read_json(text: str | bytes) -> Any:
    """Strict I-JSON parsing (RFC 7493), as every bundle file is written.

    ``NaN`` and ``Infinity``, numbers beyond the range of a double, unpaired surrogates, a
    member name an object repeats and nesting deeper than ``MAX_JSON_DEPTH`` raise
    ``ValueError``, like any other invalid input.
    No other limit applies, on elements or string length (``MAX_BUNDLE_FILE_BYTES``).
    """
    try:
        value = json.loads(
            text,
            object_pairs_hook=_unique_members,
            parse_constant=_reject_constant,
            parse_float=_parse_float,
            parse_int=_parse_int,
        )
    except RecursionError as error:
        raise ValueError(f"JSON nested deeper than {MAX_JSON_DEPTH} levels") from error
    _check_value(value)
    return value


# Upper bounds, in bytes, of what CPython holds for one token of parsed JSON, measured with
# ``tracemalloc`` on CPython 3.12 and 3.13 while ``read_json`` runs (its member hook builds a list
# of pairs before the dict); the tests that hold ``parse_cost`` above what parsing takes run on
# every CPython the package supports (3.11 to 3.14 in CI). An object takes up to 192 bytes, a
# member up to 160 more while the pairs and the dict both exist, an array 64, a value's slot and
# its number 56, and a string 49 bytes plus 1, 2 or 4 per character: CPython stores a str at the
# width of its widest character.
_OBJECT_COST: Final = 200
_MEMBER_COST: Final = 160
_ARRAY_COST: Final = 72
_VALUE_COST: Final = 56
_STRING_COST: Final = 64
_STRING_BYTE_COST: Final = 4
"""Bytes per character of a string, at most (a character beyond U+FFFF makes it 4)."""
_PARSE_OVERHEAD: Final = 16 * 1024
"""What one parse takes whatever the text: the str's header, the decoder's frames and lists."""
_COST_SLICE: Final = 1024 * 1024
_WIDE: Final = re.compile(rb"[\xf0-\xff]|\\u[dD][89abAB]")
"""A character beyond U+FFFF: its UTF-8 lead byte, or the escape of a high surrogate."""
_NON_ASCII: Final = re.compile(rb"[\x80-\xff]")
_BLANK: Final = re.compile(rb"[ \t\n\r\x0b\x0c]*")
"""What ``bytes.strip`` takes away: a line of nothing else is blank."""


def _char_width(data: bytes, start: int = 0, end: int | None = None) -> int:
    """Bytes per character of the widest str parsing ``data[start:end]`` can make: 1 for ASCII
    text without ``\\u`` escapes, 4 when a character is beyond U+FFFF, else 2. It copies
    nothing."""
    end = len(data) if end is None else end
    if _WIDE.search(data, start, end):
        return 4
    if not _NON_ASCII.search(data, start, end) and data.find(b"\\u", start, end) < 0:
        return 1
    return 2


def parse_cost(data: bytes) -> int:
    """An upper estimate, in bytes, of the memory ``read_json`` takes to parse ``data`` and hold
    the value, the text included. It parses nothing: it reads the text in slices of 1 MiB, so it
    takes little memory itself, in linear time.

    Parsed JSON takes 1 to 40 times the memory of its text, by its shape. The estimate counts
    the objects, arrays, members and values outside strings and the bytes of the strings, and
    weighs each by the most CPython gives it, so it is above what parsing takes by a factor that
    depends on the shape: about 1.0 for text made of long strings, 2 to 3.5 for the records in
    the golden bundles, and up to about 8 for text made of tiny values such as empty objects or
    one-character strings.
    """
    text, value = _costs(data)
    return text + value + _PARSE_OVERHEAD


def _costs(data: bytes, start: int = 0, end: int | None = None) -> tuple[int, int]:
    """The two parts of ``parse_cost`` of ``data[start:end]`` but its fixed overhead: the text
    (the bytes, and the str ``json.loads`` decodes them to) and the value parsed from it, which
    is what stays held. It copies at most a slice of ``_COST_SLICE`` bytes at a time (review
    #105 N1: the whole text was copied twice before the check)."""
    end = len(data) if end is None else end
    width = _char_width(data, start, end)
    inside = False
    objects = members = arrays = commas = quotes = string_bytes = escapes = 0
    escaped = False
    at = start
    while at < end:
        stop = min(at + _COST_SLICE, end)
        # A slice never ends inside an escape: a backslash it ends on goes with the next byte.
        run = 0
        while stop - run > at and data[stop - run - 1] == 0x5C:
            run += 1
        if run % 2 and stop < end:
            stop += 1
        raw = data[at:stop]
        at = stop
        escaped = escaped or b"\\" in raw
        # Without escaped backslashes and quotes, every quote left opens or closes a string.
        piece = raw.replace(b"\\\\", b"").replace(b'\\"', b"")
        escapes += len(raw) - len(piece)
        del raw
        parts = piece.split(b'"')
        outside = b"".join(parts[1 if inside else 0 :: 2])
        objects += outside.count(b"{")
        members += outside.count(b":")
        arrays += outside.count(b"[")
        commas += outside.count(b",")
        quotes += len(parts) - 1
        string_bytes += len(piece) - len(outside) - (len(parts) - 1)
        if len(parts) % 2 == 0:
            inside = not inside
    strings = width * (string_bytes + escapes)
    # A string with an escape is decoded into a buffer CPython grows by a quarter at a time, so
    # parsing it holds up to a quarter more for a moment (review #105 N1).
    decoding = strings // 4 if escaped else 0
    return (1 + width) * (end - start) + decoding, (
        _OBJECT_COST * objects
        + _MEMBER_COST * members
        + _ARRAY_COST * arrays
        + _VALUE_COST * (commas + objects + arrays + 1)
        + _STRING_COST * ((quotes + 1) // 2)
        + strings
    )


def _str_cost(value: str) -> int:
    """Bytes a str holds, at most: one per character when it is ASCII (CPython knows without
    looking at the characters), else up to four."""
    return _STRING_COST + (1 if value.isascii() else _STRING_BYTE_COST) * len(value)


def _mib(size: int) -> str:
    return f"{size} bytes ({size / (1024 * 1024):.1f} MiB)"


class MemoryBudget:
    """The memory reading a bundle may take, in bytes: what is held to the end, plus what the
    step about to be taken needs, never more than the limit. Each file's size is checked before
    it is read and each parse before it starts, against ``parse_cost``; a file read one line at a
    time is checked line by line. A step that would go past it raises ``BundleTooLargeError``.

    ``load_bundle``, ``recompute``, ``verify`` and ``RawEvidence.from_bundle`` take one as
    ``memory_budget``, or its limit as an int; give one ``MemoryBudget`` to several of them to
    count what they hold together. It never forgets what a call held, even once its result is
    dropped, so give one only to calls whose results are alive at once, and make a new one for
    each bundle. ``None`` as the limit checks nothing (the default: readers accept every file
    within the limits of the contract)."""

    def __init__(self, limit: int | None) -> None:
        if limit is not None and (type(limit) is not int or limit <= 0):
            raise ValueError("memory_budget must be a positive number of bytes")
        self.limit = limit
        self.held = 0

    @classmethod
    def of(cls, budget: int | MemoryBudget | None) -> MemoryBudget:
        """``budget`` itself when it is a ``MemoryBudget``, else a new one with that limit."""
        return budget if isinstance(budget, MemoryBudget) else cls(budget)

    @property
    def active(self) -> bool:
        return self.limit is not None

    def _check(self, path: Path, total: int) -> None:
        if self.limit is not None and total > self.limit:
            raise BundleTooLargeError(
                f"{path}: reading the bundle would take about {_mib(total)} of memory,"
                f" more than the memory budget of {_mib(self.limit)}"
            )

    def take(self, path: Path, cost: int) -> None:
        """Check a step that needs ``cost`` bytes on top of what is held, and holds nothing."""
        self._check(path, self.held + cost)

    def read(self, root: Path, path: Path) -> bytes | None:
        """``read_bundle_file``, refused before the file is read when its bytes would not fit;
        the bytes stay held until ``release``."""
        data = _read_file(root, path, lambda size: self.take(path, size))
        if data is not None:
            self.hold(path, len(data))
        return data

    def parse(self, path: Path, data: bytes, *, keeps: bool) -> None:
        """Check ``data``, which is held, before it is parsed whole; ``keeps``: the value it
        parses to is held to the end."""
        if self.limit is None:
            return
        text, value = _costs(data)
        self.take(path, text - len(data) + value + _PARSE_OVERHEAD)
        if keeps:
            self.held += value

    def hold(self, path: Path, size: int) -> None:
        """Hold ``size`` more bytes to the end, such as the fields kept of an envelope; refused
        when they do not fit."""
        if self.limit is not None:
            self.held += size
            self._check(path, self.held)

    def release(self, size: int) -> None:
        """Stop holding ``size`` bytes, such as a file's once it is parsed."""
        if self.limit is not None:
            self.held -= size


class StoredRecord(Mapping[str, Any]):
    """A record kept as its stored line, parsed again each time it is read.

    ``load_bundle`` keeps the records of unregistered ids (rule 4) this way: they are used by
    nothing, and their text takes up to 40 times less memory than their parsed value. The line
    was read once as strict I-JSON, so it parses the same way every time.
    """

    __slots__ = ("_line",)

    def __init__(self, line: bytes) -> None:
        self._line = bytes(line)

    def _value(self) -> dict[str, Any]:
        value: dict[str, Any] = read_json(self._line)
        return value

    def __getitem__(self, key: str) -> Any:
        return self._value()[key]

    def __iter__(self) -> Iterator[str]:
        return iter(self._value())

    def __len__(self) -> int:
        return len(self._value())

    def keys(self) -> Any:  # one parse instead of one per member
        return self._value().keys()

    def items(self) -> Any:
        return self._value().items()

    def values(self) -> Any:
        return self._value().values()

    def __repr__(self) -> str:
        return f"StoredRecord({self._line[:80]!r}{'...' if len(self._line) > 80 else ''})"


def record_context(record: SignalResult) -> str:
    """Execution context a record is filed under (rule 1): its ``ctx``, except ``sharedworker``
    for a ``worker`` record whose raw ``globalScope`` names a ``SharedWorkerGlobalScope``."""
    return _filed_under(record.ctx, record.raw)


def _filed_under(ctx: str, raw: Any) -> str:
    if ctx == "worker" and isinstance(raw, Mapping):
        scope = raw.get("globalScope")
        if isinstance(scope, str) and "SharedWorkerGlobalScope" in scope:
            return SHARED_WORKER
    return ctx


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


def _digest_only(record: SignalResult) -> bool:
    """A server record whose fields the capture server kept as a digest only (rule 5)."""
    return record.ctx == SERVER and isinstance(record.raw, Mapping) and "$digest" in record.raw


@dataclass(frozen=True, slots=True)
class Skip:
    """One ``skipped`` entry of a payload envelope: a collector that did not run in the execution
    context ``ctx``, and why."""

    signal_id: str
    reason: str
    payload_id: str | None = None
    ctx: str = _WINDOW


def skips_from_envelope(envelope: Mapping[str, Any]) -> list[Skip]:
    """The ``skipped`` entries of one payload envelope, in their order. Entries with a string id
    are kept whether or not the registry knows the id, the empty string included (rule 4: they
    give no absence reason). An entry that names no context skipped the collector in the window.
    Entries without a string id, a non-empty string reason and, if any, a string context are
    ignored, as is a ``skipped`` member that is not an array: a skip only explains an absence,
    so it never makes a bundle unreadable."""
    entries = envelope.get("skipped", [])
    if not isinstance(entries, list):
        return []
    payload_id = envelope.get("payloadId") if isinstance(envelope.get("payloadId"), str) else None
    out: list[Skip] = []
    for entry in entries:
        if not isinstance(entry, Mapping):
            continue
        signal_id, reason = entry.get("id"), entry.get("reason")
        ctx = entry.get("ctx", _WINDOW)
        if (
            isinstance(signal_id, str)
            and isinstance(reason, str)
            and reason
            and isinstance(ctx, str)
        ):
            out.append(Skip(signal_id, reason, payload_id, ctx))
    return out


def merge_skip_reasons(skips: Iterable[Skip], recorded: Iterable[str] = ()) -> dict[str, str]:
    """Absence reason per signal (rule 2 of ``evidence-merge-v1``).

    ``skips`` are the ``skipped`` entries of all segments in segment order; ``recorded`` the ids
    that have at least one record. Returns ``{signal id: reason}`` for absent signals only. Only
    the window's skips explain an absence: a worker without an API tells nothing of the page.
    """
    have_records = set(recorded)
    reasons: dict[str, str] = {}
    for skip in skips:
        if skip.signal_id in have_records or skip.ctx != _WINDOW:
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
    the fields of the payload envelopes analysis reads (their scalar fields and the string
    members of ``sdk`` and ``page``), when the source provided them.
    ``set_aside`` holds the records rule 3 refuses: those the source refused (a client record
    claiming the ``server`` context) and, moved out of ``signals``, records of a server-captured
    signal in a context the registry does not list for it. ``unknown`` holds, as stored, the
    records whose signal id the registry does not know (rule 4); ``load_bundle`` keeps each as
    its line (``StoredRecord``). ``dropped`` counts, by kind,
    the probe observations the session's budgets refused, which no record or file holds
    (``network/dropped.json``). ``record_nonces`` gives the page nonce of the payload that holds
    the latest record of a signal id in a context, and ``css_hits`` the (catalog, version, bit)
    of the CSS probe URLs requested under a page nonce; both are empty when the source does not
    tell.
    """

    session_id: str
    signals: tuple[SignalResult, ...] = ()
    network: Mapping[str, Any] = field(default_factory=dict)
    manifest: BundleManifest | None = None
    skips: tuple[Skip, ...] = ()
    envelopes: tuple[Mapping[str, Any], ...] = ()
    set_aside: tuple[SignalResult, ...] = ()
    unknown: tuple[Mapping[str, Any], ...] = ()
    dropped: Mapping[str, int] = field(default_factory=dict)
    record_nonces: Mapping[tuple[str, str], str] = field(default_factory=dict)
    css_hits: Mapping[str, frozenset[tuple[str, int, int]]] = field(default_factory=dict)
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
            self,
            "unknown",
            tuple(
                item if isinstance(item, StoredRecord) else MappingProxyType(dict(item))
                for item in self.unknown
            ),
        )
        object.__setattr__(self, "network", MappingProxyType(dict(self.network)))
        object.__setattr__(self, "dropped", MappingProxyType(dict(self.dropped)))
        object.__setattr__(self, "record_nonces", MappingProxyType(dict(self.record_nonces)))
        object.__setattr__(self, "css_hits", MappingProxyType(dict(self.css_hits)))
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


def merged(evidence: Evidence, algo: str) -> Evidence:
    """The session by the merge rules ``algo``: ``evidence`` itself for ``evidence-merge-v1``."""
    if algo == EVIDENCE_MERGE:
        return evidence
    if algo != EVIDENCE_MERGE_V2:
        raise UnknownAlgorithmError(f"unknown evidence merge {algo!r}")
    cut = tuple(record for record in evidence.signals if _digest_only(record))
    if not cut:
        return evidence
    kept = tuple(record for record in evidence.signals if not _digest_only(record))
    return replace(evidence, signals=kept, set_aside=(*evidence.set_aside, *cut))


_ENVELOPE_SCALARS: Final = (
    "payloadVersion",
    "sid",
    "nonce",
    "payloadId",
    "attempt",
    "mode",
    "planId",
    "envDigest",
    "registryVersion",
    "consentLevel",
    "startedAt",
    "finishedAt",
)
_ENVELOPE_OBJECTS: Final = {"sdk": ("version", "buildHash"), "page": ("origin", "path")}
_SCALAR_TYPES: Final = (str, int, float, bool, type(None))


def _envelope(payload: Mapping[str, Any]) -> dict[str, Any]:
    """The envelope fields ``Evidence.envelopes`` keeps: the payload's scalar fields, and the
    string members of ``sdk`` and ``page`` (collect-payload schema). ``signals`` are read from
    the records, ``skipped`` entries become ``Evidence.skips``, and the rest (``blobs``,
    ``grantedPermissions``, members the schema does not name) is used by nothing: keeping it
    would let a hand-crafted envelope hold any amount of memory (issue #61)."""
    out: dict[str, Any] = {
        key: payload[key]
        for key in _ENVELOPE_SCALARS
        if key in payload and type(payload[key]) in _SCALAR_TYPES
    }
    for key, members in _ENVELOPE_OBJECTS.items():
        value = payload.get(key)
        if isinstance(value, Mapping):
            out[key] = {name: value[name] for name in members if isinstance(value.get(name), str)}
    return out


def _held(envelope: Mapping[str, Any]) -> int:
    """Bytes an envelope's kept fields hold, at most (``_envelope``)."""
    size = 232  # the dict
    for value in envelope.values():
        if isinstance(value, Mapping):
            size += 232 + sum(map(_str_cost, value.values()))
        elif isinstance(value, str):
            size += _str_cost(value)
        else:
            size += _VALUE_COST
    return size


def _skip_cost(skip: Skip) -> int:
    """Bytes a ``Skip`` holds, at most: the object, a list slot and its strings (the payload id
    is the envelope's, held once, and the default context is one str for all)."""
    ctx = 0 if skip.ctx is _WINDOW else _str_cost(skip.ctx)
    return 80 + _str_cost(skip.signal_id) + _str_cost(skip.reason) + ctx


def _pair_cost(pair: tuple[str, str]) -> int:
    """Bytes a (signal id, context) pair of ``_recorded`` holds, at most: the tuple, a list slot
    and its strings."""
    return 80 + _str_cost(pair[0]) + _str_cost(pair[1])


def _recorded(payload: Mapping[str, Any]) -> list[tuple[str, str]]:
    """The (signal id, context) of every record in a payload as stored."""
    items = payload.get("signals")
    return [
        (item["id"], _filed_under(item["ctx"], item.get("raw")))
        for item in (items if isinstance(items, list) else ())
        if isinstance(item, Mapping)
        and isinstance(item.get("id"), str)
        and isinstance(item.get("ctx"), str)
    ]


def _record_nonces(
    payloads: Iterable[tuple[Any, Iterable[tuple[str, str]]]],
) -> dict[tuple[str, str], str]:
    """The nonce of the payload behind each latest record, from every payload's nonce and
    (signal id, context) pairs in segment order."""
    out: dict[tuple[str, str], str] = {}
    for nonce, recorded in payloads:
        for key in recorded:
            if isinstance(nonce, str):
                out[key] = nonce
            else:
                out.pop(key, None)
    return out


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
        record_nonces=_record_nonces(
            (payload.nonce, [(r.id, record_context(r)) for r in payload.signals])
            for payload in parsed
        ),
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
    block the reader nor make it read without end. The file is read into one buffer of its size,
    so the memory used follows the file's size, not the limit, and is no more than the file.
    """
    return _read_file(root, path)


def _read_file(root: Path, path: Path, before: Callable[[int], None] | None = None) -> bytes | None:
    """``read_bundle_file``; ``before`` is given the file's size before it is read."""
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
    too_large = f"{path} is larger than {MAX_BUNDLE_FILE_BYTES} bytes"
    try:
        with resolved.open("rb", buffering=0) as handle:
            size = os.fstat(handle.fileno()).st_size
            if size > MAX_BUNDLE_FILE_BYTES:
                raise BundleFormatError(too_large)
            if before is not None:
                before(size)
            chunks = [handle.read(size)]  # one buffer of the file's size, filled by one read
            total = len(chunks[0])
            # A short read, or a file that grows while it is read: the rest in chunks. A read
            # of one byte asks first, as a read of a chunk allocates the chunk.
            while (chunk := handle.read(1)) and (chunk := chunk + handle.read(_READ_CHUNK)):
                total += len(chunk)
                if total > MAX_BUNDLE_FILE_BYTES:
                    raise BundleFormatError(too_large)
                chunks.append(chunk)
    except OSError as error:
        raise BundleFormatError(f"cannot read {path}: {error}") from error
    return chunks[0] if len(chunks) == 1 else b"".join(chunks)


_STORED_COST: Final = 120
"""Bytes a ``StoredRecord`` holds besides its line: the object, the bytes' header, a list slot."""


def _lines(data: bytes) -> Iterator[tuple[int, int, int]]:
    """The number, start and end of each line of ``data``, as ``data.split(b"\\n")`` gives them,
    one at a time and without copying: a list of every line would hold a second copy of the
    file, and a reader checks a line's cost before it copies the line (review #105 N1)."""
    start = 0
    for number in itertools.count(1):
        end = data.find(b"\n", start)
        if end < 0:
            yield number, start, len(data)
            return
        yield number, start, end
        start = end + 1


def _read_jsonl(
    path: Path, data: bytes, budget: MemoryBudget | None = None
) -> tuple[list[SignalResult], list[Mapping[str, Any]]]:
    """One record per line, and apart the records of unregistered ids (rule 4), kept as their
    stored line (``StoredRecord``). Lines end at ``\\n`` only: canonical JSON writes U+2028, U+2029
    and U+0085 literally inside strings, where ``str.splitlines`` would cut a record apart.

    With a ``budget``, each line is checked before it is parsed, and what is kept of it is held:
    a registered record's value, an unregistered one's line."""
    records: list[SignalResult] = []
    unknown: list[Mapping[str, Any]] = []
    checks = budget if budget is not None and budget.active else None
    for number, start, end in _lines(data):
        if _BLANK.fullmatch(data, start, end):
            continue
        value_cost = 0
        if checks is not None:  # the line's copy is the bytes part of the text's cost
            text_cost, value_cost = _costs(data, start, end)
            checks.take(path, text_cost + value_cost + _PARSE_OVERHEAD)
        line = data[start:end]
        try:
            value = read_json(line.decode("utf-8"))
            if not isinstance(value, dict):
                raise ContractError("a line must hold one JSON object")
            if not _registered(value):
                unknown.append(StoredRecord(line))
                if checks is not None:
                    checks.hold(path, len(line) + _STORED_COST)
                continue
            records.append(SignalResult.from_dict(value))
        except (ValueError, TypeError, KeyError, ContractError) as error:
            raise BundleFormatError(f"{path}:{number}: {_describe(error)}") from error
        if checks is not None:
            checks.hold(path, value_cost)
    return records, unknown


def _describe(error: Exception) -> str:
    """The message of a parsing error; type errors and missing keys also name their type."""
    return str(error) if isinstance(error, ValueError) else f"{type(error).__name__}: {error}"


def _parse_object(path: Path, raw: str | bytes) -> dict[str, Any]:
    try:
        data = read_json(raw)
    except ValueError as error:
        raise BundleFormatError(f"cannot read {path}: {error}") from error
    if not isinstance(data, dict):
        raise BundleFormatError(f"{path} must hold a JSON object")
    return data


def _started(envelope: Mapping[str, Any]) -> tuple[str, str]:
    """Order of the payloads of a bundle without a manifest."""
    started = envelope.get("startedAt")
    return started if isinstance(started, str) else "", envelope["payloadId"]


_DECODER: Final = json.JSONDecoder(
    object_pairs_hook=_unique_members,
    parse_constant=_reject_constant,
    parse_float=_parse_float,
    parse_int=_parse_int,
)
_SPACE: Final = json.decoder.WHITESPACE
_ENVELOPE_KEPT: Final = frozenset({"payloadId", "skipped", *_ENVELOPE_SCALARS, *_ENVELOPE_OBJECTS})
"""The members of an envelope that analysis reads, besides its records (``signals``)."""


def _envelope_text(raw: bytes) -> str:
    """The text of an envelope file, decoded as ``json.loads`` decodes bytes."""
    return raw.decode(json.detect_encoding(raw), "surrogatepass")


def _piece(text: str, index: int, level: int) -> tuple[Any, int]:
    """The JSON value at ``index`` of ``text``, ``level`` containers deep, checked as ``read_json``
    checks a whole file; and the index after it."""
    try:
        value, end = _DECODER.raw_decode(text, index)
    except RecursionError as error:
        raise ValueError(f"JSON nested deeper than {MAX_JSON_DEPTH} levels") from error
    _check_value(value, level)
    return value, end


def _record_key(item: Any) -> Any:
    """What ``_recorded`` reads of a record of an envelope: its id, its ctx and the
    ``globalScope`` of its raw value."""
    if not isinstance(item, Mapping):
        return None
    out = {name: item[name] for name in ("id", "ctx") if name in item}
    raw = item.get("raw")
    if isinstance(raw, Mapping) and "globalScope" in raw:
        out["raw"] = {"globalScope": raw["globalScope"]}
    return out


def _parse_envelope(text: str) -> dict[str, Any] | None:
    """The members of an envelope that analysis reads (``_ENVELOPE_KEPT``, and of each record
    what ``_record_key`` keeps), parsed one member, and one record, at a time: the file is never
    held parsed whole. Accepts and refuses exactly what ``read_json`` does (``ValueError``).
    ``None`` when the text does not start with an object: ``read_json`` then says what is wrong."""
    index = _SPACE.match(text, 0).end()
    if not text.startswith("{", index):
        return None
    out: dict[str, Any] = {}
    names: set[str] = set()
    index = _SPACE.match(text, index + 1).end()
    if text.startswith("}", index):
        index += 1
    else:
        while True:
            if not text.startswith('"', index):
                raise json.JSONDecodeError(
                    "Expecting property name enclosed in double quotes", text, index
                )
            name, index = json.decoder.scanstring(text, index + 1, True)
            if _UNPAIRED.search(name):
                raise ValueError("string holds an unpaired surrogate (not I-JSON)")
            if name in names:
                raise ValueError(f"member {name[:40]!r} appears twice in an object")
            names.add(name)
            index = _SPACE.match(text, index).end()
            if not text.startswith(":", index):
                raise json.JSONDecodeError("Expecting ':' delimiter", text, index)
            index = _SPACE.match(text, index + 1).end()
            if name == "signals" and text.startswith("[", index):
                out[name], index = _envelope_records(text, index)
            else:
                value, index = _piece(text, index, 1)
                if name in _ENVELOPE_KEPT:
                    out[name] = value
                del value
            index = _SPACE.match(text, index).end()
            if text.startswith(",", index):
                index = _SPACE.match(text, index + 1).end()
            elif text.startswith("}", index):
                index += 1
                break
            else:
                raise json.JSONDecodeError("Expecting ',' delimiter", text, index)
    end = _SPACE.match(text, index).end()
    if end != len(text):
        raise json.JSONDecodeError("Extra data", text, end)
    return out


def _envelope_records(text: str, index: int) -> tuple[list[Any], int]:
    """The records array at ``index`` (``[``), one record at a time, as ``_record_key`` keeps
    them; and the index after it."""
    records: list[Any] = []
    index = _SPACE.match(text, index + 1).end()
    if text.startswith("]", index):
        return records, index + 1
    while True:
        item, index = _piece(text, index, 2)
        records.append(_record_key(item))
        del item
        index = _SPACE.match(text, index).end()
        if text.startswith(",", index):
            index = _SPACE.match(text, index + 1).end()
        elif text.startswith("]", index):
            return records, index + 1
        else:
            raise json.JSONDecodeError("Expecting ',' delimiter", text, index)


def _read_envelope(path: Path, text: str) -> dict[str, Any]:
    """What analysis reads of one envelope file, from its text (``_envelope_text``)."""
    try:
        envelope = _parse_envelope(text)
    except ValueError as error:
        raise BundleFormatError(f"cannot read {path}: {error}") from error
    return _parse_object(path, text) if envelope is None else envelope


def _read_envelopes(
    root: Path, manifest: BundleManifest | None, budget: MemoryBudget | None = None
) -> tuple[list[dict[str, Any]], list[Skip], dict[tuple[str, str], str]]:
    """Payload envelopes in segment order (manifest order, else by ``startedAt``), without
    their ``signals``: the records are read from ``client/signals.jsonl``, and an envelope
    keeps only the fields ``_envelope`` names. Each envelope is a bundle file with the limits of
    one.

    Also their ``skipped`` entries in segment order, and the nonce behind each latest record
    (``Evidence.record_nonces``): none when a segment has no envelope, since that one may hold
    the latest record."""
    folder = root / "client" / "payloads"
    if not folder.is_dir():
        return [], [], {}
    envelopes: dict[str, dict[str, Any]] = {}
    skips: dict[str, list[Skip]] = {}
    recorded: dict[str, list[tuple[str, str]]] = {}
    for path in sorted(folder.glob("*.json")):
        raw = read_bundle_file(root, path) if budget is None else budget.read(root, path)
        if raw is None:  # removed while listing
            continue
        if budget is not None:
            budget.parse(path, raw, keeps=False)
        size = len(raw)
        try:
            text = _envelope_text(raw)
        except ValueError as error:  # not text in the encoding its first bytes name
            raise BundleFormatError(f"cannot read {path}: {error}") from error
        del raw
        if budget is not None:
            budget.release(size)
        envelope = _read_envelope(path, text)
        del text
        if envelope.get("payloadId") != path.stem:
            raise BundleFormatError(f"{path}: payloadId does not match the file name")
        kept = _envelope(envelope)
        try:
            skips[path.stem] = skips_from_envelope(envelope)
        except (ContractError, TypeError, KeyError) as error:
            raise BundleFormatError(f"{path}: {error}") from error
        recorded[path.stem] = list(dict.fromkeys(_recorded(envelope)))  # the first of each stays
        del envelope
        envelopes[path.stem] = kept
        if budget is not None:  # the parse was checked, and these are parts of what it made
            held = _held(kept) + sum(map(_skip_cost, skips[path.stem]))
            budget.hold(path, held + sum(map(_pair_cost, recorded[path.stem])))
    missing = False
    if manifest is not None and manifest.segments:
        order = [segment.payload_id for segment in manifest.segments]
        stray = sorted(set(envelopes) - set(order))
        if stray:
            raise BundleFormatError(f"payload envelopes without a manifest segment: {stray}")
        ordered = [envelopes[payload_id] for payload_id in order if payload_id in envelopes]
        missing = not envelopes.keys() >= set(order)
    else:
        ordered = sorted(envelopes.values(), key=_started)
    in_order = [skip for envelope in ordered for skip in skips[envelope["payloadId"]]]
    if missing:
        return ordered, in_order, {}
    nonces = _record_nonces((e.get("nonce"), recorded[e["payloadId"]]) for e in ordered)
    return ordered, in_order, nonces


def _css_hits(
    path: Path, data: bytes, budget: MemoryBudget | None = None
) -> dict[str, frozenset[tuple[str, int, int]]]:
    """The (catalog, version, bit) of the CSS probe URLs requested under each page nonce
    (``network/css-probes.jsonl``). A line of another shape, such as a stylesheet request, is
    none. With a ``budget``, each line is checked before it is parsed, and the hits are held."""
    hits: dict[str, set[tuple[str, int, int]]] = {}
    checks = budget if budget is not None and budget.active else None
    for number, start, end in _lines(data):
        if _BLANK.fullmatch(data, start, end):
            continue
        if checks is not None:  # the line's copy is the bytes part of the text's cost
            text_cost, value_cost = _costs(data, start, end)
            checks.take(path, text_cost + value_cost + _PARSE_OVERHEAD)
        try:
            item = read_json(data[start:end].decode("utf-8"))
        except ValueError as error:
            raise BundleFormatError(f"{path}:{number}: {_describe(error)}") from error
        load = item.get("data") if isinstance(item, dict) else None
        if not isinstance(load, dict) or load.get("type") != "hit":
            continue
        nonce, catalog = item.get("nonce"), load.get("catalog")
        version, bit = load.get("version"), load.get("bit")
        named = isinstance(nonce, str) and isinstance(catalog, str)
        if named and type(version) is int and type(bit) is int:
            bits = hits.get(nonce)
            if bits is None:
                bits = hits[nonce] = set()
                if checks is not None:  # the nonce, its dict slot, its set, the frozenset after
                    checks.hold(path, _str_cost(nonce) + 2 * 232 + 104)
            size = len(bits)
            bits.add((catalog, version, bit))
            if checks is not None and len(bits) > size:  # the tuple, its ints, two set slots
                checks.hold(path, _str_cost(catalog) + 72 + 2 * _VALUE_COST + 2 * 64)
    return {nonce: frozenset(bits) for nonce, bits in hits.items()}


def _dropped_counts(path: Path, data: bytes) -> dict[str, int]:
    """The ``observations`` counts of ``network/dropped.json``: kind to a count of at least 0."""
    try:
        document = read_json(data)
    except ValueError as error:
        raise BundleFormatError(f"cannot read {path}: {error}") from error
    counts = document.get("observations") if isinstance(document, dict) else None
    if not isinstance(counts, dict) or not all(
        isinstance(count, int) and not isinstance(count, bool) and count >= 0
        for count in counts.values()
    ):
        raise BundleFormatError(f"{path}: 'observations' must map kinds to counts")
    return counts


def load_bundle(
    path: str | os.PathLike[str], *, memory_budget: int | MemoryBudget | None = None
) -> Evidence:
    """Load an evidence bundle stored as a directory.

    Archived bundles (``.tar.zst``) must be extracted first: the Python standard library before
    3.14 cannot read Zstandard.

    ``memory_budget``, in bytes, bounds the memory reading the bundle may take, for a bundle that
    did not come from your own capture server: before each file is read, its size is checked,
    and before it is parsed, ``parse_cost`` estimates what parsing takes and what stays held (a
    file of one record per line, line by line), so a bundle that would need more than the budget
    raises ``BundleTooLargeError`` before the step that would go over. The estimate is an upper
    bound, so a budget can refuse a bundle that would just fit. ``None``, the default, checks
    nothing: readers accept every file within the limits of the contract.
    A ``MemoryBudget`` counts what this call holds with what other calls given it hold.
    """
    budget = MemoryBudget.of(memory_budget)
    root = Path(path)
    if not root.is_dir():
        raise BundleFormatError(f"{root} is not a bundle directory")
    manifest = None
    manifest_file = root / "manifest.json"
    manifest_raw = budget.read(root, manifest_file)
    if manifest_raw is not None:
        budget.parse(manifest_file, manifest_raw, keeps=True)
        manifest_data = _parse_object(manifest_file, manifest_raw)
        budget.release(len(manifest_raw))
        del manifest_raw
        try:
            manifest = BundleManifest.from_dict(manifest_data)
        except (ContractError, ValueError, TypeError, KeyError) as error:
            raise BundleFormatError(f"{root / 'manifest.json'}: {_describe(error)}") from error
        del manifest_data
    listed = {entry.path for entry in manifest.files} if manifest is not None else set()

    def read(relative: str) -> bytes | None:
        """A file analysis reads; one the manifest lists must be there (a bundle whose raw files
        were deleted, or a partial copy, cannot be recomputed). Its bytes stay held until
        released."""
        data = budget.read(root, root / relative)
        if data is None and relative in listed:
            raise BundleFormatError(f"{root / relative} is missing although the manifest lists it")
        return data

    client = root / "client" / "signals.jsonl"
    client_data = read(CLIENT_RECORDS)
    if manifest is None and client_data is None:
        raise BundleFormatError(f"{root} holds no bundle: manifest.json and {client} are missing")
    # A bundle without client records has no client/signals.jsonl and does not list it: the
    # capture server's seal before the first payload, or a replay whose payloads carry no records.
    envelopes, skips, record_nonces = _read_envelopes(root, manifest, budget)
    server = root / "network" / "signals.jsonl"
    server_data = read(SERVER_RECORDS)
    client_records, client_unknown = (
        _read_jsonl(client, client_data, budget) if client_data else ([], [])
    )
    budget.release(len(client_data or b""))
    del client_data
    server_records, server_unknown = (
        _read_jsonl(server, server_data, budget) if server_data else ([], [])
    )
    budget.release(len(server_data or b""))
    del server_data
    records, refused = _by_source(client_records, server_records)
    network: dict[str, Any] = {}
    network_file = root / "derived" / "network.json"
    network_data = read(NETWORK_VALUES_FILE)
    if network_data is not None:
        budget.parse(network_file, network_data, keeps=True)
        try:
            document = read_json(network_data)
        except ValueError as error:
            raise BundleFormatError(f"cannot read {network_file}: {error}") from error
        budget.release(len(network_data))
        del network_data
        values = document.get("values", {}) if isinstance(document, dict) else None
        if not isinstance(values, dict):
            raise BundleFormatError(f"{network_file}: 'values' must be an object")
        network = values
    dropped_data = read(DROPPED_OBSERVATIONS)
    dropped: dict[str, int] = {}
    if dropped_data is not None:
        budget.parse(root / DROPPED_OBSERVATIONS, dropped_data, keeps=True)
        dropped = _dropped_counts(root / DROPPED_OBSERVATIONS, dropped_data)
        budget.release(len(dropped_data))
        del dropped_data
    css_data = read(CSS_PROBES)
    css_hits: dict[str, frozenset[tuple[str, int, int]]] = {}
    if css_data is not None:
        css_hits = _css_hits(root / CSS_PROBES, css_data, budget)
        budget.release(len(css_data))
        del css_data
    session_id = manifest.session_id if manifest is not None else root.name
    return Evidence(
        session_id=session_id,
        signals=records,
        network=network,
        manifest=manifest,
        skips=tuple(skips),
        envelopes=tuple(envelopes),
        set_aside=refused,
        unknown=(*client_unknown, *server_unknown),
        dropped=dropped,
        record_nonces=record_nonces,
        css_hits=css_hits,
    )
