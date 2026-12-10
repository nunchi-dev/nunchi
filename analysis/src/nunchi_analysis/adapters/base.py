"""The adapter interface (plan §5.8).

An adapter turns raw evidence into the value a specific service, library or standard would
compute: ``{id, target, fidelity, requires, compute(raw) -> {value, components, missing}}``.
When a required signal is absent, ``value`` is ``None`` and ``missing`` says which signal (and
field) was absent and why; ``components`` still holds every part that could be computed. A raw
value of an unexpected shape is a gap too (``malformed``, see :meth:`Reader.malformed`): one bad
field never fails the other components, adapters or the report. That holds for every step of a
computation, the last one included: the hash or digest over the parts runs inside the same
handling (:meth:`Adapter.derive`).
"""

from __future__ import annotations

import abc
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any, ClassVar, Final

from nunchi_analysis.adapters.evidence import (
    MALFORMED_ERRORS,
    SAME_IN_EARLIER_VERSIONS,
    MissingInput,
    RawEvidence,
    Reader,
)
from nunchi_analysis.adapters.jsvalue import (
    UNDEFINED,
    JsError,
    TypedArray,
    encode_js,
    escape_lone_surrogates,
)
from nunchi_analysis.adapters.normalize import canonical_bytes

__all__ = [
    "COMBINATION",
    "DETAIL_MAX",
    "TEXT_MAX",
    "Adapter",
    "AdapterResult",
    "Component",
    "ComponentAdapter",
    "Fidelity",
    "Missing",
    "Requirement",
    "Target",
    "checked",
    "cut_text",
    "earlier_versions",
    "merge_requirements",
]


def checked(value: Any) -> Any:
    """``value``, once its canonical JSON exists.

    Called inside a reader's scope, so that a value no digest or report could encode (an integer
    beyond the range of a double, a key with a lone surrogate) becomes a ``malformed`` gap there
    instead of failing later. A library's own serializer can refuse a value canonical JSON
    accepts; :meth:`ComponentAdapter.check` covers that one in the same scope.
    """
    canonical_bytes(encode_js(value))
    return value


COMBINATION: Final = "combination"
"""``component`` of the gaps :meth:`Adapter.derive` reports: the step that hashes the parts."""


class Fidelity(StrEnum):
    """Fidelity grades of plan §5.8."""

    EXACT = "A"
    """Exact reproduction of a published algorithm, verified against golden vectors."""
    MEASUREMENT_SET = "B"
    """Exact hash over a vendor's measurement set as published by research: an upper bound."""
    MATCHING_POLICY = "C"
    """Emulation of an observed visitor-matching policy."""


@dataclass(frozen=True, slots=True)
class Target:
    """What an adapter reproduces, pinned to one version."""

    service: str
    version: str
    license: str | None
    source: str
    homepage: str


@dataclass(frozen=True, slots=True)
class Requirement:
    """A raw signal an adapter reads: registry id plus the raw fields it uses.

    ``fields`` are dotted paths into the signal's ``raw`` object (``variants[fpjs-text]`` selects
    a variant entry by name, ``keywords[].family`` a member of every entry). ``when`` documents
    a condition under which the field is read (for example only on WebKit); conditional
    requirements still count for the reverse index.
    """

    signal: str
    fields: tuple[str, ...] = ()
    when: str | None = None


def merge_requirements(requirements: Iterable[Requirement]) -> tuple[Requirement, ...]:
    """Merge requirements per signal, keeping field order of first appearance."""
    fields: dict[str, list[str]] = {}
    conditions: dict[str, set[str | None]] = {}
    for requirement in requirements:
        known = fields.setdefault(requirement.signal, [])
        known.extend(f for f in requirement.fields if f not in known)
        conditions.setdefault(requirement.signal, set()).add(requirement.when)
    merged = []
    for signal, signal_fields in fields.items():
        whens = conditions[signal]
        when = None if None in whens else "; ".join(sorted(w for w in whens if w))
        merged.append(Requirement(signal, tuple(signal_fields), when))
    return tuple(sorted(merged, key=lambda r: r.signal))


def earlier_versions(requirements: Iterable[Requirement]) -> dict[str, frozenset[int]]:
    """The earlier raw versions a reader declaring ``requirements`` reads as well, per signal: those
    in which every field it declares for the signal is the same
    (:data:`~nunchi_analysis.adapters.evidence.SAME_IN_EARLIER_VERSIONS`). A signal declared whole
    or with any other field gets none."""
    earlier: dict[str, frozenset[int]] = {}
    for requirement in merge_requirements(requirements):
        versions = [
            SAME_IN_EARLIER_VERSIONS.get((requirement.signal, name), frozenset())
            for name in requirement.fields
        ]
        common = frozenset.intersection(*versions) if versions else frozenset()
        if common:
            earlier[requirement.signal] = common
    return earlier


TEXT_MAX: Final = 256
"""The most characters of a string-only member of a gap (``field``, ``component``): the cut of
evidence-bundle.md for strings embedded from records, which W5's rule ``params`` share."""

