"""Algorithm ids and derivation suites.

Every derivation in this package is a pure function identified by ``<name>-v<N>``. The output of
an id never changes once it is on ``main``: a behaviour change ships as ``<name>-v<N+1>`` and the
old implementation stays registered, so stored evidence can always be recomputed bit for bit.

A *suite* pins one algorithm id per slot (normalizer per signal, signal hash, identifier layers,
registry-declared derivations, rule set). ``recompute`` runs a whole suite; documents record the
suite and the ids they used. Suites are frozen the same way as algorithm ids.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from types import MappingProxyType
from typing import Final

from nunchi_analysis.canonical import CANONICAL_JSON

__all__ = [
    "LATEST_SUITE",
    "SUITES",
    "AlgorithmId",
    "Suite",
    "UnknownAlgorithmError",
    "get_suite",
]

_ALGO_ID: Final = re.compile(r"^(?P<name>[a-z0-9]+(?:[.\-][a-z0-9]+)*)-v(?P<version>[1-9][0-9]*)$")


class UnknownAlgorithmError(KeyError):
    """Raised when an algorithm id or suite name is not registered in this package version."""


@dataclass(frozen=True, slots=True, order=True)
class AlgorithmId:
    """A parsed ``<name>-v<N>`` id, such as ``norm-env.screen-v1``."""

    name: str
    version: int

    @classmethod
    def parse(cls, text: str) -> AlgorithmId:
        match = _ALGO_ID.match(text)
        if match is None:
            raise ValueError(f"not an algorithm id: {text!r} (expected '<name>-v<N>')")
        return cls(match.group("name"), int(match.group("version")))

    def __str__(self) -> str:
        return f"{self.name}-v{self.version}"


def _frozen(mapping: Mapping[str, str]) -> Mapping[str, str]:
    for value in mapping.values():
        AlgorithmId.parse(value)
    return MappingProxyType(dict(sorted(mapping.items())))


@dataclass(frozen=True, slots=True)
class Suite:
    """The algorithm ids one ``recompute`` run uses.

    - ``normalizers``: signal id → normalizer id; signals not listed use ``default_normalizer``.
    - ``derivations``: ``"<signal id>:<derived name>"`` → id, for the ``derived`` values the
      registry declares and this package computes (network adapters are computed by the server).
    - ``layers``: identifier layer (``browserFP``, ``deviceFP``, ``networkFP``) → id.
    - ``rules``: consistency rule-set id, or ``None`` when the suite runs no rules.
    - ``verdicts``: verdict algorithm over the rule results, or ``None``.
    """

    name: str
    signal_hash: str
    default_normalizer: str
    normalizers: Mapping[str, str] = field(default_factory=dict)
    derivations: Mapping[str, str] = field(default_factory=dict)
    layers: Mapping[str, str] = field(default_factory=dict)
    rules: str | None = None
    verdicts: str | None = None
    canonical: str = CANONICAL_JSON

    def __post_init__(self) -> None:
        AlgorithmId.parse(self.name)
        for single in (self.signal_hash, self.default_normalizer, self.canonical):
            AlgorithmId.parse(single)
        for optional in (self.rules, self.verdicts):
            if optional is not None:
                AlgorithmId.parse(optional)
        if self.verdicts is not None and self.rules is None:
            raise ValueError("verdicts need a rule set")
        object.__setattr__(self, "normalizers", _frozen(self.normalizers))
        object.__setattr__(self, "derivations", _frozen(self.derivations))
        object.__setattr__(self, "layers", _frozen(self.layers))

    def normalizer_for(self, signal_id: str) -> str:
        return self.normalizers.get(signal_id, self.default_normalizer)

    def algorithms(self) -> dict[str, str]:
        """Every slot of the suite as a flat ``slot → algorithm id`` map."""
        slots = {
            "canonical": self.canonical,
            "signalHash": self.signal_hash,
            "norm:*": self.default_normalizer,
        }
        slots.update({f"norm:{signal_id}": algo for signal_id, algo in self.normalizers.items()})
        slots.update(self.derivations)
        slots.update(self.layers)
        if self.rules is not None:
            slots["rules"] = self.rules
        if self.verdicts is not None:
            slots["verdicts"] = self.verdicts
        return dict(sorted(slots.items()))


_DERIVE_V1: Final = Suite(
    name="derive-v1",
    signal_hash="signal-hash-v1",
    default_normalizer="norm-generic-v1",
    normalizers={
        signal_id: f"norm-{signal_id}-v1"
        for signal_id in (
            "env.navigator",
            "env.uach",
            "env.screen",
            "env.device-apis",
            "render.canvas2d",
            "render.webgl-params",
            "render.fonts",
            "audio.offline.compressor",
            "audio.live.props",
            "audio.speech-voices",
            "net.tls.clienthello",
            "net.tls.resumption",
            "net.tcp.syn",
            "net.http2.frames",
            "net.http.headers",
            "net.rtt",
            "net.ip.intel",
            "net.dns.resolver",
            "net.http3.quic",
            "storage.session-correlation",
            "media.ice",
            "css.nojs-probes",
        )
    },
    derivations={
        "env.screen:taskbarInsets": "screen-insets-v1",
        "env.screen:browserChrome": "window-chrome-v1",
        "render.canvas2d:noiseVerdict": "canvas-noise-v1",
    },
    layers={
        "browserFP": "browser-fp-v1",
        "deviceFP": "device-fp-v1",
        "networkFP": "network-fp-v1",
    },
)

_DERIVE_V2: Final = replace(_DERIVE_V1, name="derive-v2", rules="rules-v1", verdicts="verdicts-v1")
"""derive-v1 plus the 25 consistency rules, the two IP indicators and the bot, spoofing and
privacy verdicts (``derived/anomalies.json``)."""

SUITES: Final[Mapping[str, Suite]] = MappingProxyType(
    {suite.name: suite for suite in (_DERIVE_V1, _DERIVE_V2)}
)
LATEST_SUITE: Final = "derive-v2"


def get_suite(name: str | None = None) -> Suite:
    """Return the named suite, or the latest one when ``name`` is ``None``."""
    key = LATEST_SUITE if name is None else name
    try:
        return SUITES[key]
    except KeyError:
        raise UnknownAlgorithmError(
            f"unknown suite {key!r}; this package knows {sorted(SUITES)}"
        ) from None
