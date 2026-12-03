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
hold an object with a ``$digest`` member but the report's own digest form.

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
fields it reads there, and ThumbmarkJS (where the review found the fault) gets the error tag in
every field. ``NUNCHI_ADAPTER_FUZZ=full`` writes every kind into every field of every vector,
which takes several minutes; run it after a change to how an adapter reads or hashes its values.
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
KINDS = {**ACCEPTED, **PLAIN, **REFUSED}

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


@contextmanager
def _recorded() -> Iterator[list[Read]]:
    """Every (signal, path) a Reader is asked for, and every signal whose records are listed."""
    reads: list[Read] = []
    get, fields, records = Reader.get, Reader.fields, RawEvidence.records

    def tracked_get(self: Reader, signal: str, *path: str, **options: Any) -> Any:
        reads.append((signal, path, True))
        return get(self, signal, *path, **options)

    def tracked_fields(self: Reader, signal: str, *names: str) -> Any:
        reads.extend((signal, (name,), True) for name in names)
        return fields(self, signal, *names)

    def tracked_records(self: RawEvidence, signal_id: str) -> Any:
        reads.append((signal_id, (), False))
        return records(self, signal_id)

    Reader.get, Reader.fields, RawEvidence.records = tracked_get, tracked_fields, tracked_records  # type: ignore[method-assign]
    try:
        yield reads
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
    with _recorded() as reads:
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
    return tuple((signal, keys, decoded) for (signal, keys), decoded in found.items())


def _adapter(adapter_id: str) -> Adapter:
    return next(adapter for adapter in ADAPTERS if adapter.id == adapter_id)


def _changed(evidence: RawEvidence, signal: str, keys: tuple[Any, ...], value: Any) -> RawEvidence:
    raw = copy.deepcopy(evidence.signals[signal].raw)
    node = raw
    for key in keys[:-1]:
        node = node[key]
    node[keys[-1]] = copy.deepcopy(value)
    return evidence.replace(raw={signal: raw})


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


def _problem(result: AdapterResult, field: Field, kind: str, raw: Any) -> str | None:
    """What is wrong with a result, if anything. ``raw`` is the unchanged raw object."""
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
        extra = 2 + _depth(report_entry(result)) - (3 + len(keys) + DEEP_LEVELS)
        if extra > 7:
            return f"the entry holds the value {extra} levels deeper than its payload"
    for name, component in report_entry(result)["components"].items():
        found = _digest_objects(component)
        own = found == [component] and len(component["$digest"]) == 32 and component["bytes"] > 256
        if found and not own:
            return f"component {name} holds a $digest object that is no digest of the report"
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
            canonical_bytes(report_entry(result))  # what adapters_file seals
        except Exception as error:  # any escape would fail the whole report
            failures.append(f"{where}: raised {type(error).__name__}: {error}")
            continue
        problem = _problem(result, (signal, keys, decoded), kind, evidence.signals[signal].raw)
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
