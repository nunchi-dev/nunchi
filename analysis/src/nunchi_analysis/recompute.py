"""Recompute every derived value of an evidence bundle (public API, see analysis/docs/api.md).

``recompute`` is a pure function of the raw evidence and a suite name. It returns the documents
that belong under ``derived/`` as canonical JSON, so a stored bundle can be checked bit for bit:

- ``derived/fingerprints.json``: normalizer and L1 signal hash per record, registry-declared
  derivations, and the identifier layers (L2 browserFP, L3 deviceFP, L4 networkFP);
- ``derived/anomalies.json``: consistency-rule results, for suites that include a rule set;
- ``derived/adapters.json``: service fingerprints, for suites that pin adapters.

A value from a record that a document embeds is written in its digest form when its canonical
form is larger than ``MAX_INLINE_BYTES`` (``embedded``).

File bytes are ``canonical_bytes(document) + b"\\n"``. Nothing in a document depends on the
clock, the host or the Python version.
"""

from __future__ import annotations

import hashlib
import os
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from pathlib import Path
from types import MappingProxyType
from typing import Any, Final

from nunchi_analysis.adapters.evidence import RawEvidence, load_blobs
from nunchi_analysis.adapters.registry import get_adapter
from nunchi_analysis.adapters.report import ADAPTERS_FILE, adapters_document
from nunchi_analysis.canonical import canonical_bytes
from nunchi_analysis.derive import Blobs, compute_derivation, reads_blobs
from nunchi_analysis.evidence import (
    MAX_JSON_DEPTH,
    BundleFormatError,
    BundleTooLargeError,
    Evidence,
    MemoryBudget,
    load_bundle,
    merged,
    parse_cost,
    read_json,
)
from nunchi_analysis.layers import compute_layer, signal_hash
from nunchi_analysis.normalize import NormalizedEvidence, normalize_evidence
from nunchi_analysis.rules import SEVERITIES, VERDICT_ALGOS, evaluate, rule_reference, verdicts
from nunchi_analysis.versioning import Suite, UnknownAlgorithmError, get_suite

__all__ = [
    "ADAPTERS_FILE",
    "ANOMALIES_FILE",
    "DERIVED_VERSION",
    "DIGEST_MEMBER",
    "FINGERPRINTS_FILE",
    "MAX_INLINE_BYTES",
    "Derived",
    "Mismatch",
    "diff_documents",
    "embedded",
    "recompute",
    "signal_hash",
    "verify",
]

DERIVED_VERSION: Final = 1
FINGERPRINTS_FILE: Final = "derived/fingerprints.json"
ANOMALIES_FILE: Final = "derived/anomalies.json"


MAX_INLINE_BYTES: Final = 4096
"""Largest value from a record, in bytes of its canonical form, that a derived document embeds in
full (evidence-bundle.md, "Limits on bundle files"). A value from a record is a raw value, a member
of one, or a copy built from one. A larger value is written in the digest form ``{"$digest": …,
"bytes": n}``: ``bytes`` is the size of the canonical form and ``$digest`` the lowercase hex of its
SHA-256. The full value stays in the bundle's records. So is a value that would nest the document
deeper than ``MAX_JSON_DEPTH``, which only a record deeper than the collect limits allow can hold:
the documents place a value at most one level deeper than it sits in its payload. And so is
a value that holds an object with a ``$digest`` member at any depth, whatever its size
(``DIGEST_MEMBER``).
``fingerprints.json`` embeds the error names of its signal entries and the components of its
layers this way, and ``anomalies.json`` the values its rules cite, so both grow with the number
of signals and rules, not with the size of their values; a layer's ``value`` is still the digest
of its full components. Rule params cannot hold the digest form, so the rules shorten them instead
(``rules.engine.PARAM_TEXT_MAX`` and ``PARAM_ITEMS_MAX``)."""

DIGEST_MEMBER: Final = "$digest"
"""The member name of the digest form, which the bundle contract reserves for it: a value from a
record that holds an object with this member, at any depth, is written in digest form whatever
its size, so a small object a client made up cannot pass for a digest, and every object with this
member in a derived document is one."""

_COMPONENT_LEVEL: Final = 4
"""Levels around a layer component in ``fingerprints.json``: the document, ``layers``, the layer
and its ``components``."""

