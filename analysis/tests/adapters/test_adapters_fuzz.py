"""Every ``$js`` tag, in the fields an adapter reads, still gives a sealed report.

Review round 2 (cross-payload-path-4) put ``{"$js": "error", ...}`` where ThumbmarkJS copies a
raw field into its output: the value passed every check, then the hash over the components
raised, and no ``derived/adapters.json`` was written for the session. An earlier fuzz had tried
``null``, numbers, strings, ``[]``, ``{}`` and a broken tag, never a well-formed one.

This one writes each tag of the W9 contract, objects with a ``$js`` member that are no tag,
objects with the reserved ``$digest`` member at the top or nested, an object keyed by a long run
of digits and plain JSON values of other types into the fields the adapters read, one field and
one adapter at a time, since a second bad field would hide the hash step behind its gap. The
fields are found by recording an adapter's reads on the unchanged evidence: each path it asks a
:class:`Reader` for, the containers above it, and the first members below it. No component may
hold an object with a ``$digest`` member but the report's own digest form, and none the text
Python writes for a list or an object (review round 16, analysis-rules-verdicts-r16-1).

Whatever the value, a ``malformed`` gap must name the field that holds it: that field, one above
or below it, the fields one step read together, or the record read whole. A gap on any other
field fails the run (a component that kept a value while reading others used to blame the field
read last, a probe for a bad ``userAgent``). Its text must also fit the report schema: a reason of
at most ``DETAIL_MAX`` characters and no empty field (adapters-w9-6: an empty string where a blob
reference belongs used to name its gap by that empty string). And a list nested ``DEEP_LEVELS``
deep must sit at most 7 levels deeper in the entry than in its payload, the room
evidence-bundle.md leaves a document that copies values (FingerprintJS's ``languages`` adds the
most, 2).

By default each adapter gets ``PER_KIND`` fields per kind on each vector, spread evenly over the
fields it reads there, ThumbmarkJS (where the review found the fault) gets the error tag in every
field, and every field gets every wrong type and extreme number (``WRONG``).
``NUNCHI_ADAPTER_FUZZ=full`` writes every kind into every field of every vector, which takes
several minutes; run it after a change to how an adapter reads or hashes its values.
"""

from __future__ import annotations

import copy
import os
from collections.abc import Iterator
from contextlib import contextmanager
from functools import cache
from typing import Any

import pytest
from adapter_inputs import complete
from conftest import ENGINES, load_golden

from nunchi_analysis.adapters.base import (
    COMBINATION,
    DETAIL_MAX,
    TEXT_MAX,
    Adapter,
    AdapterResult,
)
from nunchi_analysis.adapters.evidence import RawEvidence, Reader
from nunchi_analysis.adapters.normalize import canonical_bytes
from nunchi_analysis.adapters.registry import ADAPTERS
from nunchi_analysis.adapters.report import report_entry

FULL = os.environ.get("NUNCHI_ADAPTER_FUZZ") == "full"
PER_KIND = 4
MEMBERS = 8
"""How many members of one container that an adapter asks for by name are changed: all of them but
in a list of alike ones (fonts, WebGL constants)."""
NEWLINE = chr(10)

# Values a field may hold: the tags of a raw value (docs/proposals/W9-contract.md, section 1.2)
# and a plain object whose key no engine reads as an array index (adapters-w9-4).
ACCEPTED: dict[str, Any] = {
    "undefined": {"$js": "undefined"},
    "nan": {"$js": "number", "v": "NaN"},
    "infinity": {"$js": "number", "v": "Infinity"},
    "negative-infinity": {"$js": "number", "v": "-Infinity"},
    "negative-zero": {"$js": "number", "v": "-0"},
    "typed-array": {"$js": "Float32Array", "v": [1.5, "NaN", "-0"]},
    "object": {"$js": "object", "v": "WebGLBuffer"},
    "string": {"$js": "string", "v": [0x61, 0xD83D]},
    "digit-key": {"9" * 5000: 1},
}
# Objects with a $js member that are no raw value: decode_js refuses them, so the field is
# malformed. The first is how encode_js writes a JsError in a report.
REFUSED: dict[str, Any] = {
    "error": {"$js": "error", "name": "TypeError", "message": "x"},
    "error-in-a-list": [{"$js": "error", "name": "TypeError"}],
    "unknown-tag": {"$js": "bogus", "v": 1},
    "number-not-special": {"$js": "number", "v": 5},
    "typed-array-of-tags": {"$js": "Float32Array", "v": [{"$js": "undefined"}]},
    "array-tag": {"$js": "Array", "v": [1]},
    "bigint-array": {"$js": "BigInt64Array", "v": []},
    "digest": {"$digest": "zz", "bytes": 1},
    "nested-digest": {"a": [{"$digest": "zz", "bytes": 1}]},
}
# Plain JSON values, decoded as they are: what a field holds when a client writes another type.
DEEP_LEVELS = 30
DEEP_LIST: Any = "x"
for _ in range(DEEP_LEVELS):
    DEEP_LIST = [DEEP_LIST]