DETAIL_MAX: Final = 200
"""The most characters of a gap's ``reason``, which the report writes as ``detail``: the
``maxLength`` of ``adapterGap.detail`` in schemas/visitor-report.schema.json, below
:data:`TEXT_MAX` (adapters-w9-6)."""

_ELLIPSIS: Final = chr(0x2026)


def cut_text(text: str, limit: int = TEXT_MAX) -> str:
    """``text`` within ``limit`` characters, counted as code points as JSON Schema's
    ``maxLength`` counts them: a longer one keeps ``limit - 1`` of them and ends in U+2026
    (evidence-bundle.md, documents that embed values from records)."""
    return text if len(text) <= limit else text[: limit - 1] + _ELLIPSIS


@dataclass(frozen=True, slots=True)
class Missing:
    """Why an input was unavailable.

    ``reason`` is one of ``not-collected`` (no record and no skip entry), ``skipped:<reason>``
    (the collector reported a skip reason, e.g. ``skipped:consent``), ``failed:<ErrorName>``
    (the collector ran and failed, or the variant read threw: the SDK records its error and no
    hash), ``raw-version:<v>`` (a raw version no adapter reads), ``field-missing``,
    ``variant-missing``, ``blob-missing`` (named by the hash), ``malformed`` (a raw value of an
    unexpected shape) or ``not-issued`` (the server issued no first-party ID cookie: only
    visitors who opt into the research contribution get one).

    The text is always well-formed: ``field`` can name a value the client sent (a blob reference,
    a WebGL extension name), so a lone surrogate in any member is escaped
    (:func:`~nunchi_analysis.adapters.jsvalue.escape_lone_surrogates`) and every document that
    lists the gap stays I-JSON. It also fits the report: ``reason`` can name client text (the
    error name of ``failed:<ErrorName>``, the version of ``raw-version:<v>``), so a reason longer
    than :data:`DETAIL_MAX` is cut to it, and a ``field`` or ``component`` longer than
    :data:`TEXT_MAX` (a WebGL extension name the client sent) to that, by :func:`cut_text`.
    """

    signal: str
    reason: str
    field: str | None = None
    component: str | None = None

    def __post_init__(self) -> None:
        for name in ("signal", "reason", "field", "component"):
            text = getattr(self, name)
            if isinstance(text, str):
                object.__setattr__(self, name, escape_lone_surrogates(text))
        for name, limit in (("reason", DETAIL_MAX), ("field", TEXT_MAX), ("component", TEXT_MAX)):
            text = getattr(self, name)
            if isinstance(text, str):
                object.__setattr__(self, name, cut_text(text, limit))

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"signal": self.signal, "reason": self.reason}
        if self.field is not None:
            out["field"] = self.field
        if self.component is not None:
            out["component"] = self.component
        return out


@dataclass(frozen=True, slots=True)
class AdapterResult:
    """An adapter's output. ``value`` is ``None`` whenever ``missing`` is not empty."""

    adapter: str
    target: Target
    fidelity: Fidelity
    value: str | None
    components: Mapping[str, Any]
    missing: tuple[Missing, ...] = ()
    notes: tuple[str, ...] = ()

    @property
    def complete(self) -> bool:
        return not self.missing

    def to_dict(self) -> dict[str, Any]:
        """A JSON-ready view. ``undefined`` becomes ``null``; errors become ``{"error": name}``."""
        return {
            "adapter": self.adapter,
            "target": {
                "service": self.target.service,
                "version": self.target.version,
                "license": self.target.license,
                "source": self.target.source,
            },
            "fidelity": self.fidelity.value,
            "value": self.value,
            "components": {k: _jsonable(v) for k, v in self.components.items()},
            "missing": [m.to_dict() for m in self.missing],
            "notes": list(self.notes),
        }


def _jsonable(value: Any) -> Any:
    if value is UNDEFINED:
        return None
    if isinstance(value, JsError):
        return {"error": value.name, "message": value.message}
    if isinstance(value, TypedArray):
        return list(value)
    if isinstance(value, Mapping):
        return {k: _jsonable(v) for k, v in value.items()}
    if isinstance(value, list | tuple):
        return [_jsonable(v) for v in value]
    return value