_ENTRY_LEVEL: Final = 4
"""Levels around a member of a signal entry in ``fingerprints.json``: the document, ``signals``,
the signal's map of contexts and the entry."""

_CITATION_LEVEL: Final = 5
"""Levels around a cited value in ``anomalies.json``: the document, ``results``, a result, its
``evidence`` and the citation."""


def _depth(value: Any) -> int:
    """Nesting levels of a JSON value: ``[]`` is one, a scalar none."""
    deepest = 0
    stack: list[tuple[Iterator[Any], int]] = [(iter((value,)), 0)]
    while stack:
        items, level = stack[-1]
        for item in items:
            if isinstance(item, Mapping):
                stack.append((iter(item.values()), level + 1))
            elif isinstance(item, (list, tuple)):
                stack.append((iter(item), level + 1))
            else:
                continue
            deepest = max(deepest, level + 1)
            break
        else:
            stack.pop()
    return deepest


def _holds_digest_member(value: Any, data: bytes) -> bool:
    """Whether an object at any depth of ``value`` has a ``$digest`` member. In ``data``, the
    canonical form of ``value``, such a member always appears as the bytes ``"$digest"``, so the
    walk runs only when they do."""
    if b'"$digest"' not in data:
        return False
    stack: list[Any] = [value]
    while stack:
        item = stack.pop()
        if isinstance(item, Mapping):
            if DIGEST_MEMBER in item:
                return True
            stack.extend(item.values())
        elif isinstance(item, (list, tuple)):
            stack.extend(item)
    return False


def embedded(value: Any, *, level: int = 0) -> Any:
    """A value from a record as a derived document embeds it, inside ``level`` levels of arrays
    and objects: the value itself, or its digest form (``MAX_INLINE_BYTES``,
    ``DIGEST_MEMBER``)."""
    data = canonical_bytes(value)
    if (
        len(data) <= MAX_INLINE_BYTES
        and level + _depth(value) <= MAX_JSON_DEPTH
        and not _holds_digest_member(value, data)
    ):
        return value
    return {DIGEST_MEMBER: hashlib.sha256(data).hexdigest(), "bytes": len(data)}


def _signal_entries(
    evidence: Evidence, normalized: NormalizedEvidence, suite: Suite, used: dict[str, str]
) -> dict[str, Any]:
    entries: dict[str, Any] = {}
    for signal_id in evidence.signal_ids():
        by_ctx: dict[str, Any] = {}
        for ctx, record in evidence.records(signal_id).items():
            entry: dict[str, Any] = {"ok": record.ok, "v": record.v}
            if record.timed_out:
                entry["timedOut"] = True
            if not record.ok:
                name = record.err.name if record.err else None
                entry["err"] = embedded(name, level=_ENTRY_LEVEL)
            norm = normalized.records(signal_id).get(ctx)
            if norm is not None:
                entry["norm"] = norm.algo
                entry["hash"] = signal_hash(
                    suite.signal_hash, signal_id, norm.v, norm.algo, norm.hashed
                )
                slot = "norm:*" if norm.algo == suite.default_normalizer else f"norm:{signal_id}"
                used[slot] = norm.algo
                used["signalHash"] = suite.signal_hash
            by_ctx[ctx] = entry
        entries[signal_id] = by_ctx
    return entries


def _derived_entries(
    evidence: Evidence, suite: Suite, used: dict[str, str], blobs: Blobs
) -> dict[str, Any]:
    """Registry-declared derivations of the primary record of each signal. A value is written in
    digest form like any value built from a record; the values of derive-v1 to derive-v4 never
    are, so their documents do not change."""
    out: dict[str, dict[str, Any]] = {}
    for slot, algo in suite.derivations.items():
        signal_id, _, name = slot.partition(":")
        record = evidence.primary(signal_id)
        if record is None or not record.ok:
            continue
        value = compute_derivation(algo, record, blobs=blobs)
        out.setdefault(signal_id, {})[name] = {
            "algo": algo,
            "value": embedded(value, level=_ENTRY_LEVEL),
        }
        used[slot] = algo
    return out


def _suite_reads_blobs(suite: Suite) -> bool:
    """Whether a derivation of ``suite`` reads blobs (``sha256-v1``)."""
    return any(
        reads_blobs(algo, slot.partition(":")[0]) for slot, algo in suite.derivations.items()
    )