PLAIN: dict[str, Any] = {
    "null": None,
    "boolean": True,
    "number": 5,
    "text": "x",
    "empty-text": "",
    "deep-list": DEEP_LIST,
    "list": [1, "a"],
    "plain-object": {"a": "b"},
}
# Numbers where a calculation overflows, or means something else than in JavaScript.
EXTREME: dict[str, Any] = {
    "largest-integer": 10**308,
    "largest-double": -1.7976931348623157e308,
}
KINDS = {**ACCEPTED, **PLAIN, **REFUSED, **EXTREME}
WRONG = ("null", "boolean", "text", "list", "plain-object", "typed-array", "nan", *EXTREME)
"""The kinds every field gets in every run: each type a field may wrongly hold, and the numbers
at the end of the range (review round 15, analysis-rules-verdicts-r15-1)."""
REPEATED = ("text", "list")
"""The types a Python ``*`` repeats, as many times as the integer beside it says."""
HUGE = 10**15

Field = tuple[str, tuple[Any, ...], bool]
"""A signal, the keys and indexes of a value in its raw object, and whether a Reader decodes that
value for the adapter. It does not when the value is only a container above the fields read, or
when the adapter lists the records and reads the raw object itself."""


@cache
def _evidence(engine: str) -> RawEvidence:
    """The vector with the synthetic records the B and C models read. Blobs are cut to 16 bytes:
    the adapters only hash them, and the fuzz runs each adapter thousands of times."""
    base = complete(load_golden(engine)[0])
    blobs = {digest: data[:16] for digest, data in base.blobs.items()}
    return RawEvidence(
        signals=base.signals,
        skipped=base.skipped,
        blobs=blobs,
        network=base.network,
        page=base.page,
    )


Read = tuple[str, tuple[str, ...], bool]
Below = dict[tuple[str, tuple[str, ...], int], None]
"""A signal, the path of a member, and how much of the path the Reader was asked for."""


class _Watch:
    """Where a container a Reader gave an adapter stands, to note the members the adapter asks for
    by name or index."""

    def __init__(self, signal: str, path: tuple[str, ...], read: int, below: Below) -> None:
        self.signal, self.path, self.read, self.below = signal, path, read, below

    def note(self, key: Any) -> None:
        self.below[self.signal, (*self.path, str(key)), self.read] = None

    def member(self, key: Any, value: Any) -> Any:
        inner = _Watch(self.signal, (*self.path, str(key)), self.read, self.below)
        return inner.over(value)

    def over(self, value: Any) -> Any:
        if type(value) is dict:
            return _WatchedDict(value, self)
        return _WatchedList(value, self) if type(value) is list else value


class _WatchedDict(dict[str, Any]):
    def __init__(self, value: dict[str, Any], watch: _Watch) -> None:
        super().__init__(value)
        self.watch = watch

    def __getitem__(self, key: str) -> Any:
        value = super().__getitem__(key)
        self.watch.note(key)
        return self.watch.member(key, value)

    def get(self, key: str, default: Any = None) -> Any:
        if key not in self:
            return default
        return self[key]


class _WatchedList(list[Any]):
    def __init__(self, value: list[Any], watch: _Watch) -> None:
        super().__init__(value)
        self.watch = watch

    def __getitem__(self, index: Any) -> Any:
        value = super().__getitem__(index)
        if not isinstance(index, int):
            return value
        self.watch.note(index)
        return self.watch.member(index, value)

    def __iter__(self) -> Iterator[Any]:
        for index, value in enumerate(super().__iter__()):
            yield self.watch.member(index, value)


