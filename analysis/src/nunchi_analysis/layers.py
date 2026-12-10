"""Identifier layers L1 to L4 (plan §5.4). L5 (visitorId) is assigned by visitor matching.

- **L1 signal hash** (``signal-hash-v1``): one record's normalized, hashed fields.
- **L2 browserFP** (``browser-fp-v1``): exact fingerprint of one browser from the L1 hashes of a
  fixed list of stable client signals. Changes when the browser updates.
- **L3 deviceFP** (``device-fp-v1``, ``device-fp-v2``): hardware- and OS-level values that every
  browser on the device reports alike, for cross-browser linking. Version 2 reads the user agent
  and the GPU's texts by ASCII rules, so that they parse alike on every Python version.
- **L4 networkFP** (``network-fp-v1``): the client network stack as seen by the capture server
  (JA4, Akamai HTTP/2, p0f without the route: ``p0f_stack_signature``).

Every layer is ``digest(algo, components)`` over a fixed component list. A component that could
not be observed is ``null``: the value stays deterministic and ``complete``/``missing`` say how
much evidence it rests on. A layer with no component at all has no value.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Any, Final

from nunchi_analysis.canonical import digest
from nunchi_analysis.evidence import Evidence
from nunchi_analysis.normalize import (
    GPU_VENDOR,
    GPU_VENDOR_V2,
    UA_PARSE,
    UA_PARSE_V2,
    NormalizedEvidence,
    gpu_vendor,
    initial_ttl,
    parse_user_agent,
    webgl_identity,
)
from nunchi_analysis.versioning import UnknownAlgorithmError

__all__ = [
    "BROWSER_FP_COMPONENTS",
    "NETWORK_FP_COMPONENTS",
    "LayerValue",
    "browser_fingerprint",
    "compute_layer",
    "cpu_architecture",
    "device_fingerprint",
    "network_fingerprint",
    "p0f_stack_signature",
    "signal_hash",
]

BROWSER_FP_COMPONENTS: Final = (
    "env.navigator",
    "env.hardware",
    "env.screen",
    "env.intl",
    "render.canvas2d",
    "audio.offline.compressor",
)
"""Signals in ``browser-fp-v1``: client signals of stability S or M whose raw shape is fixed by
registry 0.2.0 or the implemented SDK collector, or trivially stable. More signals join in a later
``browser-fp`` version once their raw shapes are declared."""

NETWORK_FP_COMPONENTS: Final = ("ja4", "akamaiH2", "p0f")
"""Adapter outputs in ``network-fp-v1``: the TLS ClientHello (JA4), HTTP/2 settings and
pseudo-header order (Akamai) and the TCP SYN (p0f raw signature, hashed as
``p0f_stack_signature``). JA4T and JA4H need the optional JA4+ adapters, and a layer must not
depend on a deployment option. Behind a load balancer or CDN the SYN never reaches the capture
server, so ``p0f`` is missing and the layer is not complete."""

_OBSERVED_TTL: Final = re.compile(r"([0-9]{1,3})(\+([0-9]{1,3}|\?))?")


def p0f_stack_signature(raw_sig: str) -> str:
    """A p0f raw signature (``ver:ttl+dist:olen:mss:wsize,scale:olayout:quirks:pclass``) without
    what the route decides, in the form of p0f's signature database: the observed TTL and the
    guessed hop count become the initial TTL (32, 64, 128 or 255) and the MSS becomes ``*``, since
    MSS clamping on the way rewrites it. The window stays as p0f writes it (``mss*44`` when it is a
    multiple of the MSS or of 1460). The IP version stays too: DF and the IP id exist in IPv4 only,
    so the IPv4 and IPv6 SYNs of one stack differ anyway. A value of another shape is returned
    unchanged."""
    fields = raw_sig.split(":")
    if len(fields) != 8:
        return raw_sig
    observed = _OBSERVED_TTL.fullmatch(fields[1])
    if observed is not None and 0 < int(observed.group(1)) <= 255:
        fields[1] = str(initial_ttl(int(observed.group(1))))
    fields[3] = "*"
    return ":".join(fields)


def signal_hash(algo: str, signal_id: str, v: int, norm: str, hashed: Mapping[str, Any]) -> str:
    """L1 signal hash: a 128-bit digest of the normalized, hashed fields of one record.

    The registry version ``v`` and the normalizer id are part of the input, so records collected
    or normalized differently never compare equal by accident.
    """
    if algo != "signal-hash-v1":
        raise UnknownAlgorithmError(f"unknown signal hash {algo!r}")
    return digest(algo, {"fields": dict(hashed), "id": signal_id, "norm": norm, "v": v})


@dataclass(frozen=True, slots=True)
class LayerValue:
    """One identifier layer: its value and the components it was computed from."""

    algo: str
    value: str | None
    components: Mapping[str, Any] = field(hash=False)

    def __post_init__(self) -> None:
        object.__setattr__(self, "components", MappingProxyType(dict(self.components)))

    @property
    def missing(self) -> tuple[str, ...]:
        return tuple(name for name, value in self.components.items() if value is None)

    @property
    def complete(self) -> bool:
        return not self.missing

    def as_dict(self) -> dict[str, Any]:
        return {
            "algo": self.algo,
            "complete": self.complete,
            "components": dict(self.components),
            "missing": list(self.missing),
            "value": self.value,
        }


def _layer(algo: str, components: dict[str, Any]) -> LayerValue:
    ordered = dict(sorted(components.items()))
    present = any(value is not None for value in ordered.values())
    return LayerValue(
        algo=algo, value=digest(algo, ordered) if present else None, components=ordered
    )


def browser_fingerprint(
    algo: str, evidence: Evidence, normalized: NormalizedEvidence, signal_hash_algo: str
) -> LayerValue:
    """L2: per component the primary record's L1 hash, ``err:<name>`` for a deterministic
    failure (an error that is not a timeout), or ``null`` when absent or timed out."""
    if algo != "browser-fp-v1":
        raise UnknownAlgorithmError(f"unknown browser fingerprint {algo!r}")
    components: dict[str, Any] = {}
    for signal_id in BROWSER_FP_COMPONENTS:
        record = evidence.primary(signal_id)
        norm = normalized.primary(signal_id)
        if norm is not None:
            components[signal_id] = signal_hash(
                signal_hash_algo, signal_id, norm.v, norm.algo, norm.hashed
            )
        elif record is not None and not record.ok and not record.timed_out and record.err:
            components[signal_id] = f"err:{record.err.name}"
        else:
            components[signal_id] = None
    return _layer(algo, components)


def _int_field(raw: Any, name: str) -> int | None:
    if not isinstance(raw, Mapping):
        return None
    value = raw.get(name)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and not value.is_integer():
        return None
    return int(value)


def _str_field(raw: Any, name: str) -> str | None:
    if not isinstance(raw, Mapping):
        return None
    value = raw.get(name)
    return value if isinstance(value, str) and value else None


def cpu_architecture(math_raw: Any) -> str | None:
    """CPU architecture from the sign of a NaN produced by ``Infinity - Infinity`` (J1): the top
    byte of the Float32 is 255 on x86 and 127 on ARM. Reads ``nanSignByte`` (or ``architecture``,
    FingerprintJS's name for the same value) from ``engine.math``."""
    for name in ("nanSignByte", "architecture"):
        byte = _int_field(math_raw, name)
        if byte == 255:
            return "x86"
        if byte == 127:
            return "arm"
    return None


_DEVICE_FP: Final = {
    "device-fp-v1": (UA_PARSE, GPU_VENDOR),
    "device-fp-v2": (UA_PARSE_V2, GPU_VENDOR_V2),
}


def device_fingerprint(algo: str, evidence: Evidence) -> LayerValue:
    """L3 from values a device reports alike in every browser: OS family (user agent), the screen's
    long and short sides (Android reports width and height in the current orientation) and colour
    depth, time zone, logical cores, touch points, GPU vendor family and CPU architecture. GPU
    models are left out because Firefox and Brave rewrite them."""
    if algo not in _DEVICE_FP:
        raise UnknownAlgorithmError(f"unknown device fingerprint {algo!r}")
    ua_parse, vendor_algo = _DEVICE_FP[algo]
    navigator = evidence.raw("env.navigator")
    screen = evidence.raw("env.screen")
    hardware = evidence.raw("env.hardware")
    gpu = webgl_identity(evidence.raw("render.webgl-params"))
    width, height, depth = (_int_field(screen, n) for n in ("width", "height", "colorDepth"))
    screen_triplet = [
        max(width, height) if width is not None and height is not None else None,
        min(width, height) if width is not None and height is not None else None,
        depth,
    ]
    components: dict[str, Any] = {
        "cores": _int_field(hardware, "hardwareConcurrency"),
        "cpuArch": cpu_architecture(evidence.raw("engine.math")),
        "gpuVendor": gpu_vendor(gpu.renderer, gpu.vendor, algo=vendor_algo),
        "os": parse_user_agent(_str_field(navigator, "userAgent"), ua_parse).os,
        "screen": screen_triplet if None not in screen_triplet else None,
        "timeZone": _str_field(evidence.raw("env.intl"), "timeZone"),
        "touchPoints": _int_field(hardware, "maxTouchPoints"),
    }
    return _layer(algo, components)


def network_fingerprint(algo: str, evidence: Evidence) -> LayerValue:
    """L4 from the capture server's adapter outputs (``derived/network.json``); ``p0f`` enters as
    ``p0f_stack_signature``, which the layer document shows among its components."""
    if algo != "network-fp-v1":
        raise UnknownAlgorithmError(f"unknown network fingerprint {algo!r}")
    components = {
        name: value if isinstance(value := evidence.network.get(name), str) and value else None
        for name in NETWORK_FP_COMPONENTS
    }
    if components["p0f"] is not None:
        components["p0f"] = p0f_stack_signature(components["p0f"])
    return _layer(algo, components)


def compute_layer(
    layer: str,
    algo: str,
    evidence: Evidence,
    normalized: NormalizedEvidence,
    signal_hash_algo: str,
) -> LayerValue:
    """Dispatch by layer name (``browserFP``, ``deviceFP``, ``networkFP``)."""
    if layer == "browserFP":
        return browser_fingerprint(algo, evidence, normalized, signal_hash_algo)
    if layer == "deviceFP":
        return device_fingerprint(algo, evidence)
    if layer == "networkFP":
        return network_fingerprint(algo, evidence)
    raise UnknownAlgorithmError(f"unknown layer {layer!r}")