def _fingerprints(evidence: Evidence, suite: Suite, blobs: Blobs) -> dict[str, Any]:
    normalized = normalize_evidence(evidence, suite=suite.name)
    used: dict[str, str] = {"canonical": suite.canonical, **suite.merge_slot()}
    signals = _signal_entries(evidence, normalized, suite, used)
    derived = _derived_entries(evidence, suite, used, blobs)
    layers: dict[str, Any] = {}
    for layer, algo in suite.layers.items():
        value = compute_layer(layer, algo, evidence, normalized, suite.signal_hash)
        layers[layer] = value.as_dict()  # its value is the digest of the full components
        layers[layer]["components"] = {
            name: embedded(component, level=_COMPONENT_LEVEL)
            for name, component in value.components.items()
        }
        used[layer] = algo
    return {
        "algorithms": dict(sorted(used.items())),
        "derived": derived,
        "derivedVersion": DERIVED_VERSION,
        "layers": layers,
        "sessionId": evidence.session_id,
        "signals": signals,
        "suite": suite.name,
    }


_SEVERITY_RANK: Final = {name: rank for rank, name in enumerate(SEVERITIES)}


def _anomalies(evidence: Evidence, suite: Suite) -> dict[str, Any]:
    assert suite.rules is not None
    results = evaluate(evidence, rule_set=suite.rules)
    hits = [result for result in results if result.status == "hit"]
    algorithms = {"canonical": suite.canonical, "rules": suite.rules, **suite.merge_slot()}
    algorithms["rulesReference"] = rule_reference(suite.rules)
    algorithms.update({f"rule:{result.rule.id}": result.rule.algo for result in results})
    rows = [result.as_dict() for result in results]
    for row in rows:
        for citation in row["evidence"]:
            citation["value"] = embedded(citation["value"], level=_CITATION_LEVEL)
    document: dict[str, Any] = {}
    if suite.verdicts is not None:
        if suite.verdicts not in VERDICT_ALGOS:
            raise UnknownAlgorithmError(f"unknown verdict algorithm {suite.verdicts!r}")
        algorithms["verdicts"] = suite.verdicts
        document["verdicts"] = verdicts(results, evidence, suite.verdicts)
    return {
        **document,
        "algorithms": dict(sorted(algorithms.items())),
        "derivedVersion": DERIVED_VERSION,
        "results": rows,
        "sessionId": evidence.session_id,
        "suite": suite.name,
        "summary": {
            "hits": [result.rule.id for result in hits],
            "maxSeverity": max(
                (result.rule.severity for result in hits),
                key=_SEVERITY_RANK.__getitem__,
                default=None,
            ),
            "targets": sorted({target for result in hits for target in result.rule.targets}),
        },
    }


def _adapters(evidence: Evidence, suite: Suite, blobs: Mapping[str, bytes]) -> dict[str, Any]:
    """``derived/adapters.json``. ``evidence`` is the session by ``evidence-merge-v1``, whatever
    the suite's ``merge`` is: the adapter ids are frozen reading it that way."""
    try:
        adapters = [get_adapter(adapter_id) for adapter_id in suite.adapters]
    except KeyError as error:
        raise UnknownAlgorithmError(*error.args) from None
    return adapters_document(
        RawEvidence.from_evidence(evidence, blobs),
        suite=suite.name,
        session_id=evidence.session_id,
        adapters=adapters,
    )


@dataclass(frozen=True, slots=True)
class Derived:
    """Recomputed ``derived/`` documents of one bundle, keyed by bundle-relative path."""

    suite: str
    documents: Mapping[str, Mapping[str, Any]]

    def __post_init__(self) -> None:
        object.__setattr__(self, "documents", MappingProxyType(dict(self.documents)))

    @property
    def fingerprints(self) -> Mapping[str, Any]:
        return self.documents[FINGERPRINTS_FILE]

    @property
    def anomalies(self) -> Mapping[str, Any] | None:
        return self.documents.get(ANOMALIES_FILE)

    @property
    def adapters(self) -> Mapping[str, Any] | None:
        return self.documents.get(ADAPTERS_FILE)

    def files(self) -> dict[str, bytes]:
        """Exact file contents: canonical JSON plus a trailing newline."""
        return {path: canonical_bytes(doc) + b"\n" for path, doc in sorted(self.documents.items())}

    def algorithms(self) -> dict[str, str]:
        """Every algorithm id the documents used, for the manifest's ``algorithms`` map."""
        merged: dict[str, str] = {"suite": self.suite}
        for document in self.documents.values():
            merged.update(document.get("algorithms", {}))
        return dict(sorted(merged.items()))