class Adapter(abc.ABC):
    """Base class. Subclasses set the class attributes and implement :meth:`compute`."""

    id: ClassVar[str]
    target: ClassVar[Target]
    fidelity: ClassVar[Fidelity]
    requires: ClassVar[tuple[Requirement, ...]]
    notes: ClassVar[tuple[str, ...]] = ()

    @abc.abstractmethod
    def compute(self, evidence: RawEvidence) -> AdapterResult:
        """Compute the target value from raw evidence."""

    def derive(
        self, combine: Callable[[], str], missing: Sequence[Missing]
    ) -> tuple[str | None, list[Missing]]:
        """The value ``combine`` returns and no gaps, or no value and the gaps.

        ``combine`` is the last step of a computation, the hash or digest over parts that were
        each read and checked on their own. It is not called when a part is ``missing``. It
        should not fail on parts that passed their checks; when it does all the same, on a value
        its serializer has no form for, the adapter has no value and reports ``malformed`` for
        every signal it declares, since the step cannot tell which one. The other adapters and
        the report are unaffected, as for any other gap. An adapter that declares no signal read
        nothing, so its error cannot come from raw evidence and is raised again.
        """
        if missing:
            return None, list(missing)
        try:
            return combine(), []
        except MALFORMED_ERRORS:
            if not self.requires:
                raise
            return None, self._unreadable(COMBINATION)

    def _unreadable(self, component: str | None = None) -> list[Missing]:
        """``malformed`` for every signal the adapter declares."""
        return _dedupe(Missing(r.signal, "malformed", component=component) for r in self.requires)

    def exhausted(self) -> AdapterResult:
        """The result of a computation that ran out of memory, recursion or a number's range
        where no check stopped it: nothing but gaps."""
        return self._result(None, {}, self._unreadable())

    def _result(
        self,
        value: str | None,
        components: Mapping[str, Any],
        missing: Sequence[Missing],
        notes: Sequence[str] = (),
    ) -> AdapterResult:
        return AdapterResult(
            adapter=self.id,
            target=self.target,
            fidelity=self.fidelity,
            value=None if missing else value,
            components=dict(components),
            missing=tuple(missing),
            notes=tuple(self.notes) + tuple(notes),
        )


@dataclass(frozen=True, slots=True)
class Component:
    """One named part of a target value, computed from raw evidence by ``compute``."""

    name: str
    requires: tuple[Requirement, ...]
    compute: Callable[..., Any] = field(repr=False)


class ComponentAdapter(Adapter):
    """An adapter whose value is a function of independently computed components.

    Each component reads raw evidence through a :class:`Reader`; readers of one computation share
    ``reader.cache`` for state several components need (engine detection, for example). A
    component whose inputs are missing is left out of ``components`` and its gaps go to
    ``missing``; the overall value is produced only when every component is present. A component
    value is accepted in its reader's scope (:func:`checked`, then :meth:`check`), so that
    :meth:`combine` only sees values it can hash.
    """

    components: ClassVar[tuple[Component, ...]]

    def __init_subclass__(cls, **kwargs: Any) -> None:
        super().__init_subclass__(**kwargs)
        if "components" in cls.__dict__ and "requires" not in cls.__dict__:
            cls.requires = merge_requirements(
                r for component in cls.components for r in component.requires
            )

    @abc.abstractmethod
    def combine(self, components: Mapping[str, Any]) -> str:
        """Hash the complete set of component values into the target value."""

    @abc.abstractmethod
    def check(self, value: Any) -> None:
        """Raise one of ``MALFORMED_ERRORS`` for a component value :meth:`combine` cannot hash.

        The reproduced library has its own serializer, which can refuse a value canonical JSON
        accepts (ThumbmarkJS has no form for an error object; ClientJS joins strings only).
        Running it on each component value in the component's reader scope turns such a value
        into a ``malformed`` gap of that component, on the field it read.
        """

    def compute(self, evidence: RawEvidence) -> AdapterResult:
        values: dict[str, Any] = {}
        missing: list[Missing] = []
        cache: dict[str, Any] = {}
        skipped = self._skipped(Reader(evidence, component=None, cache=cache))
        for component in self.components:
            if component.name in skipped:
                continue
            reader = Reader(
                evidence,
                component=component.name,
                cache=cache,
                earlier=earlier_versions(component.requires),
            )
            try:
                value = checked(component.compute(reader))
                self.check(value)
                values[component.name] = value
            except MissingInput as gap:
                missing.extend(gap.missing)
            except MALFORMED_ERRORS as error:
                missing.append(reader.malformed(error))
        reader = Reader(evidence, component=None, cache=cache)
        try:
            values = self.postprocess(values, reader)
        except MissingInput as gap:
            missing.extend(gap.missing)
        except MALFORMED_ERRORS as error:
            missing.append(reader.malformed(error))
        value, missing = self.derive(lambda: self.combine(values), _dedupe(missing))
        return self._result(value, values, missing)

    def _skipped(self, reader: Reader) -> frozenset[str]:
        try:
            return self.skipped_components(reader)
        except (MissingInput, *MALFORMED_ERRORS):
            return frozenset()  # the library's choice is unknown: run all, postprocess reports why

    def skipped_components(self, reader: Reader) -> frozenset[str]:
        """Components the reproduced library leaves out for this evidence (none by default).

        Decided before any component runs, so that a gap in an input the library would not use
        does not hide the value.
        """
        return frozenset()

    def postprocess(self, values: dict[str, Any], reader: Reader) -> dict[str, Any]:
        """Adjust the computed components before hashing (library-level filtering)."""
        return values


def _dedupe(items: Iterable[Missing]) -> list[Missing]:
    seen: set[Missing] = set()
    out = []
    for item in items:
        if item not in seen:
            seen.add(item)
            out.append(item)
    return out
