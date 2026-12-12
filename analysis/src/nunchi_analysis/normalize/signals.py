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
    "net.rtt",
    "net.dns.resolver",
    "net.http3.quic",
    "storage.session-correlation",
    "media.ice",
):
    register(_signal_id, 1, hashed=())(_presence_only)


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
    off hashes as in version 1."""
    out = _css_probes(raw)
    if _cut_off(raw):
        out["cutOff"] = True
        if "bits" in out:
            out["bitsLoaded"] = out.pop("bits")
    return out