def recompute(
    source: Evidence | str | os.PathLike[str],
    *,
    suite: str | None = None,
    blobs: Mapping[str, bytes] | None = None,
    memory_budget: int | MemoryBudget | None = None,
) -> Derived:
    """Recompute the derived documents of a bundle directory or an in-memory ``Evidence``.

    ``suite`` defaults to the latest suite. To check a stored bundle, pass the suite recorded in
    its ``derived/fingerprints.json`` (``verify`` does this).

    ``blobs`` gives an ``Evidence`` its blob bytes by SHA-256, which the adapters and the
    derivations that read blobs (``sha256-v1``) read; one that is not given is a gap there
    (``blob-missing``, a ``null`` hash). A bundle directory has its own, read when the suite pins
    adapters or such a derivation.

    ``memory_budget`` bounds the memory that reading a bundle directory takes, as in
    ``load_bundle``, the blobs the adapters and those derivations read included (``load_blobs``).
    An ``Evidence`` has been read already: give the budget to ``load_bundle`` and ``load_blobs``
    instead.
    """
    budget = MemoryBudget.of(memory_budget)
    if isinstance(source, Evidence):
        if budget.active:
            raise ValueError("memory_budget is for a bundle directory; an Evidence is read already")
        loaded = source
    elif blobs is not None:
        raise ValueError("blobs are for an in-memory Evidence; a bundle directory has its own")
    else:
        loaded = load_bundle(source, memory_budget=budget)
    chosen = get_suite(suite)
    if not isinstance(source, Evidence) and (chosen.adapters or _suite_reads_blobs(chosen)):
        blobs = load_blobs(Path(source), loaded.manifest, memory_budget=budget)
    evidence = merged(loaded, chosen.merge)
    documents: dict[str, Mapping[str, Any]] = {
        FINGERPRINTS_FILE: _fingerprints(evidence, chosen, blobs or {})
    }
    if chosen.rules is not None:
        documents[ANOMALIES_FILE] = _anomalies(evidence, chosen)
    if chosen.adapters:
        documents[ADAPTERS_FILE] = _adapters(loaded, chosen, blobs or {})
    return Derived(suite=chosen.name, documents=documents)


@dataclass(frozen=True, slots=True)
class Mismatch:
    """One difference between a stored and a recomputed document (JSON Pointer into ``file``)."""

    file: str
    pointer: str
    stored: Any
    recomputed: Any


_ABSENT: Final = object()


def _pointer_token(token: str | int) -> str:
    return str(token).replace("~", "~0").replace("/", "~1")


def _diff(file: str, pointer: str, stored: Any, recomputed: Any, out: list[Mismatch]) -> None:
    if isinstance(stored, Mapping) and isinstance(recomputed, Mapping):
        for key in sorted(set(stored) | set(recomputed)):
            _diff(
                file,
                f"{pointer}/{_pointer_token(key)}",
                stored.get(key, _ABSENT),
                recomputed.get(key, _ABSENT),
                out,
            )
        return
    if isinstance(stored, list) and isinstance(recomputed, list) and len(stored) == len(recomputed):
        for index, (left, right) in enumerate(zip(stored, recomputed, strict=True)):
            _diff(file, f"{pointer}/{index}", left, right, out)
        return
    if _differ(stored, recomputed):
        out.append(
            Mismatch(
                file=file,
                pointer=pointer,
                stored=None if stored is _ABSENT else stored,
                recomputed=None if recomputed is _ABSENT else recomputed,
            )
        )


def _differ(stored: Any, recomputed: Any) -> bool:
    """Whether two values that ``_diff`` does not descend into have different canonical forms.

    Only two numbers, or two of ``true``, ``false`` and ``null``, are written out to compare
    them, and those are short. Two strings are compared as they are, and values of different
    kinds (or one absent) always differ, so a long string or a whole subtree is never written
    out again: comparing takes no memory beyond the two parsed documents.
    """
    if stored is _ABSENT or recomputed is _ABSENT:
        return stored is not recomputed
    if isinstance(stored, str) or isinstance(recomputed, str):
        return type(stored) is not type(recomputed) or stored != recomputed
    containers = (Mapping, list)
    if isinstance(stored, containers) or isinstance(recomputed, containers):
        return True  # a container and a scalar, two kinds of container, or lists of two lengths
    return canonical_bytes(stored) != canonical_bytes(recomputed)


