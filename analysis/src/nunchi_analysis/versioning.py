"""Algorithm ids and derivation suites.

Every derivation in this package is a pure function identified by ``<name>-v<N>``. The output of
an id never changes once it is on ``main``: a behaviour change ships as ``<name>-v<N+1>`` and the
old implementation stays registered, so stored evidence can always be recomputed bit for bit.

A *suite* pins one algorithm id per slot (normalizer per signal, signal hash, identifier layers,
registry-declared derivations, rule set) and the service adapters. ``recompute`` runs a whole
suite; documents record the suite and the ids they used. Suites are frozen the same way as
algorithm ids.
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
    "adapter_slot",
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


def adapter_slot(adapter_id: str) -> str:
    """An adapter's slot in ``algorithms``, the camelCase key style of ``derived/network.json``:
    ``fingerprint-pro-model-v1`` -> ``fingerprintProModel``."""
    first, *rest = adapter_id.rpartition("-v")[0].split("-")
    return first + "".join(part[:1].upper() + part[1:] for part in rest)


@dataclass(frozen=True, slots=True)
class Suite:
    """The algorithm ids one ``recompute`` run uses.

    - ``normalizers``: signal id → normalizer id; signals not listed use ``default_normalizer``.
    - ``derivations``: ``"<signal id>:<derived name>"`` → id, for the ``derived`` values the
      registry declares and this package computes (network adapters are computed by the server).
    - ``layers``: identifier layer (``browserFP``, ``deviceFP``, ``networkFP``) → id.
    - ``rules``: consistency rule-set id, or ``None`` when the suite runs no rules.
    - ``verdicts``: verdict algorithm over the rule results, or ``None``.
    - ``merge``: the rules that merge a session's records (``nunchi_analysis.evidence``).
    - ``adapters``: the service adapters of ``derived/adapters.json``, or none when the suite
      does not write it.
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
    merge: str = "evidence-merge-v1"
    adapters: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        AlgorithmId.parse(self.name)
        singles = (self.signal_hash, self.default_normalizer, self.canonical, self.merge)
        for single in (*singles, *self.adapters):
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

    def merge_slot(self) -> dict[str, str]:
        """The ``evidenceMerge`` slot of a document's ``algorithms``. ``derive-v1`` is frozen
        without it, so ``evidence-merge-v1`` is not recorded."""
        return {} if self.merge == "evidence-merge-v1" else {"evidenceMerge": self.merge}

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
        slots.update(self.merge_slot())
        if self.rules is not None:
            slots["rules"] = self.rules
        if self.verdicts is not None:
            slots["verdicts"] = self.verdicts
        slots.update((adapter_slot(adapter), adapter) for adapter in self.adapters)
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

_DERIVE_V2: Final = replace(
    _DERIVE_V1,
    name="derive-v2",
    merge="evidence-merge-v2",
    normalizers={
        **_DERIVE_V1.normalizers,
        "env.uach": "norm-env.uach-v2",
        "audio.speech-voices": "norm-audio.speech-voices-v2",
    },
    layers={**_DERIVE_V1.layers, "deviceFP": "device-fp-v2"},
    rules="rules-v1",
    verdicts="verdicts-v1",
    adapters=(
        "fingerprintjs-v1",
        "thumbmarkjs-v1",
        "clientjs-v1",
        "fingerprint-pro-model-v1",
        "signifyd-model-v1",
        "akamai-bot-manager-model-v1",
        "human-security-model-v1",
        "sift-science-model-v1",
        "fingerprint-pro-matching-v1",
    ),
)
"""derive-v1 plus the 25 consistency rules, the three indicators and the bot, spoofing and
privacy verdicts (``derived/anomalies.json``), and the service adapters
(``derived/adapters.json``). A server record kept as a digest only is no observation of its
signal (``evidence-merge-v2``). ``deviceFP`` and the hashes of ``env.uach`` and
``audio.speech-voices`` are the same on every Python version."""

_DERIVE_V3: Final = replace(
    _DERIVE_V2,
    name="derive-v3",
    normalizers={
        **_DERIVE_V2.normalizers,
        **{
            signal_id: f"norm-{signal_id}-v1"
            for signal_id in (
                "env.api-surface",
                "render.webgpu",
                "engine.timers",
                "media.sdp",
                "env.storage",
                "hw.device-list",
                "hw.generic-sensors",
                "hw.motion-sensors",
            )
        },
    },
)
"""derive-v2, with the lists of ``env.api-surface`` and ``render.webgpu`` as sets, and normalizers
that hash only what the browser or the device decides of signals that also hold a count, a time, a
sample or a random value of the visit: ``engine.timers``, ``media.sdp``, ``env.storage``,
``hw.device-list``, ``hw.generic-sensors`` and ``hw.motion-sensors`` (issue #84)."""

_DERIVE_V4: Final = replace(
    _DERIVE_V3,
    name="derive-v4",
    normalizers={**_DERIVE_V3.normalizers, "css.nojs-probes": "norm-css.nojs-probes-v2"},
)
"""derive-v3, with a set of ``css.nojs-probes`` that the page cut off hashed alike on every visit
(issue #83)."""

_DERIVE_V5: Final = replace(
    _DERIVE_V4,
    name="derive-v5",
    normalizers={**_DERIVE_V4.normalizers, "css.nojs-probes": "norm-css.nojs-probes-v3"},
)
"""derive-v4, with each unstable CSS measurement of ``css.nojs-probes`` hashed as the interval
that loaded last (issue #50)."""

_DERIVE_V6: Final = replace(
    _DERIVE_V5,
    name="derive-v6",
    derivations={
        **_DERIVE_V5.derivations,
        "render.canvas2d:variantHashes": "sha256-v1",
        "audio.offline.compressor:pcmSha256": "sha256-v1",
    },
    rules="rules-v2",
    verdicts="verdicts-v2",
)
"""derive-v5, with the SHA-256 of the canvas and audio blobs the bundle holds (``sha256-v1``),
the consistency rules of ``rules-v2`` (rules-v1 and 29 more, ``standardized-values`` among them)
and the verdicts of ``verdicts-v2``, which add the ``firefox-rfp`` label."""

_DERIVE_V7: Final = replace(
    _DERIVE_V6,
    name="derive-v7",
    normalizers={
        **_DERIVE_V6.normalizers,
        "render.canvas2d": "norm-render.canvas2d-v2",
        "render.webgl-image": "norm-render.webgl-image-v1",
    },
)
"""derive-v6, with the canvas and WebGL images of R1 3 and R7 2 hashed by the core of each PNG
(its critical chunks and the names of the ancillary ones), so that Firefox's per-session ``deBG``
chunk no longer changes their hashes."""

SUITES: Final[Mapping[str, Suite]] = MappingProxyType(
    {
        suite.name: suite
        for suite in (
            _DERIVE_V1,
            _DERIVE_V2,
            _DERIVE_V3,
            _DERIVE_V4,
            _DERIVE_V5,
            _DERIVE_V6,
            _DERIVE_V7,
        )
    }
)
LATEST_SUITE: Final = "derive-v7"


def get_suite(name: str | None = None) -> Suite:
    """Return the named suite, or the latest one when ``name`` is ``None``."""
    key = LATEST_SUITE if name is None else name
    try:
        return SUITES[key]
    except KeyError:
        raise UnknownAlgorithmError(
            f"unknown suite {key!r}; this package knows {sorted(SUITES)}"
        ) from None
