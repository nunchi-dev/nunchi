"""Per-signal normalizers.

Each function receives the raw object of one record in a registry version it lists
(``raw_versions``; the W9 contract §2 shapes are version 2 where the registry bumped the entry)
and returns normalized fields. They follow plan §5.2:

- set-like lists are sorted (UTF-16 order) and their original order is kept in an ``…Order``
  field that is excluded from hashes;
- noisy floats keep their exact value in an aux field and hash a rounded form;
- volatile values (window geometry, battery, output latency, waiting times) stay available but
  are not hashed;
- fields with an unexpected shape are copied unchanged, never dropped;
- server records (W3, ``network/signals.jsonl``) hash an allowlist of what the client's stack
  decides; connection bookkeeping, per-connection and path-dependent values stay aux.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from typing import Any, Final

from nunchi_analysis.canonical import canonical_json
from nunchi_analysis.normalize._registry import register
from nunchi_analysis.normalize.shapes import detected_fonts
from nunchi_analysis.normalize.useragent import parse_user_agent
from nunchi_analysis.normalize.values import (
    initial_ttl,
    normalize_grease,
    round_decimal,
    snap_refresh_rate,
    sorted_strings,
    utf16_key,
)

__all__: list[str] = []


def _number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _string_list(value: Any) -> bool:
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def _sort_set(out: dict[str, Any], raw: Mapping[str, Any], name: str, order: str = "") -> None:
    value = raw.get(name)
    if _string_list(value):
        out[name] = sorted_strings(value)
        out[order or f"{name}Order"] = list(value)


@register(
    "env.navigator",
    1,
    raw_versions=(1, 2),
    aux=("onLine", "pluginsOrder", "mimeTypesOrder", "ua"),
)
def _navigator(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Plugins and MIME types as sets; ``ua`` holds the parsed user agent (``ua-parse-v1``).

    Version 2 reports each plugin as ``{name, filename, description, mimeTypes}`` (``null`` for a
    falsy entry); those sort by their canonical JSON and ``pluginsOrder`` keeps the names in the
    reported order.
    """
    out = dict(raw)
    plugins = raw.get("plugins")
    if _string_list(plugins):
        _sort_set(out, raw, "plugins")
    elif isinstance(plugins, list) and all(p is None or isinstance(p, Mapping) for p in plugins):
        out["plugins"] = sorted(plugins, key=lambda plugin: utf16_key(canonical_json(plugin)))
        out["pluginsOrder"] = [p.get("name") if isinstance(p, Mapping) else None for p in plugins]
    _sort_set(out, raw, "mimeTypes")
    if isinstance(raw.get("userAgent"), str):
        out["ua"] = parse_user_agent(raw["userAgent"]).as_dict()
    return out


def _brand_set(value: Any) -> tuple[list[str], list[str]] | None:
    """``[{brand, version}]`` as sorted ``brand/version`` strings, and the reported order."""
    if isinstance(value, list) and all(isinstance(item, Mapping) for item in value):
        entries = [f"{item.get('brand')}/{item.get('version')}" for item in value]
        return sorted(entries, key=utf16_key), entries
    return None


def _brand_texts(value: Any) -> tuple[list[str], list[str]] | None:
    """:func:`_brand_set` of a list whose brands and versions are all strings."""
    if isinstance(value, list) and all(
        isinstance(item, Mapping)
        and isinstance(item.get("brand"), str)
        and isinstance(item.get("version"), str)
        for item in value
    ):
        return _brand_set(value)
    return None


_UACH_CONTAINERS = ("highEntropy", "highEntropyExtra")
_UACH_LISTS = ("brands", "fullVersionList", "formFactors")


def _order_name(container: str, name: str) -> str:
    return f"{container}{name[0].upper()}{name[1:]}Order" if container else f"{name}Order"


_UACH_ORDERS = tuple(_order_name(c, n) for c in ("", *_UACH_CONTAINERS) for n in _UACH_LISTS)


@register("env.uach", 1, raw_versions=(1, 2), aux=_UACH_ORDERS)
def _uach(
    raw: Mapping[str, Any],
    brands: Callable[[Any], tuple[list[str], list[str]] | None] = _brand_set,
) -> dict[str, Any]:
    """Brand lists become sorted ``brand/version`` strings; GREASE brands are kept.

    Version 2 nests the ``getHighEntropyValues`` answers in ``highEntropy`` and
    ``highEntropyExtra``; their brand lists and form factors are sorted the same way.
    """

    def sort_lists(source: Mapping[str, Any], container: str) -> dict[str, Any]:
        normalized = dict(source)
        for name in ("brands", "fullVersionList"):
            brand_set = brands(source.get(name))
            if brand_set is not None:
                normalized[name] = brand_set[0]
                out[_order_name(container, name)] = brand_set[1]
        if _string_list(source.get("formFactors")):
            normalized["formFactors"] = sorted_strings(source["formFactors"])
            out[_order_name(container, "formFactors")] = list(source["formFactors"])
        return normalized

    out: dict[str, Any] = {}
    out.update(sort_lists(raw, ""))
    for container in _UACH_CONTAINERS:
        sub = raw.get(container)
        if isinstance(sub, Mapping):
            out[container] = sort_lists(sub, container)
    return out