def diff_documents(
    stored: Mapping[str, Any] | bytes | str,
    recomputed: Mapping[str, Any] | bytes | str,
    *,
    file: str = FINGERPRINTS_FILE,
) -> list[Mismatch]:
    """Every value that differs between two versions of a derived document."""
    left = read_json(stored) if isinstance(stored, (bytes, str)) else stored
    right = read_json(recomputed) if isinstance(recomputed, (bytes, str)) else recomputed
    out: list[Mismatch] = []
    _diff(file, "", left, right, out)
    return out


def _recorded_suite(root: Path, budget: MemoryBudget) -> str | None:
    """The suite the stored files name, or ``None`` when no readable file names one."""
    sources = (
        (root / FINGERPRINTS_FILE, ("suite",)),
        (root / "manifest.json", ("algorithms", "suite")),
    )
    for path, keys in sources:
        raw = None
        try:
            raw = budget.read(root, path)
            if raw is not None:
                budget.parse(path, raw, keeps=False)
            value: Any = read_json(raw) if raw is not None else None
        except BundleTooLargeError:
            raise
        except (BundleFormatError, ValueError):
            continue
        finally:
            if raw is not None:
                budget.release(len(raw))
        for key in keys:
            value = value.get(key) if isinstance(value, Mapping) else None
        if isinstance(value, str):
            return value
    return None


def verify(
    path: str | os.PathLike[str],
    *,
    suite: str | None = None,
    memory_budget: int | MemoryBudget | None = None,
) -> list[Mismatch]:
    """Recompute a stored bundle and compare it with its ``derived/`` files byte for byte.

    The suite defaults to the one recorded in the stored ``derived/fingerprints.json``, else in
    the manifest's ``algorithms.suite``, else the latest. Returns an empty list when every derived
    file is reproduced exactly; a missing stored file is reported as a mismatch at pointer ``""``,
    and a stored file that is not JSON as one with ``stored`` ``"<not JSON>"``.

    ``memory_budget`` bounds the memory the whole check takes, as in ``load_bundle``: reading the
    bundle, the recomputed documents, and comparing each stored file with its recomputed one
    (parsing both; the stored values the mismatches carry stay held). Past it,
    ``BundleTooLargeError`` is raised.
    """
    root = Path(path)
    budget = MemoryBudget.of(memory_budget)
    if suite is None:
        suite = _recorded_suite(root, budget)
    derived = recompute(root, suite=suite, memory_budget=budget)
    files = derived.files()
    costs = {name: parse_cost(data) for name, data in files.items()} if budget.active else {}
    budget.hold(root, sum(costs.values()))  # the documents, and their bytes
    mismatches: list[Mismatch] = []
    for name, expected in files.items():
        try:
            actual = budget.read(root, root / name)
        except BundleTooLargeError:
            raise
        except BundleFormatError:  # a FIFO, a device, a link out of the bundle, an oversized file
            mismatches.append(
                Mismatch(file=name, pointer="", stored="<unreadable>", recomputed="<file>")
            )
            continue
        if actual is None:
            mismatches.append(Mismatch(file=name, pointer="", stored=None, recomputed="<file>"))
            continue
        try:
            if actual == expected:
                continue
            # Comparing parses the stored file, which is held, and the recomputed one again;
            # it writes out nothing long (``_differ``). The stored values a mismatch carries stay
            # held to the end: at most the parsed stored file.
            kept = parse_cost(actual) - len(actual) if budget.active else 0
            budget.take(root / name, kept + costs.get(name, 0))
            try:
                found = diff_documents(actual, expected, file=name)
            except ValueError:  # the stored file is not (I-)JSON: report it, do not stop the run
                found = [Mismatch(file=name, pointer="", stored="<not JSON>", recomputed="<file>")]
            else:
                if found:
                    budget.hold(root / name, kept)
            mismatches.extend(
                found or [Mismatch(file=name, pointer="", stored="<bytes>", recomputed="<bytes>")]
            )
        finally:
            budget.release(len(actual))
    return mismatches