@contextmanager
def _recorded() -> Iterator[tuple[list[Read], Below]]:
    """Every (signal, path) a Reader is asked for, every signal whose records are listed, and
    every member an adapter asks for by name in what a Reader gave it."""
    reads: list[Read] = []
    below: Below = {}
    get, fields, records = Reader.get, Reader.fields, RawEvidence.records

    def tracked_get(self: Reader, signal: str, *path: str, **options: Any) -> Any:
        reads.append((signal, path, True))
        value = get(self, signal, *path, **options)
        return _Watch(signal, path, len(path), below).over(value)

    def tracked_fields(self: Reader, signal: str, *names: str) -> Any:
        reads.extend((signal, (name,), True) for name in names)
        values = fields(self, signal, *names)
        return tuple(
            _Watch(signal, (name,), 1, below).over(value)
            for name, value in zip(names, values, strict=True)
        )

    def tracked_records(self: RawEvidence, signal_id: str) -> Any:
        reads.append((signal_id, (), False))
        return records(self, signal_id)

    Reader.get, Reader.fields, RawEvidence.records = tracked_get, tracked_fields, tracked_records  # type: ignore[method-assign]
    try:
        yield reads, below
    finally:
        Reader.get, Reader.fields, RawEvidence.records = get, fields, records  # type: ignore[method-assign]


def _resolve(raw: Any, path: tuple[str, ...]) -> list[Any] | None:
    """The keys and indexes a reader path stands for, or ``None`` when the raw has no such value."""
    node, keys = raw, []
    for segment in path:
        if isinstance(node, dict) and segment in node:
            keys.append(segment)
            node = node[segment]
        elif isinstance(node, list) and segment.isdigit() and int(segment) < len(node):
            keys.append(int(segment))
            node = node[int(segment)]
        else:
            return None
    return keys


def _inside(node: Any, depth: int = 3) -> Iterator[tuple[Any, ...]]:
    """Values below a container: its first two members, and theirs, three levels down."""
    if depth == 0:
        return
    if isinstance(node, dict):
        members = list(node.items())[:2]
    elif isinstance(node, list):
        members = list(enumerate(node))[:2]
    else:
        return
    for key, value in members:
        yield (key,)
        for rest in _inside(value, depth - 1):
            yield (key, *rest)


@cache
def _fields(engine: str, adapter_id: str) -> tuple[Field, ...]:
    """The fields to change for one adapter: what it reads on the unchanged vector."""
    adapter = _adapter(adapter_id)
    evidence = _evidence(engine)
    with _recorded() as (reads, below):
        adapter.compute(evidence)
    found: dict[tuple[str, tuple[Any, ...]], bool] = {}

    def add(signal: str, keys: tuple[Any, ...], decoded: bool) -> None:
        found[signal, keys] = found.get((signal, keys), False) or decoded

    for signal, path, decoded in dict.fromkeys(reads):
        record = evidence.signals.get(signal)
        keys = None if record is None else _resolve(record.raw, path)
        if keys is None:
            continue
        node = record.raw
        for key in keys:
            node = node[key]
        for length in range(1, len(keys)):
            add(signal, tuple(keys[:length]), False)  # a container above
        if keys:
            add(signal, tuple(keys), decoded)
        for rest in _inside(node):
            add(signal, (*keys, *rest), decoded)
    members: dict[tuple[str, tuple[str, ...]], set[str]] = {}
    for signal, path, read in below:
        for end in range(read, len(path)):
            known = members.setdefault((signal, path[:end]), set())
            if path[end] not in known and len(known) == MEMBERS:
                break
            known.add(path[end])
        else:
            keys = _resolve(evidence.signals[signal].raw, path)
            assert keys is not None, (signal, path)
            add(signal, tuple(keys), True)
    return tuple((signal, keys, decoded) for (signal, keys), decoded in found.items())


def _adapter(adapter_id: str) -> Adapter:
    return next(adapter for adapter in ADAPTERS if adapter.id == adapter_id)