@register("env.uach", 2, raw_versions=(1, 2), aux=_UACH_ORDERS)
def _uach_v2(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Version 1, with a brand list that holds anything but strings copied unchanged. Version 1
    writes such a value as Python does, which depends on Python's Unicode version."""
    return _uach(raw, _brand_texts)


_SCREEN_VOLATILE = (
    "innerWidth",
    "innerHeight",
    "outerWidth",
    "outerHeight",
    "screenX",
    "screenY",
    "visualViewportScale",
    "orientationType",
    "orientationAngle",
    "refreshRateHzExact",
)


@register("env.screen", 1, raw_versions=(1, 2), aux=_SCREEN_VOLATILE)
def _screen(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Window geometry and orientation are volatile; the estimated refresh rate is snapped to
    the nearest common panel rate (within 5 %) and its exact estimate kept aside."""
    out = dict(raw)
    hz = raw.get("refreshRateHz")
    if _number(hz) and hz > 0:
        out["refreshRateHz"] = snap_refresh_rate(float(hz))
        out["refreshRateHzExact"] = hz
    return out


@register(
    "env.device-apis",
    1,
    aux=("battery", "pressure", "gamepads", "devicePosture", "windowControlsOverlay"),
)
def _device_apis(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Battery, compute pressure, connected gamepads and posture change between visits."""
    return dict(raw)


def _variant_key(item: Mapping[str, Any]) -> str:
    run = item.get("run")
    if isinstance(run, int) and not isinstance(run, bool):
        return f"{item['name']}#{run}"
    return str(item["name"])


@register(
    "render.canvas2d",
    1,
    raw_versions=(1, 2),
    aux=("variantsOrder", "knownAnswerDeviation", "crossSiteDiffers", "crossSiteVariants"),
)
def _canvas2d(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Variants keyed by name (``name#run`` for repeated runs), so their order does not matter;
    noise diagnostics are aux."""
    out = dict(raw)
    variants = raw.get("variants")
    if isinstance(variants, list) and all(
        isinstance(item, Mapping) and isinstance(item.get("name"), str) for item in variants
    ):
        keys = [_variant_key(item) for item in variants]
        if len(set(keys)) == len(keys):
            out["variants"] = {
                key: {name: value for name, value in item.items() if name not in ("name", "run")}
                for key, item in zip(keys, variants, strict=True)
            }
            out["variantsOrder"] = keys
    return out


def _png_cores(raw: Mapping[str, Any]) -> dict[str, Mapping[str, Any]]:
    """The ``pngCore`` entries of a record (R1 3, R7 2) by variant name: those with a string
    ``name``, a SHA-256 string ``sha256`` and a string list ``extraChunks``. A name listed twice
    gives none."""
    entries = raw.get("pngCore")
    if not isinstance(entries, list):
        return {}
    found: dict[str, Mapping[str, Any]] = {}
    repeated: set[str] = set()
    for entry in entries:
        if not (
            isinstance(entry, Mapping)
            and isinstance(entry.get("name"), str)
            and isinstance(entry.get("sha256"), str)
            and _string_list(entry.get("extraChunks"))
        ):
            continue
        name = entry["name"]
        if name in found:
            repeated.add(name)
        found[name] = entry
    return {name: entry for name, entry in found.items() if name not in repeated}


def _core_variant(
    item: Mapping[str, Any], cores: Mapping[str, Mapping[str, Any]], replaced: dict[str, Any]
) -> dict[str, Any]:
    """``item`` with its ``pngSha256`` replaced by the core of its PNG, when the record has one:
    ``pngCoreSha256`` and ``pngExtraChunks`` are hashed, the replaced ``pngSha256`` goes to
    ``replaced`` under the variant's name."""
    out = dict(item)
    core = cores.get(item.get("name")) if isinstance(item.get("name"), str) else None
    if core is not None and isinstance(item.get("pngSha256"), str):
        replaced[item["name"]] = out.pop("pngSha256")
        out["pngCoreSha256"] = core["sha256"]
        out["pngExtraChunks"] = list(core["extraChunks"])
    return out


@register(
    "render.canvas2d",
    2,
    raw_versions=(1, 2, 3),
    aux=(
        "variantsOrder",
        "knownAnswerDeviation",
        "crossSiteDiffers",
        "crossSiteVariants",
        "pngCore",
        "pngSha256",
    ),
)
def _canvas2d_v2(raw: Mapping[str, Any]) -> dict[str, Any]:
    """:func:`_canvas2d` (``norm-render.canvas2d-v1``), except that a variant whose PNG has a core
    in ``pngCore`` (R1 3) hashes the core in place of ``pngSha256``: the SHA-256 of its critical
    chunks and the names of the ancillary chunks left out. Firefox's canvas randomization adds a
    ``deBG`` chunk whose value changes with the session and the site while the pixels stay the
    same; the chunk's name is hashed, its value is not. The replaced ``pngSha256`` values are kept
    aside in ``pngSha256`` by variant name. A record without cores (R1 1 and 2) normalizes as in
    v1."""
    cores = _png_cores(raw)
    if not cores:
        return _canvas2d(raw)
    replaced: dict[str, Any] = {}
    variants = raw.get("variants")
    source = dict(raw)
    if isinstance(variants, list):
        source["variants"] = [
            _core_variant(item, cores, replaced) if isinstance(item, Mapping) else item
            for item in variants
        ]
    out = _canvas2d(source)
    out["pngSha256"] = replaced
    return out


@register("render.webgl-image", 1, raw_versions=(1, 2), aux=("pngCore", "pngSha256"))
def _webgl_image(raw: Mapping[str, Any]) -> dict[str, Any]:
    """As ``norm-render.canvas2d-v2`` for the WebGL scene: a variant whose PNG has a core in
    ``pngCore`` (R7 2) hashes the core in place of ``pngSha256``, which is kept aside by variant
    name. The variants keep their order, which the collector fixes. A record without cores (R7 1)
    is hashed as it is, as ``norm-generic-v1`` does."""
    out = dict(raw)
    cores = _png_cores(raw)
    variants = raw.get("variants")
    if cores and isinstance(variants, list):
        replaced: dict[str, Any] = {}
        out["variants"] = [
            _core_variant(item, cores, replaced) if isinstance(item, Mapping) else item
            for item in variants
        ]
        out["pngSha256"] = replaced
    return out


@register("render.webgl-params", 1, aux=("extensionsOrder", "webgl2ExtensionsOrder"))
def _webgl_params(raw: Mapping[str, Any]) -> dict[str, Any]:
    """The extension lists of the WebGL 1 context and of the separate ``webgl2`` context are sets
    (Brave farbles their order and membership); the reported orders are kept aside."""
    out = dict(raw)
    _sort_set(out, raw, "extensions")
    webgl2 = raw.get("webgl2")
    if isinstance(webgl2, Mapping) and _string_list(webgl2.get("extensions")):
        out["webgl2"] = {**webgl2, "extensions": sorted_strings(webgl2["extensions"])}
        out["webgl2ExtensionsOrder"] = list(webgl2["extensions"])
    return out


@register("render.fonts", 1, raw_versions=(1, 2), aux=("detected",))
def _fonts(raw: Mapping[str, Any]) -> dict[str, Any]:
    """The measurements are hashed as reported (the probe lists and their order are fixed by the
    collector version); ``detected`` adds the installed families (``fonts-detected-v1``)."""
    out = dict(raw)
    detected = detected_fonts(raw)
    if detected is not None:
        out["detected"] = detected
    return out


@register(
    "audio.offline.compressor",
    1,
    raw_versions=(1, 2),
    aux=("sumAbsExact", "pcmSha256"),
)
def _audio_compressor(raw: Mapping[str, Any]) -> dict[str, Any]:
    """``sumAbs`` hashes as 7-decimal text (plan §5.1 example); the exact double stays aside, and
    so does the hash of the samples, which would undo the rounding."""
    out = dict(raw)
    value = raw.get("sumAbs")
    if _number(value):
        out["sumAbs"] = round_decimal(float(value), 7)
        out["sumAbsExact"] = value
    return out


@register("audio.live.props", 1, aux=("outputLatency", "initialState"))
def _audio_live(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Output latency follows the current output device and the initial state follows media
    engagement, so both change between visits of the same browser."""
    return dict(raw)


def _voice_key(item: Mapping[str, Any]) -> tuple[bytes, ...]:
    return tuple(utf16_key(str(item.get(name))) for name in ("voiceURI", "name", "lang"))


def _voice_texts(item: Mapping[str, Any]) -> tuple[bytes, ...]:
    texts = (item.get(name) for name in ("voiceURI", "name", "lang"))
    return tuple(utf16_key(text if isinstance(text, str) else "") for text in texts)


_VOICE_AUX = ("voicesOrder", "waitedMs", "voicesChangedFired")


@register("audio.speech-voices", 1, aux=_VOICE_AUX)
def _speech_voices(
    raw: Mapping[str, Any], key: Callable[[Mapping[str, Any]], tuple[bytes, ...]] = _voice_key
) -> dict[str, Any]:
    """Voices as a set ordered by ``voiceURI``, ``name`` and ``lang``. Whether the first list was
    empty, and how long the collector waited, depend on the visit, not on the browser."""
    out = dict(raw)
    voices = raw.get("voices")
    if isinstance(voices, list) and all(isinstance(item, Mapping) for item in voices):
        out["voices"] = sorted((dict(item) for item in voices), key=key)
        out["voicesOrder"] = [item.get("voiceURI", item.get("name")) for item in voices]
    return out


@register("audio.speech-voices", 2, aux=_VOICE_AUX)
def _speech_voices_v2(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Version 1, where a ``voiceURI``, ``name`` or ``lang`` that is no string sorts like an empty
    one. Version 1 sorts it by the text Python writes for it, which depends on Python's Unicode
    version."""
    return _speech_voices(raw, _voice_texts)


# ── Server records (W3, network/signals.jsonl) ──────────────────────────────────────────────────
#
# A per-connection server record holds its primary connection's fields at the top level of raw and
# the reserved bookkeeping members ``connId`` and ``connections`` (the same fields for every
# connection, each with its id). Neither identifies a browser, and many fields change with every
# connection (sequence numbers, timestamps, GREASE values, padding, resumption state) or with the
# network path (observed TTL, MSS clamping). These normalizers keep every member but hash an
# allowlist (``hashed=``) of what the client's own stack decides; every other field, including one a
# capture adds later, is aux.


def _integer(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


_GREASED_LISTS: Final = (
    "cipherSuites",
    "supportedGroups",
    "keyShareGroups",
    "supportedVersions",
    "signatureAlgorithms",
    "signatureAlgorithmsCert",
)
_LENGTH_OR_RESUMPTION_EXTENSIONS: Final = frozenset({0x0015, 0x0029, 0x002A})
"""padding (it follows the hello's length), pre_shared_key and early_data (resumption only)."""


@register(
    "net.tls.clienthello",
    1,
    hashed=(
        "recordVersion",
        "handshakeVersion",
        "cipherSuites",
        "supportedGroups",
        "keyShareGroups",
        "keyShares",
        "signatureAlgorithms",
        "signatureAlgorithmsCert",
        "supportedVersions",
        "alpn",
        "ecPointFormats",
        "sniPresent",
        "pskKeyExchangeModes",
        "compressCertificate",
        "applicationSettings",
        "delegatedCredentials",
        "recordSizeLimit",
        "compressionMethods",
        "malformedExtensions",
        "trailingData",
        "extensionsSorted",
        "echSuite",
    ),
)
def _clienthello(raw: Mapping[str, Any]) -> dict[str, Any]:
    """The client's offers. GREASE values become 0x0A0A, key share groups included.
    ``extensionsSorted`` holds the extensions sorted (Chrome 110+ shuffles them) and without
    padding, pre_shared_key and early_data, which follow the hello's length and the session cache;
    ``extensions`` keeps the wire order. ``echSuite`` is the ECH type, KDF and AEAD (a GREASE ECH
    draws its config id and lengths at random). Not hashed: the bookkeeping, ``records``,
    ``paddingLength``, ``ech`` and the resumption state (session id and ticket lengths, PSK
    identities, early data)."""
    out = dict(raw)
    for name in _GREASED_LISTS:
        value = raw.get(name)
        if isinstance(value, list):
            out[name] = normalize_grease(value)
    extensions = raw.get("extensions")
    if isinstance(extensions, list):
        normalized = normalize_grease(extensions)
        out["extensions"] = normalized
        if all(_number(code) for code in normalized):
            out["extensionsSorted"] = sorted(
                code for code in normalized if code not in _LENGTH_OR_RESUMPTION_EXTENSIONS
            )
    shares = raw.get("keyShares")
    if isinstance(shares, list):
        out["keyShares"] = [
            {**share, "group": normalize_grease([share["group"]])[0]}
            if isinstance(share, Mapping) and "group" in share
            else share
            for share in shares
        ]
    ech = raw.get("ech")
    if isinstance(ech, Mapping):
        out["echSuite"] = {name: ech.get(name) for name in ("type", "kdf", "aead")}
    return out


@register(
    "net.tcp.syn",
    1,
    hashed=(
        "ipVersion",
        "initialTtl",
        "df",
        "ipOptionsLength",
        "window",
        "windowScale",
        "optionKinds",
        "flags",
        "hasPayload",
    ),
)
def _tcp_syn(raw: Mapping[str, Any]) -> dict[str, Any]:
    """The SYN as the client's TCP stack builds it: IP version, ``initialTtl`` (the observed TTL or
    hop limit rounded up to 32, 64, 128 or 255, as p0f guesses it), DF, IP options length, window,
    window scale, option kinds in wire order, flags and ``hasPayload`` (a Fast Open SYN carries
    data of any length). DF exists in IPv4 only, so the IPv4 and IPv6 SYNs of one stack hash apart
    in any case. Not hashed: the observed TTL and the MSS (the route and MSS clamping change them),
    TOS (routers re-mark it), the IP id, flow label, sequence number, timestamps, payload length,
    SYN count and the bookkeeping."""
    out = dict(raw)
    ttl = raw.get("ttl")
    if _integer(ttl) and 0 < ttl <= 255:
        out["initialTtl"] = initial_ttl(ttl)
    length = raw.get("payloadLength")
    if _integer(length):
        out["hasPayload"] = length > 0
    return out


@register("net.tls.resumption", 1, hashed=("tlsVersion", "cipherSuite", "alpn"))
def _tls_resumption(raw: Mapping[str, Any]) -> dict[str, Any]:
    """The negotiated version, cipher suite and ALPN. Whether the session resumed, the session id
    and ticket lengths, PSK identities, early data and the bookkeeping follow the browser's
    session cache and are not hashed."""
    return dict(raw)


@register(
    "net.http2.frames",
    1,
    hashed=("clientSettings", "windowUpdates", "priorities", "pseudoHeaderOrder"),
)
def _http2_frames(raw: Mapping[str, Any]) -> dict[str, Any]:
    """What the client's HTTP/2 stack sends before its first request, as the Akamai HTTP/2
    fingerprint reads it: ``clientSettings`` (the entries of each SETTINGS frame that is not an
    acknowledgement; where the acknowledgement falls depends on when the server's SETTINGS
    arrived), the WINDOW_UPDATE and PRIORITY frames and the request's ``pseudoHeaderOrder`` (taken
    from ``headers`` unless the record has it at the top level). Not hashed: the frame list, the
    header block (its fields, HPACK representations, stream id and priority follow the request),
    trailing bytes, parse errors and the bookkeeping."""
    out = dict(raw)
    settings = raw.get("settings")
    if isinstance(settings, list):
        out["clientSettings"] = [
            frame.get("settings")
            for frame in settings
            if isinstance(frame, Mapping) and frame.get("ack") is not True
        ]
    headers = raw.get("headers")
    if "pseudoHeaderOrder" not in raw and isinstance(headers, Mapping):
        out["pseudoHeaderOrder"] = headers.get("pseudoHeaderOrder")
    return out


_BROWSER_HEADER_VALUES: Final = frozenset(
    {
        "user-agent",
        "accept",
        "accept-encoding",
        "accept-language",
        "sec-ch-ua",
        "sec-ch-ua-mobile",
        "sec-ch-ua-platform",
        "upgrade-insecure-requests",
        "dnt",
        "sec-gpc",
    }
)
_REQUEST_HEADERS: Final = frozenset(
    {
        "cookie",
        "referer",
        "origin",
        "authorization",
        "proxy-authorization",
        "content-length",
        "content-type",
        "range",
        "cache-control",
        "pragma",
        "purpose",
        "sec-purpose",
        "nunchi-nonce",  # the SDK's own request header
    }
)
_DEFAULT_CLIENT_HINTS: Final = frozenset({"sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform"})
_OPT_IN_CLIENT_HINTS: Final = frozenset(
    {"device-memory", "dpr", "width", "viewport-width", "rtt", "downlink", "ect"}
)


def _follows_request(name: str) -> bool:
    """A header whose presence follows the request, the cache, the page or the server's Accept-CH
    rather than the browser."""
    return (
        name in _REQUEST_HEADERS
        or name in _OPT_IN_CLIENT_HINTS
        or name.startswith(("if-", "sec-fetch-"))
        or (name.startswith("sec-ch-") and name not in _DEFAULT_CLIENT_HINTS)
    )


def _header_pair(item: Any) -> tuple[Any, Any]:
    if isinstance(item, Mapping):
        return item.get("name"), item.get("value")
    if isinstance(item, list) and len(item) == 2:
        return item[0], item[1]
    return None, None


@register(
    "net.http.headers",
    1,
    hashed=("protocol", "method", "lineEnding", "headerNames", "headerValues"),
)
def _http_headers(raw: Mapping[str, Any]) -> dict[str, Any]:
    """The request as the browser builds it, apart from what follows the request: protocol, method,
    line ending, ``headerNames`` (wire order and letter case, pseudo-headers included) without the
    headers that follow the request, the cache, the page or the server's Accept-CH (cookies,
    referrers, origins, credentials, body and range headers, cache validators and controls, Fetch
    metadata, prefetch markers, the SDK's ``Nunchi-Nonce``, client hints beyond the three
    defaults), and ``headerValues`` (by
    lower-case name, the first value of User-Agent, Accept, Accept-Encoding, Accept-Language, the
    three default client hints, Upgrade-Insecure-Requests, DNT and Sec-GPC). Not hashed: the
    target, the header pairs, ``complete`` and the bookkeeping."""
    out = dict(raw)
    headers = raw.get("headers")
    if isinstance(headers, list):
        names: list[str] = []
        values: dict[str, Any] = {}
        for name, value in map(_header_pair, headers):
            if not isinstance(name, str) or _follows_request(name.lower()):
                continue
            names.append(name)
            if name.lower() in _BROWSER_HEADER_VALUES:
                values.setdefault(name.lower(), value)
        out["headerNames"] = names
        out["headerValues"] = values
    return out


@register("net.ip.intel", 1, hashed=("asn", "asnType", "country", "tor", "vpn", "proxy", "hosting"))
def _ip_intel(raw: Mapping[str, Any]) -> dict[str, Any]:
    """The network the address belongs to: ASN, ASN type, country and the Tor, VPN, proxy and
    hosting list results. Not hashed: the address, its version and prefix, the AS name and
    network, city, coordinates, accuracy, the list sources (files that are refreshed) and the
    bookkeeping."""
    return dict(raw)


def _presence_only(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Per-visit observations (round-trip times, resolver lookups, QUIC first flights, the
    session's connections and nonces, ICE candidates and STUN requests with their ports, nonces
    and addresses): kept, with no member hashed, until their stable members are declared. QUIC is
    fingerprinted by ``ja4Quic`` and NAT behaviour by ``natMapping`` in derived/network.json."""
    return dict(raw)


for _signal_id in (
    "net.dns.resolver",
    "storage.session-correlation",
    "media.ice",
):
    register(_signal_id, 1, hashed=())(_presence_only)

# Version 2 of net.rtt adds the macOS and Windows sources and the members they lack; nothing of it
# is hashed, so one normalizer reads both.
register("net.rtt", 1, raw_versions=(1, 2), hashed=())(_presence_only)

# Version 2 of net.http3.quic adds each connection's HTTP/3 settings; it is hashed no more than
# version 1, so one normalizer reads both.
register("net.http3.quic", 1, raw_versions=(1, 2), hashed=())(_presence_only)


@register("css.nojs-probes", 1, hashed=("catalog", "version", "bits"))
def _css_probes(raw: Mapping[str, Any]) -> dict[str, Any]:
    """The catalog, its version and ``bits``: the bits of the probe loads that hit, sorted (numbers,
    then strings in UTF-16 order). Not hashed: the loads themselves (paths with the page's nonce,
    client addresses, request headers, timing) and the bookkeeping."""
    out = dict(raw)
    loads = raw.get("loads")
    if isinstance(loads, list):
        hits = [
            load.get("bit")
            for load in loads
            if isinstance(load, Mapping) and load.get("type") == "hit"
        ]
        numbers = sorted({bit for bit in hits if _integer(bit)})
        out["bits"] = [*numbers, *sorted_strings({bit for bit in hits if isinstance(bit, str)})]
    return out


_CSS_CUT_OFF: Final = "cutoff"
"""The ``type`` of the load that tells that the page cut the probe loads off (issue #83): the
SDK requests the version's ``cutoff`` URL when its time limit removed the probes before their
loads were over, and the capture server records it (``cssprobe.TypeCutOff``)."""


def _cut_off(raw: Mapping[str, Any]) -> bool:
    """Whether a load of the record's catalog and version is the cut-off load. A load that names
    no catalog or version is taken as the record's."""
    loads = raw.get("loads")
    if not isinstance(loads, list):
        return False
    return any(
        isinstance(load, Mapping)
        and load.get("type") == _CSS_CUT_OFF
        and load.get("catalog", raw.get("catalog")) == raw.get("catalog")
        and load.get("version", raw.get("version")) == raw.get("version")
        for load in loads
    )


@register("css.nojs-probes", 2, hashed=("catalog", "version", "bits", "cutOff"))
def _css_probes_cut_off(raw: Mapping[str, Any]) -> dict[str, Any]:
    """As version 1, unless the page cut the loads off: then ``cutOff`` is true and the bits that
    hit move to ``bitsLoaded``, which is not hashed. How many loads came before the cut depends on
    the link, not on the browser, so a cut-off set hashes as its catalog, version and ``cutOff``
    alone: alike on every cut-off visit, and apart from every complete set. A set that was not cut
    off hashes the same members as in version 1, under this version's algorithm id."""
    out = _css_probes(raw)
    if _cut_off(raw):
        out["cutOff"] = True
        if "bits" in out:
            out["bitsLoaded"] = out.pop("bits")
    return out


_CSS_MEASUREMENTS: Final[Mapping[tuple[str, int], Mapping[str, tuple[int, tuple[int, ...]]]]] = {
    ("nunchi-css", 1): {
        "measure.serif-ch": (0, tuple(range(133, 141))),
        "measure.sans-serif-ch": (0, tuple(range(141, 150))),
        "measure.monospace-ch": (0, tuple(range(150, 156))),
        "measure.system-ui-ch": (0, tuple(range(156, 165))),
        "measure.serif-lh": (0, tuple(range(165, 174))),
        "measure.button": (0, tuple(range(174, 183))),
        "measure.file-input": (0, tuple(range(183, 192))),
        "measure.scrollbar": (206, tuple(range(192, 201))),
        "measure.safe-area-top": (0, tuple(range(201, 206))),
    },
}
"""The container measurements of each catalog version, as W4's generator writes them
(packages/css-probes/generated): each one's control bit and the bits of its intervals, of which
one loads on a settled layout."""

_CSS_CANARIES: Final[Mapping[tuple[str, int], frozenset[int]]] = {
    ("nunchi-css", 1): frozenset({2, 3, 4}),
}
"""The canary bits of each catalog version: a client that loads one loads every URL, and its bits
carry no condition (css-probe-bits ``preload``)."""


def _settle_measurements(raw: Mapping[str, Any], hits: list[Any]) -> dict[str, int]:
    """For each unstable measurement (two or more of its intervals loaded, its control loaded), the
    interval whose last load came last among ``hits``, as css-probe-bits-v2 settles it (issue #50:
    Firefox lays a text measurement out once before its fonts are ready). Empty for a catalog
    version without a pinned table and for a client that preloads."""
    catalog, version = raw.get("catalog"), raw.get("version")
    if not isinstance(catalog, str) or not _integer(version):
        return {}
    measurements = _CSS_MEASUREMENTS.get((catalog, version))
    if measurements is None or _CSS_CANARIES[catalog, version].intersection(
        bit for bit in hits if _integer(bit)
    ):
        return {}
    last = {bit: position for position, bit in enumerate(hits) if _integer(bit)}
    settled: dict[str, int] = {}
    for group, (control, intervals) in measurements.items():
        loaded = [bit for bit in intervals if bit in last]
        if control in last and len(loaded) > 1:
            settled[group] = max(loaded, key=last.__getitem__)
    return settled


@register("css.nojs-probes", 3, hashed=("catalog", "version", "bits", "cutOff"))
def _css_probes_settled(raw: Mapping[str, Any]) -> dict[str, Any]:
    """As version 2, with each unstable measurement settled on the interval whose last load came
    last, as css-probe-bits-v2 decodes it (issue #50): Firefox can load a text measurement's
    interval for the layout before its fonts are ready and then the final one, so ``bits`` holds
    only the final interval, and the bits that hit stay whole in ``bitsLoaded``, which is not
    hashed. The order is the capture server's record order. A set with no unstable measurement
    hashes as in version 2, under this version's algorithm id."""
    out = _css_probes_cut_off(raw)
    loads = raw.get("loads")
    if "bits" not in out or not isinstance(loads, list):
        return out
    hits = [
        load.get("bit") for load in loads if isinstance(load, Mapping) and load.get("type") == "hit"
    ]
    settled = _settle_measurements(raw, hits)
    if settled:
        measurements = _CSS_MEASUREMENTS[(raw["catalog"], raw["version"])]
        dropped = {
            bit
            for group, final in settled.items()
            for bit in measurements[group][1]
            if bit != final
        }
        out["bitsLoaded"] = out["bits"]
        out["bits"] = [bit for bit in out["bits"] if bit not in dropped]
        out["settled"] = settled
    return out


# ── Suite derive-v3 (issue #84) ─────────────────────────────────────────────────────────────────
#
# Lists that are sets, in an order that changes from visit to visit of one browser, and signals
# whose values hold a count, a time, a sample or a random value of the visit (or of the visitor)
# next to members that the browser or the device decides. The client normalizers below hash an
# allowlist (``hashed=``) of those members, so that a member a collector adds later is never
# hashed by accident; everything else stays aux.


def _error_name(value: Any) -> Any:
    """The ``name`` of a collector's ``SignalError``: its ``message`` can name a duration or a
    value of the visit. Anything else is copied unchanged."""
    if isinstance(value, Mapping) and isinstance(value.get("name"), str):
        return value["name"]
    return value


_API_SURFACE_LISTS: Final = (
    "globalInterfaces",
    "navigatorPrototype",
    "elementPrototype",
    "htmlElementPrototype",
    "documentPrototype",
    "cssProperties",
)


@register("env.api-surface", 1, aux=tuple(f"{name}Order" for name in _API_SURFACE_LISTS))
def _api_surface(raw: Mapping[str, Any]) -> dict[str, Any]:
    """The name lists as sets: Firefox lists its global interfaces in another order at nearly every
    visit (13 orders in 24 visits). The reported orders are kept aside; ``probes`` is an object."""
    out = dict(raw)
    for name in _API_SURFACE_LISTS:
        _sort_set(out, raw, name)
    return out


@register("render.webgpu", 1, aux=("wgslLanguageFeaturesOrder", "adapterFeaturesOrder"))
def _webgpu(raw: Mapping[str, Any]) -> dict[str, Any]:
    """``wgslLanguageFeatures`` and each adapter's ``features`` as sets: Chromium lists its features
    in one of two orders. ``adapterFeaturesOrder`` holds each adapter's reported order, ``null`` for
    an adapter without a list of strings."""
    out = dict(raw)
    _sort_set(out, raw, "wgslLanguageFeatures")
    adapters = raw.get("adapters")
    if isinstance(adapters, list):
        sorted_adapters: list[Any] = []
        orders: list[list[str] | None] = []
        for adapter in adapters:
            features = adapter.get("features") if isinstance(adapter, Mapping) else None
            if _string_list(features):
                sorted_adapters.append({**adapter, "features": sorted_strings(features)})
                orders.append(list(features))
            else:
                sorted_adapters.append(adapter)
                orders.append(None)
        if any(order is not None for order in orders):
            out["adapters"] = sorted_adapters
            out["adapterFeaturesOrder"] = orders
    return out


@register(
    "engine.timers",
    1,
    hashed=("minStepMs", "crossOriginIsolated", "sharedArrayBuffer"),
)
def _timers(raw: Mapping[str, Any]) -> dict[str, Any]:
    """The timer's resolution, as 3-decimal text (Chromium's 100 µs steps arrive as doubles such as
    0.09999999962747097), and whether the page is isolated and has ``SharedArrayBuffer``. Not
    hashed: when the page began to load (``timeOrigin``), the offset between the clocks, every
    step, the frame intervals and ``minStepMsExact``."""
    out = dict(raw)
    value = raw.get("minStepMs")
    if _number(value):
        out["minStepMs"] = round_decimal(float(value), 3)
        out["minStepMsExact"] = value
    return out


_SDP_ORIGIN: Final = re.compile(r"o=(\S+) \S+ \S+ (.*)")
_SDP_FINGERPRINT: Final = re.compile(r"a=fingerprint:(\S+) .*")
_SDP_SSRC: Final = re.compile(r"a=ssrc:\d+ ([^:\s]+)(?::.*)?")
_SDP_SSRC_GROUP: Final = re.compile(r"a=ssrc-group:(\S+)((?: \d+)*)")
_SDP_MSID_SEMANTIC: Final = re.compile(r"a=msid-semantic:( ?)(\S+)((?: \S+)*)")
_SDP_RANDOM_PREFIXES: Final = ("a=ice-ufrag:", "a=ice-pwd:", "a=msid:", "a=candidate:")


def _sdp_line(line: str) -> str:
    if match := _SDP_ORIGIN.fullmatch(line):
        return f"o={match[1]} <id> <version> {match[2]}"
    for prefix in _SDP_RANDOM_PREFIXES:
        if line.startswith(prefix):
            return f"{prefix}<{prefix[2:-1]}>"
    if match := _SDP_FINGERPRINT.fullmatch(line):
        return f"a=fingerprint:{match[1]} <fingerprint>"
    if match := _SDP_SSRC.fullmatch(line):
        return f"a=ssrc:<ssrc> {match[1]}"
    if match := _SDP_SSRC_GROUP.fullmatch(line):
        return f"a=ssrc-group:{match[1]}" + " <ssrc>" * len(match[2].split())
    if match := _SDP_MSID_SEMANTIC.fullmatch(line):
        streams = " ".join(s if s == "*" else "<stream>" for s in match[3].split())
        return f"a=msid-semantic:{match[1]}{match[2]}" + (f" {streams}" if streams else "")
    return line


def sdp_without_ids(sdp: str) -> str:
    """An offer SDP with the values that the browser makes up for each connection replaced by
    placeholders: the session id and version of ``o=``, the ICE credentials, the DTLS certificate's
    fingerprint (its algorithm stays), SSRCs, CNAMEs and other ``a=ssrc`` values (the attribute name
    stays), media stream and track ids, and candidates. Every other line, the order of the lines
    and the line endings stay as created: codecs, fmtp, extmap ids, ICE options."""
    lines = sdp.split("\n")
    return "\n".join(
        _sdp_line(line[:-1]) + "\r" if line.endswith("\r") else _sdp_line(line) for line in lines
    )


@register("media.sdp", 1, hashed=("offers", "certificates"))
def _sdp(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Each offer with ``sdp_without_ids`` applied and its error by name, and the certificates
    (algorithm, support, error name, fingerprint algorithms). The offers as created stay aside in
    ``offersExact``."""
    out = dict(raw)
    offers = raw.get("offers")
    if isinstance(offers, list):
        out["offers"] = [
            {
                **offer,
                **(
                    {"sdp": sdp_without_ids(offer["sdp"])}
                    if isinstance(offer.get("sdp"), str)
                    else {}
                ),
                **({"error": _error_name(offer["error"])} if "error" in offer else {}),
            }
            if isinstance(offer, Mapping)
            else offer
            for offer in offers
        ]
        out["offersExact"] = offers
    certificates = raw.get("certificates")
    if isinstance(certificates, list):
        out["certificates"] = [
            {**item, "error": _error_name(item["error"])}
            if isinstance(item, Mapping) and "error" in item
            else item
            for item in certificates
        ]
    return out


@register(
    "env.storage",
    1,
    hashed=("apis", "persisted", "cookieEnabled", "available", "quotaError"),
)
def _storage(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Which storage APIs are there and reachable, whether storage is persisted, cookies and the
    name of the error that ``estimate()`` threw. Not hashed: ``usage``, the bytes that the site has
    stored, and ``quota``, which Chromium grows with them."""
    out = dict(raw)
    if "quotaError" in raw:
        out["quotaError"] = _error_name(raw["quotaError"])
    return out


_DEVICE_IDS: Final = frozenset({"deviceId", "groupId", "id"})


_USB_IDS: Final = frozenset({"serialNumber"})


def _without_ids(items: Any, ids: frozenset[str] = _DEVICE_IDS) -> Any:
    if isinstance(items, list) and all(isinstance(item, Mapping) for item in items):
        return [{k: v for k, v in item.items() if k not in ids} for item in items]
    return items


@register(
    "hw.device-list",
    1,
    hashed=("mediaDevices", "usb", "hid", "serial", "bluetooth", "midi", "errors"),
)
def _device_list(raw: Mapping[str, Any]) -> dict[str, Any]:
    """The devices, in the order listed, without the ids that the browser makes up for each site
    and each private session (``deviceId`` and ``groupId`` of media devices, ``id`` of Bluetooth
    devices and MIDI ports), without the serial numbers of USB devices, which name one device and
    not the kind, and with the errors by name. The lists as reported stay aside in ``…Exact``
    fields."""
    out = dict(raw)
    for name, ids in (("mediaDevices", _DEVICE_IDS), ("bluetooth", _DEVICE_IDS), ("usb", _USB_IDS)):
        if name in raw and (stripped := _without_ids(raw[name], ids)) != raw[name]:
            out[name] = stripped
            out[f"{name}Exact"] = raw[name]
    midi = raw.get("midi")
    if isinstance(midi, Mapping):
        stripped_midi = {key: _without_ids(ports) for key, ports in midi.items()}
        if stripped_midi != midi:
            out["midi"] = stripped_midi
            out["midiExact"] = midi
    errors = raw.get("errors")
    if isinstance(errors, Mapping):
        out["errors"] = {api: _error_name(error) for api, error in errors.items()}
    return out


_SENSOR_VISIT: Final = frozenset({"observedHz", "error"})


@register("hw.generic-sensors", 1, hashed=("sensors",))
def _generic_sensors(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Per sensor, whether it is there and whether the page's policy allows it. Not hashed: how
    many readings it gave (``observedHz``) and its ``error`` (both kept in ``sensorsExact``). The
    collector puts two kinds of error in that one field: what the constructor or ``start()``
    threw, the same at every visit, and an error event, kept only when it comes within the 300 ms.
    The field cannot tell them apart, so both are left out; the constructor's error is lost to the
    hash with it."""
    out = dict(raw)
    sensors = raw.get("sensors")
    if isinstance(sensors, list) and all(isinstance(item, Mapping) for item in sensors):
        out["sensors"] = [
            {k: v for k, v in item.items() if k not in _SENSOR_VISIT} for item in sensors
        ]
        out["sensorsExact"] = sensors
    return out


@register("hw.motion-sensors", 1, hashed=("permissionRequired", "policyAllowed", "sampled"))
def _motion_sensors(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Whether motion needs a permission, whether the page's policy allows it and whether the
    device is one that carries motion sensors. Not hashed: the samples, their counts and columns."""
    return dict(raw)