def _with(node: Any, keys: tuple[Any, ...], value: Any) -> Any:
    """``node`` with ``value`` at ``keys``; what is not on that path is shared."""
    if not keys:
        return copy.deepcopy(value)
    changed = dict(node) if isinstance(node, dict) else list(node)
    changed[keys[0]] = _with(node[keys[0]], keys[1:], value)
    return changed


def _changed(evidence: RawEvidence, signal: str, keys: tuple[Any, ...], value: Any) -> RawEvidence:
    raw = _with(evidence.signals[signal].raw, keys, value)
    changed = evidence.replace(raw={signal: raw})
    changed.fits.update(evidence.fits)  # the other records are the same: measured once
    return changed


def _sample(engine: str, adapter_id: str) -> list[tuple[Field, str]]:
    """The (field, kind) pairs of one adapter on one vector: all of them in a full run;
    otherwise ``PER_KIND`` fields per kind, evenly spaced, starting at a different field and
    kind on each vector."""
    fields = _fields(engine, adapter_id)
    kinds = list(KINDS)
    if FULL:
        return [(field, kind) for field in fields for kind in kinds]
    count = min(len(fields), PER_KIND * len(kinds))
    shift = ENGINES.index(engine)
    return [
        (
            fields[(position * len(fields) // count + shift) % len(fields)],
            kinds[(position + shift) % len(kinds)],
        )
        for position in range(count)
    ]


def _labels(raw: Any, keys: tuple[Any, ...]) -> set[str]:
    """How a Reader names the changed value: its path, or for a value in a variant entry the
    variant's label (``variants[name]``, ``variants[name#run]``) and the path below it."""
    labels = {".".join(map(str, keys))}
    if len(keys) >= 2 and isinstance(keys[1], int) and isinstance(raw, dict):
        entries = raw.get(keys[0])
        entry = entries[keys[1]] if isinstance(entries, list) and keys[1] < len(entries) else None
        below = "".join(f".{key}" for key in keys[2:])
        if isinstance(entry, dict) and isinstance(entry.get("name"), str):
            for label in (entry["name"], f"{entry['name']}#{entry.get('run', 0)}"):
                labels.add(f"{keys[0]}[{label}]{below}")
        if isinstance(entry, dict) and isinstance(entry.get("request"), str):  # render.webgpu
            labels.add(f"{keys[0]}[{entry['request']}]{below}")
    return labels


def _holds(field: str | None, labels: set[str]) -> bool:
    """Whether a gap's field holds the changed value: the record read whole (no field), the
    value's own field or one above or below it, or fields read together, one of which does."""
    if field is None:
        return True
    for part in {field, *field.split(",")}:
        for label in labels:
            if part == label or label.startswith((f"{part}.", f"{part}[")):
                return True
            if part.startswith((f"{label}.", f"{label}[")):
                return True
    return False


def _depth(node: Any) -> int:
    """Levels of arrays and objects, ``[]`` being one."""
    deepest, pending = 0, [(node, 1)]
    while pending:
        item, level = pending.pop()
        if isinstance(item, dict | list):
            deepest = max(deepest, level)
            children = item.values() if isinstance(item, dict) else item
            pending.extend((child, level + 1) for child in children)
    return deepest


def _digest_objects(value: Any) -> list[dict[str, Any]]:
    if isinstance(value, dict):
        own = [value] if "$digest" in value else []
        return own + [found for item in value.values() for found in _digest_objects(item)]
    if isinstance(value, list):
        return [found for item in value for found in _digest_objects(item)]
    return []


def _texts(value: Any) -> Iterator[str]:
    """Every string in a component, member names included."""
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for key, item in value.items():
            yield key
            yield from _texts(item)
    elif isinstance(value, list | tuple):
        for item in value:
            yield from _texts(item)


def _problem(
    result: AdapterResult, entry: dict[str, Any], field: Field, kind: str, raw: Any
) -> str | None:
    """What is wrong with a result and its report entry, if anything. ``raw`` is the unchanged raw
    object."""
    signal, keys, decoded = field
    if (result.value is None) != bool(result.missing):
        return f"value {result.value!r} with {len(result.missing)} gaps"
    for gap in result.missing:
        texts = (gap.field or "-", gap.component or "-")
        if not 1 <= len(gap.reason) <= DETAIL_MAX or not all(
            1 <= len(t) <= TEXT_MAX for t in texts
        ):
            return f"gap text the report schema refuses: {gap}"
    if kind == "deep-list":
        # The payload holds the list at level 4 + len(keys) (payload, signals, record, raw) and
        # derived/adapters.json an entry at level 3 (document, adapters).
        extra = 2 + _depth(entry) - (3 + len(keys) + DEEP_LEVELS)
        if extra > 7:
            return f"the entry holds the value {extra} levels deeper than its payload"
    for name, component in entry["components"].items():
        found = _digest_objects(component)
        own = found == [component] and len(component["$digest"]) == 32 and component["bytes"] > 256
        if found and not own:
            return f"component {name} holds a $digest object that is no digest of the report"
    # The kinds "list" and "plain-object" hold "a", which only Python writes in single quotes.
    texts = [*_texts(result.components), *(gap.field or "" for gap in result.missing)]
    python = [text for text in texts if "'a'" in text]
    if python:
        return f"Python's own text of a value: {python}"
    malformed = [gap for gap in result.missing if gap.reason == "malformed"]
    if kind in REFUSED:
        # The adapter has no value, and says which signal is at fault: by "malformed" where a
        # Reader decodes the changed value, by any gap where the adapter never sees it decoded.
        named = malformed if decoded else result.missing
        if not any(gap.signal == signal for gap in named):
            return f"no gap for {signal}: {[(g.signal, g.reason, g.field) for g in result.missing]}"
    labels = _labels(raw, keys)
    wrong = [
        (gap.signal, gap.field, gap.component)
        for gap in malformed
        if gap.component == COMBINATION or gap.signal != signal or not _holds(gap.field, labels)
    ]
    if wrong:
        return f"malformed blamed on {wrong}"
    return None


def _failures(engine: str, adapter_id: str, runs: list[tuple[Field, str]]) -> list[str]:
    adapter, evidence = _adapter(adapter_id), _evidence(engine)
    failures = []
    for (signal, keys, decoded), kind in runs:
        where = f"{signal} {'.'.join(map(str, keys))} <- {kind}"
        try:
            result = adapter.compute(_changed(evidence, signal, keys, KINDS[kind]))
            entry = report_entry(result)
            canonical_bytes(entry)  # what adapters_file seals
        except Exception as error:  # any escape would fail the whole report
            failures.append(f"{where}: raised {type(error).__name__}: {error}")
            continue
        field, raw = (signal, keys, decoded), evidence.signals[signal].raw
        problem = _problem(result, entry, field, kind, raw)
        if problem:
            failures.append(f"{where}: {problem}")
    return failures


def _report(failures: list[str], runs: int) -> str:
    return f"{len(failures)} of {runs} runs:{NEWLINE}  " + (NEWLINE + "  ").join(failures[:20])


@pytest.mark.parametrize("adapter_id", [adapter.id for adapter in ADAPTERS])
@pytest.mark.parametrize("engine", ENGINES)
def test_a_tag_in_a_field_an_adapter_reads_leaves_a_sealed_entry(
    engine: str, adapter_id: str
) -> None:
    runs = _sample(engine, adapter_id)
    assert runs, "the adapter reads nothing on this vector"
    failures = _failures(engine, adapter_id, runs)
    assert not failures, _report(failures, len(runs))


@pytest.mark.parametrize("adapter_id", [adapter.id for adapter in ADAPTERS])
def test_every_field_takes_every_wrong_type_and_extreme_number(adapter_id: str) -> None:
    done: set[tuple[str, tuple[Any, ...]]] = set()
    for engine in ENGINES:  # a field another vector has too is not changed again
        fields = [field for field in _fields(engine, adapter_id) if field[:2] not in done]
        done.update(field[:2] for field in fields)
        failures = _failures(engine, adapter_id, [(f, kind) for f in fields for kind in WRONG])
        assert not failures, _report(failures, len(fields) * len(WRONG))


@cache
def _huge(engine: str) -> RawEvidence:
    """The vector with a huge integer for every number an adapter reads."""
    evidence = _evidence(engine)
    for adapter in ADAPTERS:
        for signal, keys, _ in _fields(engine, adapter.id):
            node = evidence.signals[signal].raw
            for key in keys:
                node = node[key]
            if isinstance(node, int | float) and not isinstance(node, bool):
                evidence = _changed(evidence, signal, keys, HUGE)
    return evidence


@pytest.mark.parametrize("adapter_id", [adapter.id for adapter in ADAPTERS])
def test_no_number_decides_how_often_a_value_is_repeated(adapter_id: str) -> None:
    # r15-1: a font's width times the pixel ratio. A string times 10**15 is a petabyte, which
    # Python refuses at once; a real client would choose what the worker's memory just holds.
    # Two fields at fault at a time, so any gap will do: compute() must not raise.
    adapter, evidence = _adapter(adapter_id), _huge("chromium")
    for signal, keys, _ in _fields("chromium", adapter_id):
        for kind in REPEATED:
            result = adapter.compute(_changed(evidence, signal, keys, KINDS[kind]))
            assert (result.value is None) == bool(result.missing), (signal, keys, kind)


@pytest.mark.parametrize("kind", ["error", "error-in-a-list"])
def test_thumbmarkjs_takes_the_error_tag_in_every_field(kind: str) -> None:
    # cross-payload-path-4: ThumbmarkJS copies raw fields into its output, the error tag was
    # decoded to a JsError, and its stringify has no case for one, so the tag in any of those
    # fields raised when the components were hashed. Every field, not a sample: this is the
    # reported fault.
    runs = [(field, kind) for field in _fields("chromium", "thumbmarkjs-v1")]
    failures = _failures("chromium", "thumbmarkjs-v1", runs)
    assert not failures, _report(failures, len(runs))


def test_the_fuzz_reaches_the_fields_the_review_named() -> None:
    # The five fields review round 2 used (ThumbmarkJS copies each into its output), so that a
    # change to how fields are found cannot quietly drop them.
    fields = {
        (signal, keys) for signal, keys, decoded in _fields("chromium", "thumbmarkjs-v1") if decoded
    }
    assert {
        ("env.navigator", ("platform",)),
        ("env.screen", ("colorDepth",)),
        ("env.intl", ("timeZone",)),
        ("engine.math", ("nanSignByte",)),
        ("env.hardware", ("maxTouchPoints",)),
    } <= fields


def test_a_field_holds_the_changed_value_only_on_its_path() -> None:
    # The check itself: what counts as naming the changed value, and the misattribution the
    # check was added for (ThumbmarkJS blamed the Brave probe for a bad userAgent).
    agent = _labels({}, ("userAgent",))
    assert _holds("userAgent", agent)
    assert _holds("platform,productSub,product,userAgent", agent)
    assert _holds(None, agent)
    assert not _holds("probes.truthy:navigator.brave", agent)
    assert not _holds("userAgentData", agent)
    width = _labels({}, ("preferences", "fpjs", "widths", "mono"))
    assert _holds("preferences.fpjs", width)
    assert not _holds("preferences.fpjs.devicePixelRatio", width)
    run = _labels({"variants": [{"name": "a"}, {"name": "thumbmark", "run": 1}]}, ("variants", 1))
    assert _holds("variants[thumbmark#1].rgbaSha256", run)
    assert _holds("variants[thumbmark]", run)
    assert not _holds("variants[thumbmark#2].rgbaSha256", run)
    assert not _holds("variants[a]", run)


def test_every_adapter_is_fuzzed_on_the_signals_it_declares() -> None:
    # An adapter reads raw values through a Reader, or lists a signal's records, so recording
    # both finds its fields; a signal it declares and reads some other way would be missing here.
    evidence = _evidence("chromium")
    for adapter in ADAPTERS:
        reached = {signal for signal, _, _ in _fields("chromium", adapter.id)}
        declared = {r.signal for r in adapter.requires if r.when is None}
        present = {signal for signal in declared if signal in evidence.signals}
        assert present <= reached, (adapter.id, sorted(present - reached))


@pytest.mark.parametrize("engine", ["chromium", "webkit"])
def test_every_adapter_has_a_value_before_a_field_is_changed(engine: str) -> None:
    # The hash step runs only when no component has a gap, so the fuzz reaches it only on a
    # vector where the adapter has a value to begin with. Every adapter does on these two; the
    # Firefox vector has no WebGL parameters, which the models that read them report as a gap.
    without = [a.id for a in ADAPTERS if a.compute(_evidence(engine)).value is None]
    assert not without
