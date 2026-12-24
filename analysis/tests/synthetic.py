"""Synthetic evidence for tests. Every value here is made up; none comes from a real visitor."""

from __future__ import annotations

import copy
import json
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any

from nunchi_analysis.canonical import canonical_bytes, sha256_hex
from nunchi_analysis.contract import SignalResult
from nunchi_analysis.evidence import Evidence

CHROME_WIN_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/143.0.0.0 Safari/537.36"
)
FIREFOX_LINUX_UA = "Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0"
SAFARI_MAC_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) "
    "Version/26.1 Safari/605.1.15"
)


RAW_VERSIONS = {
    "env.navigator": 2,
    "env.uach": 2,
    "env.screen": 2,
    "render.canvas2d": 2,
    "render.fonts": 2,
    "audio.offline.compressor": 2,
}
"""Registry versions of the W9 contract §2 shapes; other signals are version 1."""


def signal(
    signal_id: str,
    raw: Any = None,
    *,
    ctx: str = "window",
    v: int | None = None,
    ok: bool = True,
    err: tuple[str, str] | None = None,
    ms: float = 1.0,
    runs: int = 1,
    stable: bool | None = None,
    raw_runs: Iterable[Any] = (),
    timed_out: bool = False,
) -> dict[str, Any]:
    """A SignalResult as it appears in a payload or in ``client/signals.jsonl``."""
    record: dict[str, Any] = {
        "id": signal_id,
        "v": v if v is not None else RAW_VERSIONS.get(signal_id, 1),
        "ctx": ctx,
        "ok": ok,
        "err": {"name": err[0], "message": err[1]} if err else None,
        "ms": ms,
        "runs": runs,
    }
    if ok:
        record["raw"] = copy.deepcopy(raw)
    if stable is not None:
        record["stableAcrossRuns"] = stable
    if raw_runs:
        record["rawRuns"] = [copy.deepcopy(r) for r in raw_runs]
    if timed_out:
        record["timedOut"] = True
    return record


def _pdf_plugin(name: str) -> dict[str, Any]:
    mime_types = [
        {"type": "application/pdf", "suffixes": "pdf", "description": "Portable Document Format"},
        {"type": "text/pdf", "suffixes": "pdf", "description": "Portable Document Format"},
    ]
    return {
        "name": name,
        "filename": "internal-pdf-viewer",
        "description": "Portable Document Format",
        "mimeTypes": mime_types,
    }


def navigator_raw(**overrides: Any) -> dict[str, Any]:
    """env.navigator version 2 (W9 contract §2)."""
    raw: dict[str, Any] = {
        "userAgent": CHROME_WIN_UA,
        "appVersion": CHROME_WIN_UA.removeprefix("Mozilla/"),
        "platform": "Win32",
        "vendor": "Google Inc.",
        "vendorSub": "",
        "product": "Gecko",
        "productSub": "20030107",
        "javaEnabled": False,
        "language": "ko-KR",
        "languages": ["ko-KR", "ko", "en-US", "en"],
        "userLanguage": None,
        "browserLanguage": None,
        "systemLanguage": None,
        "oscpu": None,
        "cpuClass": None,
        "cookieEnabled": True,
        "pdfViewerEnabled": True,
        "doNotTrack": None,
        "globalPrivacyControl": None,
        "webdriver": False,
        "plugins": [
            _pdf_plugin(name)
            for name in (
                "PDF Viewer",
                "Chrome PDF Viewer",
                "Chromium PDF Viewer",
                "Microsoft Edge PDF Viewer",
                "WebKit built-in PDF",
            )
        ],
        "mimeTypes": ["application/pdf", "text/pdf"],
        "onLine": True,
    }
    raw.update(overrides)
    return raw


def screen_raw(**overrides: Any) -> dict[str, Any]:
    """env.screen version 2 (W9 contract §2 adds the legacy DPI fields)."""
    raw: dict[str, Any] = {
        "width": 1920,
        "height": 1080,
        "availWidth": 1920,
        "availHeight": 1032,
        "availLeft": 0,
        "availTop": 0,
        "colorDepth": 24,
        "pixelDepth": 24,
        "orientationType": "landscape-primary",
        "orientationAngle": 0,
        "isExtended": False,
        "devicePixelRatio": 1,
        "innerWidth": 1872,
        "innerHeight": 929,
        "outerWidth": 1920,
        "outerHeight": 1032,
        "screenX": 0,
        "screenY": 0,
        "visualViewportScale": 1,
        "scrollbarWidth": 15,
        "refreshRateHz": 59.96,
        "deviceXDPI": None,
        "deviceYDPI": None,
    }
    raw.update(overrides)
    return raw


def audio_raw(**overrides: Any) -> dict[str, Any]:
    """audio.offline.compressor version 2 (W9 contract §2 adds the hash of the samples)."""
    raw: dict[str, Any] = {
        "sumAbs": 124.04347527516074,
        "sampleRate": 44100,
        "length": 5000,
        "compressorReduction": -20.538286209106445,
        "pcmSha256": sha256_hex(b"synthetic-pcm:compressor"),
    }
    raw.update(overrides)
    return raw


FIREFOX_WIN_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:145.0) Gecko/20100101 Firefox/145.0"
NVIDIA_ANGLE = (
    "ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 (0x00002484) Direct3D11 vs_5_0 ps_5_0, D3D11)"
)


def _brands(full: bool = False) -> list[dict[str, str]]:
    versions = ("143.0.7499.40", "143.0.7499.40", "24.0.0.0") if full else ("143", "143", "24")
    names = ("Google Chrome", "Chromium", "Not A(Brand")
    return [{"brand": n, "version": v} for n, v in zip(names, versions, strict=True)]


def uach_raw(**overrides: Any) -> dict[str, Any]:
    """env.uach version 2: the two getHighEntropyValues answers as returned (W9 contract §2)."""
    raw: dict[str, Any] = {
        "brands": _brands(),
        "mobile": False,
        "platform": "Windows",
        "highEntropy": {
            "architecture": "x86",
            "bitness": "64",
            "brands": _brands(),
            "mobile": False,
            "model": "",
            "platform": "Windows",
            "platformVersion": "19.0.0",
        },
        "highEntropyError": None,
        "highEntropyExtra": {
            "brands": _brands(),
            "formFactors": ["Desktop"],
            "fullVersionList": _brands(full=True),
            "mobile": False,
            "platform": "Windows",
            "wow64": False,
        },
        "highEntropyExtraError": None,
    }
    raw.update(overrides)
    return raw


def canvas_raw(**overrides: Any) -> dict[str, Any]:
    """render.canvas2d version 2: library variants (ThumbmarkJS three times) and W2's scenes."""

    def png(name: str) -> str:
        return sha256_hex(f"synthetic-png:{name}".encode())

    def rgba(name: str) -> str:
        return sha256_hex(f"synthetic-rgba:{name}".encode())

    variants: list[dict[str, Any]] = [
        {
            "name": "fpjs-text",
            "width": 240,
            "height": 60,
            "pngSha256": png("fpjs-text"),
            "winding": True,
            "reencodeStable": True,
            "error": None,
        },
        {
            "name": "fpjs-geometry",
            "width": 122,
            "height": 110,
            "pngSha256": png("fpjs-geometry"),
            "winding": True,
            "error": None,
        },
        *(
            {
                "name": "thumbmark",
                "run": run,
                "width": 280,
                "height": 20,
                "rgbaSha256": rgba("thumbmark"),
                "error": None,
            }
            for run in range(3)
        ),
        {
            "name": "clientjs",
            "width": 300,
            "height": 150,
            "pngSha256": png("clientjs"),
            "error": None,
        },
        *(
            {
                "name": name,
                "width": 240,
                "height": 60,
                "pngSha256": png(name),
                "rgbaSha256": rgba(name),
                "error": None,
            }
            for name in (
                "emoji",
                "hangul-cjk",
                "complex-scripts",
                "gradients-blend",
                "known-answer",
            )
        ),
    ]
    raw: dict[str, Any] = {
        "variants": variants,
        "knownAnswerDeviation": 0,
    }
    raw.update(overrides)
    return raw


def webgl_raw(**overrides: Any) -> dict[str, Any]:
    """render.webgl-params: one WebGL 1 context in FingerprintJS's shape, plus W2's ``webgl2``
    and ``majorPerformanceCaveat`` (W9 contract §2); keyword arguments replace fields."""
    raw: dict[str, Any] = {
        "contextType": "webgl",
        "getParameterIsFunction": True,
        "debugRendererInfo": "available",
        "version": "WebGL 1.0 (OpenGL ES 2.0 Chromium)",
        "vendor": "WebKit",
        "renderer": "WebKit WebGL",
        "shadingLanguageVersion": "WebGL GLSL ES 1.0 (OpenGL ES GLSL ES 1.0 Chromium)",
        "unmaskedVendor": "Google Inc. (NVIDIA)",
        "unmaskedRenderer": NVIDIA_ANGLE,
        "contextAttributes": [["alpha", True], ["antialias", True], ["depth", True]],
        "constants": [["ACTIVE_ATTRIBUTES", 35721], ["ACTIVE_TEXTURE", 34016]],
        "parameters": {"3379": 16384, "3386": {"$js": "Int32Array", "v": [32767, 32767]}},
        "extensions": [
            "ANGLE_instanced_arrays",
            "EXT_blend_minmax",
            "EXT_color_buffer_half_float",
            "WEBGL_debug_renderer_info",
        ],
        "extensionConstants": {
            "ANGLE_instanced_arrays": [["VERTEX_ATTRIB_ARRAY_DIVISOR_ANGLE", 35070]]
        },
        "shaderPrecisions": {
            "FRAGMENT_SHADER.HIGH_FLOAT": [127, 127, 23],
            "VERTEX_SHADER.HIGH_FLOAT": [127, 127, 23],
        },
        "error": None,
        "webgl2": {
            "parameters": {"MAX_SAMPLES": 16},
            "extensions": ["EXT_color_buffer_float", "OES_texture_float_linear"],
        },
        "majorPerformanceCaveat": False,
    }
    raw.update(overrides)
    return raw


def firefox_webgl_raw(renderer: str = "NVIDIA GeForce GTX 980, or similar") -> dict[str, Any]:
    """Gecko: FingerprintJS does not request WEBGL_debug_renderer_info there, and Firefox reports
    the unmasked values as VENDOR and RENDERER."""
    return webgl_raw(
        debugRendererInfo="skipped",
        version="WebGL 1.0",
        vendor="NVIDIA Corporation",
        renderer=renderer,
        shadingLanguageVersion="WebGL GLSL ES 1.0",
        unmaskedVendor=None,
        unmaskedRenderer=None,
    )


FONT_BASELINE = {"monospace": [384, 55], "sans-serif": [365, 55], "serif": [384, 55]}


def fonts_raw(installed: list[str], probed: list[str]) -> dict[str, Any]:
    """render.fonts version 2: one offset probe set (W2's own list); installed families measure
    differently from the base families."""
    fonts = {
        family: [
            [width + 7, height] if family in installed else [width, height]
            for width, height in FONT_BASELINE.values()
        ]
        for family in probed
    }
    return {
        "probeSets": {
            "nunchi": {
                "method": "isolated-offset",
                "baseline": {base: list(size) for base, size in FONT_BASELINE.items()},
                "fonts": fonts,
                "skipped": [],
            }
        },
        "preferences": {"nunchi": {"default": 132.5, "mono": 120.0}},
    }


def chrome_windows_raws() -> dict[str, dict[str, Any]]:
    """Client raw values of a synthetic Chrome on Windows lab profile, keyed by signal id."""
    return {
        "env.navigator": navigator_raw(),
        "env.uach": uach_raw(),
        "env.hardware": {"hardwareConcurrency": 8, "deviceMemory": 8, "maxTouchPoints": 0},
        "env.screen": screen_raw(),
        "env.intl": {"timeZone": "Asia/Seoul", "locale": "ko-KR", "calendar": "gregory"},
        "render.canvas2d": canvas_raw(),
        "render.webgl-params": webgl_raw(),
        "engine.math": {
            "results": {
                "fpjs.acos": 1.4473588658278522,
                "fpjs.tan": -1.4214488238747245,
                "thumbmark.sin": 0.8178819121159085,
            },
            "nanSignByte": 255,
            "nanSignByteFloat64": 255,
        },
        "audio.offline.compressor": audio_raw(),
    }


REPEATED = frozenset({"render.canvas2d", "audio.offline.compressor"})


def chrome_windows_session(
    overrides: Mapping[str, Mapping[str, Any]] | None = None,
    *,
    drop: Iterable[str] = (),
    **raw_overrides: Mapping[str, Any],
) -> list[dict[str, Any]]:
    """A synthetic T1 session: Chrome on Windows plus a timed-out WebGPU collector.

    ``overrides`` (or keyword arguments with ``_`` for ``.``) merge into a signal's raw object;
    ``drop`` removes signals.
    """
    raws = chrome_windows_raws()
    merged = {key.replace("_", "."): value for key, value in raw_overrides.items()}
    merged.update(overrides or {})
    for signal_id, override in merged.items():
        raws[signal_id] = {**raws.get(signal_id, {}), **override}
    for signal_id in drop:
        raws.pop(signal_id, None)
    records = [
        signal(signal_id, raw, runs=2, stable=True)
        if signal_id in REPEATED
        else signal(signal_id, raw)
        for signal_id, raw in raws.items()
    ]
    records.append(
        signal(
            "render.webgpu",
            ok=False,
            err=("TimeoutError", "render.webgpu exceeded 1000 ms"),
            ms=1000.4,
            timed_out=True,
        )
    )
    return records


def _per_connection(
    primary: Mapping[str, Any], other: Mapping[str, Any], ids: tuple[str, str]
) -> dict[str, Any]:
    """W3's per-connection record (ingest/records.go): the primary connection's fields at the top
    level with its ``connId``, and ``connections`` holding every connection's fields with its id."""
    entries = [{**primary, "connId": ids[0]}, {**other, "connId": ids[1]}]
    return {**copy.deepcopy(entries[0]), "connections": copy.deepcopy(entries)}


_CHROME_CIPHERS = [
    4865, 4866, 4867, 49195, 49199, 49196, 49200, 52393, 52392, 49171, 49172, 156, 157, 47, 53,
]  # fmt: skip
_CHROME_EXTENSIONS = [0, 23, 65281, 10, 11, 35, 16, 5, 13, 18, 51, 45, 43, 27, 17613, 65037]


def chrome_clienthello(
    *,
    grease: tuple[int, int, int, int, int] = (0x3A3A, 0x5A5A, 0x8A8A, 0x2A2A, 0x1A1A),
    rotate: int = 0,
    ech: tuple[int, int] = (117, 208),
    psk: bool = False,
) -> dict[str, Any]:
    """Chrome 143 on Windows as W3's tlscap.Raw records it, with ``records``. ``grease`` holds the
    GREASE values (cipher, first and last extension, group, version), ``rotate`` stands for the
    extension shuffle, ``ech`` for the GREASE ECH config id and payload length, ``psk`` for a
    resumption attempt."""
    cipher, first, last, group, version = grease
    extensions = [first, *_CHROME_EXTENSIONS[rotate:], *_CHROME_EXTENSIONS[:rotate], last]
    if psk:
        extensions.append(41)  # pre_shared_key comes last
    return {
        "recordVersion": 769,
        "handshakeVersion": 771,
        "cipherSuites": [cipher, *_CHROME_CIPHERS],
        "extensions": extensions,
        "supportedGroups": [group, 4588, 29, 23, 24],
        "keyShareGroups": [group, 4588, 29],
        "signatureAlgorithms": [1027, 2052, 1025, 1283, 2053, 1281, 2054, 1537],
        "supportedVersions": [version, 772, 771],
        "alpn": ["h2", "http/1.1"],
        "ecPointFormats": [0],
        "sniPresent": True,
        "paddingLength": None,
        "keyShares": [
            {"group": group, "length": 1},
            {"group": 4588, "length": 1216},
            {"group": 29, "length": 32},
        ],
        "signatureAlgorithmsCert": [],
        "pskKeyExchangeModes": [1],
        "compressCertificate": [2],
        "applicationSettings": ["h2"],
        "delegatedCredentials": [],
        "recordSizeLimit": None,
        "ech": {
            "type": 0,
            "kdf": 1,
            "aead": 1,
            "configId": ech[0],
            "encLength": 32,
            "payloadLength": ech[1],
        },
        "compressionMethods": [0],
        "sessionIdLength": 32,
        "sessionTicketLength": 0,
        "pskIdentities": [{"length": 186, "obfuscatedTicketAge": 2461993187}] if psk else [],
        "earlyData": False,
        "malformedExtensions": [],
        "trailingData": 0,
        "records": [{"version": 769, "length": 1906 + (225 if psk else 0)}],
    }


def windows_syn(
    *, ttl: int = 116, mss: int = 1460, ip_id: int = 0x5A21, seq: int = 2918374650, syns: int = 1
) -> dict[str, Any]:
    """A Windows SYN as W3's syncap.Raw records it, with ``synCount``."""
    return {
        "ipVersion": 4,
        "ttl": ttl,
        "df": True,
        "ipId": ip_id,
        "tos": 0,
        "flowLabel": 0,
        "ipOptionsLength": 0,
        "window": 64240,
        "windowScale": 8,
        "mss": mss,
        "optionKinds": [2, 1, 3, 1, 1, 4],
        "timestampValue": None,
        "timestampEcho": None,
        "flags": 2,
        "seq": seq,
        "payloadLength": 0,
        "synCount": syns,
    }


CHROME_SEC_CH_UA = '"Google Chrome";v="143", "Chromium";v="143", "Not A(Brand";v="24"'
CHROME_NAVIGATION_ACCEPT = (
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,"
    "*/*;q=0.8,application/signed-exchange;v=b3;q=0.7"
)


def chrome_request(
    *, target: str = "/", cookie: str = "nunchi_sid=s1", reload: bool = False
) -> list[list[str]]:
    """The header fields of Chrome's navigation over HTTP/2, pseudo-headers first."""
    fields = [
        [":method", "GET"],
        [":authority", "lab.example"],
        [":scheme", "https"],
        [":path", target],
        *([["cache-control", "max-age=0"]] if reload else []),
        ["sec-ch-ua", CHROME_SEC_CH_UA],
        ["sec-ch-ua-mobile", "?0"],
        ["sec-ch-ua-platform", '"Windows"'],
        *([["sec-ch-ua-arch", '"x86"'], ["sec-ch-ua-bitness", '"64"']] if reload else []),
        ["upgrade-insecure-requests", "1"],
        ["user-agent", CHROME_WIN_UA],
        ["accept", CHROME_NAVIGATION_ACCEPT],
        ["sec-fetch-site", "same-origin" if reload else "none"],
        ["sec-fetch-mode", "navigate"],
        ["sec-fetch-user", "?1"],
        ["sec-fetch-dest", "document"],
        *([["referer", "https://lab.example/"]] if reload else []),
        ["accept-encoding", "gzip, deflate, br, zstd"],
        ["accept-language", "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7"],
        ["cookie", cookie],
        *([["nunchi-nonce", "n_" + "0" * 32]] if reload else []),
        *([["if-none-match", '"5f2a"']] if reload else []),
        ["priority", "u=0, i"],
    ]  # fmt: skip
    return fields


def chrome_h2(*, fields: list[list[str]], ack_first: bool = False) -> dict[str, Any]:
    """Chrome's HTTP/2 preface as W3's h2cap.Preface records it. ``ack_first`` puts the SETTINGS
    acknowledgement before the request, as when the server's SETTINGS arrive first."""
    settings = {
        "ack": False,
        "settings": [
            {"id": 1, "value": 65536},
            {"id": 2, "value": 0},
            {"id": 4, "value": 6291456},
            {"id": 6, "value": 262144},
        ],
    }
    length = 120 + sum(len(name) + len(value) for name, value in fields) // 3
    frames = [
        {"type": 4, "flags": 0, "streamId": 0, "length": 24},
        {"type": 8, "flags": 0, "streamId": 0, "length": 4},
        *([{"type": 4, "flags": 1, "streamId": 0, "length": 0}] if ack_first else []),
        {"type": 1, "flags": 0x25, "streamId": 1, "length": length},
    ]
    return {
        "frames": frames,
        "settings": [settings, {"ack": True, "settings": []}] if ack_first else [settings],
        "windowUpdates": [{"streamId": 0, "increment": 15663105}],
        "priorities": [],
        "headers": {
            "streamId": 1,
            "endStream": True,
            "priority": {"streamId": 1, "exclusive": True, "dependsOn": 0, "weight": 255},
            "fields": [{"name": name, "value": value} for name, value in fields],
            "representations": [
                {"kind": "indexed" if index < 4 else "literal-incremental", "index": index}
                for index in range(len(fields))
            ],
            "pseudoHeaderOrder": [":method", ":authority", ":scheme", ":path"],
            "complete": True,
        },
        "trailingBytes": 0,
        "errors": [],
    }


def _ip_intel(
    *, ip: str, city: str, latitude: float, longitude: float, updated: str
) -> dict[str, Any]:
    """W3's lookup (ingest/ipintel): a configured list that does not hold the address gives
    false, a field without a configured source null."""
    return {
        "ip": ip,
        "ipVersion": 4,
        "prefix": "203.0.113.0/24",
        "asn": 64500,
        "asOrg": "Example Telecom",
        "asNetwork": "203.0.113.0/24",
        "asnType": None,
        "country": "KR",
        "city": city,
        "latitude": latitude,
        "longitude": longitude,
        "accuracyRadiusKm": 50,
        "tor": False,
        "vpn": None,
        "proxy": None,
        "hosting": False,
        "sources": [
            {
                "field": "asn",
                "name": "asn.mmdb",
                "format": "mmdb",
                "sha256": "ab" * 32 if updated < "2026-12" else "cd" * 32,
                "bytes": 8123456,
                "databaseType": "GeoLite2-ASN",
                "updatedAt": updated,
            }
        ],
    }


def resolver_network(
    network: str, address: str, country: str | None, *, asn: Any = 64501
) -> dict[str, Any]:
    """An entry of ``resolverNetworks``, the IP data of a resolver network on the
    ``net.dns.resolver`` record (approved for N8: docs/proposals/W5-contract.md §5)."""
    return {
        "network": network,
        "address": address,
        "asn": asn,
        "asOrg": "Example Telecom",
        "country": country,
    }


PROBE = "n-synthetic-first-k7d2x.r.lab.example"


def dns_query(
    seq: int,
    resolver: str = "198.51.100.53",
    *,
    instance: str = "ns1",
    probe: str = PROBE,
    ecs: str | None = None,
) -> dict[str, Any]:
    """A ``query`` record of W4's dns observations: the resolver asked ``instance`` for the probe
    name, in the letter case of 0x20 encoding; the evidence store numbered it ``seq`` among the
    nonce's dns observations of every instance."""
    options = []
    if ecs is not None:
        address, prefix = ecs.split("/")
        decoded = {"family": 1, "sourcePrefix": int(prefix), "scopePrefix": 0, "address": address}
        options.append({"code": 8, "size": 7, "ecs": decoded})
    return {
        "type": "query",
        "instance": instance,
        "seq": seq,
        "transport": "udp",
        "resolver": f"[{resolver}]:5353" if ":" in resolver else f"{resolver}:5353",
        "server": "198.51.100.20:53",
        "id": 4000 + seq,
        "opcode": 0,
        "flags": {"rd": False, "cd": False, "ad": False, "z": False},
        "qname": "".join(c.upper() if i % 2 else c for i, c in enumerate(probe)) + ".",
        "qtype": 1,
        "qclass": 1,
        "edns": {"version": 0, "udpSize": 1232, "do": False, "flagBits": 0, "options": options},
        "rcode": 0,
    }


def dns_refused(*, probe: str = PROBE) -> dict[str, Any]:
    """The ``refused`` record of W4's dns observations (#22 d0e4496), at most one per nonce: the
    store did not record a query of the probe, over a budget, from a ninth resolver network or
    because it failed. Its ``seq`` numbers a series of its own."""
    return {"seq": 1, "type": "refused", "instance": "ns1", "name": probe}


def dns_fetch(seq: int, *, instance: str = "ns1", probe: str = PROBE) -> dict[str, Any]:
    """The ``fetch`` record of W4's dns observations: the page loaded the probe resource."""
    return {
        "type": "fetch",
        "instance": instance,
        "seq": seq,
        "host": probe,
        "client": "203.0.113.7:51516",
        "method": "GET",
        "path": "/r.gif?t=m4q8z1",
        "proto": "HTTP/2.0",
        "tls": True,
        "userAgent": CHROME_WIN_UA,
    }


def server_records(*, visit: int = 1, **overrides: Mapping[str, Any]) -> list[dict[str, Any]]:
    """Synthetic server-side records (``network/signals.jsonl``) matching the Chrome profile, in
    W3's shape: per-connection signals carry their primary connection's fields, ``connId`` and
    ``connections`` (two connections here). ``visit=2`` is the same browser on a later visit:
    other connections, GREASE values, extension order, a resumed session, a longer route (TTL 113)
    with MSS clamping, a retransmitted SYN, the SETTINGS acknowledgement before the request, a
    reload with a cookie, referrer, cache validators and opted-in client hints, another address
    and city from a refreshed database. Every L1 hash must stay the same."""
    second = visit == 2
    ids = (
        ("c_k3w1z6p4f7q2m9x8", "c_r5h8j3k4b9t2v6n1")
        if second
        else ("c_4f7q2m9x8k3w1z6p", "c_9t2v6n1r5h8j3k4b")
    )
    if second:
        hello = chrome_clienthello(
            grease=(0xDADA, 0x0A0A, 0x6A6A, 0xBABA, 0x4A4A), rotate=5, ech=(42, 240), psk=True
        )
        hello_other = chrome_clienthello(
            grease=(0x7A7A, 0xEAEA, 0x9A9A, 0x3A3A, 0xCACA), rotate=11, ech=(9, 176), psk=True
        )
        syn, syn_other = (
            windows_syn(ttl=113, mss=1452, ip_id=0x1C07, seq=1029384756, syns=2),
            windows_syn(ttl=113, mss=1452, ip_id=0x1C0B, seq=3999122011),
        )
        fields = chrome_request(target="/?again", cookie="nunchi_sid=s2; theme=dark", reload=True)
        h2 = chrome_h2(fields=fields, ack_first=True)
        intel = _ip_intel(
            ip="203.0.113.84",
            city="Incheon",
            latitude=37.4563,
            longitude=126.7052,
            updated="2026-12-01T00:00:00Z",
        )
        ports, handshake, rtts = (52011, 52012), 61877, (31950, 33120)
    else:
        hello = chrome_clienthello()
        hello_other = chrome_clienthello(
            grease=(0x1A1A, 0xFAFA, 0x2A2A, 0x5A5A, 0x9A9A), rotate=3, ech=(201, 144)
        )
        syn, syn_other = windows_syn(), windows_syn(ip_id=0x5A2D, seq=774410213)
        fields = chrome_request()
        h2 = chrome_h2(fields=fields)
        intel = _ip_intel(
            ip="203.0.113.7",
            city="Seoul",
            latitude=37.5665,
            longitude=126.978,
            updated="2026-11-28T00:00:00Z",
        )
        ports, handshake, rtts = (51514, 51515), 51234, (23817, 24001)
    resumption = {
        "sessionIdLength": 32,
        "sessionTicketLength": 0,
        "pskIdentities": hello["pskIdentities"],
        "earlyData": False,
        "resumed": second,
        "tlsVersion": 772,
        "cipherSuite": 4865,
        "alpn": "h2",
    }
    headers = {
        "protocol": "h2",
        "method": "GET",
        "target": fields[3][1],
        "headers": fields,
        "lineEnding": None,
        "complete": True,
    }

    def rtt(us: int) -> dict[str, Any]:
        info = {
            "source": "tcp_info", "state": 1, "rttUs": us, "rttVarUs": us // 6,
            "minRttUs": us - 2100, "sndMss": 1448, "advMss": 1460, "pmtu": 1500, "options": 7,
            "retransmits": 0,
        }  # fmt: skip
        return {"tcpInfo": [info], "handshakeUs": handshake}

    script_request = chrome_request(target="/s.js")
    nonce = "n_synthetic_second" if second else "n_synthetic_first"
    raws: dict[str, dict[str, Any]] = {
        "net.ip.intel": _per_connection(intel, intel, ids),
        "net.tcp.syn": _per_connection(syn, syn_other, ids),
        "net.tls.clienthello": _per_connection(hello, hello_other, ids),
        "net.tls.resumption": _per_connection(resumption, {**resumption, "resumed": True}, ids),
        "net.http2.frames": _per_connection(h2, chrome_h2(fields=script_request), ids),
        "net.http.headers": _per_connection(headers, {**headers, "target": "/s.js"}, ids),
        "net.rtt": _per_connection(rtt(rtts[0]), rtt(rtts[1]), ids),
        "storage.session-correlation": {
            "connections": [
                {
                    "connId": conn,
                    "transport": "tcp",
                    "listener": "https",
                    "local": "198.51.100.10:443",
                    "remote": f"{intel['ip']}:{port}",
                    "acceptedAt": f"2026-11-30T09:0{index}:00.{port % 1000:03d}Z",
                    "sessions": ["s_synthetic"],
                }
                for index, (conn, port) in enumerate(zip(ids, ports, strict=True))
            ],
            "nonces": [nonce],
        },
        "net.dns.resolver": {
            # W4's dns observations: the visitor's resolver asks ns1 (letter case varied, 0x20),
            # then the page fetches the probe resource; the store numbers the nonce's records (seq).
            "observations": [
                {
                    "type": "query",
                    "instance": "ns1",
                    "seq": 1,
                    "transport": "udp",
                    "resolver": "198.51.100.53:41022" if second else "198.51.100.53:39811",
                    "server": "198.51.100.20:53",
                    "id": 40211 if second else 7719,
                    "opcode": 0,
                    "flags": {"rd": False, "cd": False, "ad": False, "z": False},
                    "qname": nonce.replace("_", "-").upper() + "-k7d2x.r.LAB.example.",
                    "qtype": 1,
                    "qclass": 1,
                    "edns": None,
                    "rcode": 0,
                },
                {
                    "type": "fetch",
                    "instance": "ns1",
                    "seq": 2,
                    "host": nonce.replace("_", "-") + "-k7d2x.r.lab.example",
                    "client": f"{intel['ip']}:{ports[0]}",
                    "method": "GET",
                    "path": "/r.gif?t=m4q8z1",
                    "proto": "HTTP/2.0",
                    "tls": True,
                    "userAgent": CHROME_WIN_UA,
                },
            ]
        },
        "css.nojs-probes": {
            "catalog": "nunchi-css",
            "version": 1,
            "loads": [
                {
                    "type": kind,
                    "catalog": "nunchi-css",
                    "version": 1,
                    "path": f"/api/cp/{nonce}/1/" + ("s.css" if bit is None else f"h/{bit}"),
                    "client": f"{intel['ip']}:{ports[0]}",
                    "proto": "HTTP/2.0",
                    "headers": {"accept": "text/css,*/*;q=0.1", "user-agent": CHROME_WIN_UA},
                    **({} if bit is None else {"bit": bit}),
                }
                for kind, bit in (
                    [("stylesheet", None), ("hit", 7), ("hit", 2), ("hit", 7)]
                    if second
                    else [("stylesheet", None), ("hit", 2), ("hit", 7)]
                )
            ],
        },
    }  # fmt: skip
    for key, override in overrides.items():
        signal_id = key.replace("_", ".")
        raws[signal_id] = {**raws.get(signal_id, {}), **override}
    return [signal(signal_id, raw, ctx="server") for signal_id, raw in raws.items()]


NETWORK_VALUES = {
    "ja4": "t13d1516h2_8daaf6152771_e5627efa2ab1",
    "akamaiH2": "1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p",
    "p0f": "4:116+12:0:1460:mss*44,8:mss,nop,ws,nop,nop,sok:df,id+:0",
    # JA4+ outputs, present only where the optional JA4+ adapters are enabled
    "ja4t": "64240_2-1-3-1-1-4_1460_8",
    "ja4h": "ge20nr15koKR_a1b2c3d4e5f6_000000000000_000000000000",
}


def evidence(records: Iterable[Mapping[str, Any]], **kwargs: Any) -> Evidence:
    return Evidence(
        session_id=kwargs.pop("session_id", "s_synthetic"),
        signals=tuple(SignalResult.from_dict(dict(r)) for r in records),
        **kwargs,
    )


def write_bundle(
    root: Path,
    client: Iterable[Mapping[str, Any]],
    *,
    server: Iterable[Mapping[str, Any]] = (),
    network: Mapping[str, Any] | None = None,
    session_id: str = "s_synthetic",
    envelopes: Iterable[Mapping[str, Any]] = (),
    dropped: Mapping[str, int] | None = None,
    css_probes: Iterable[Mapping[str, Any]] = (),
    blobs: Mapping[str, bytes] | None = None,
) -> Path:
    """Write a synthetic bundle directory (manifest, client and optional server records).
    ``blobs`` writes each value to ``client/blobs/<sha256>.<ext>`` with role ``client-blob``, the
    extension taken from its key (``"pcm.bin"``, ``"text.png"``).
    ``dropped`` writes ``network/dropped.json`` with those counts by observation kind, and
    ``css_probes`` writes those observations to ``network/css-probes.jsonl``.

    ``envelopes`` are payload envelopes in segment order, written to
    ``client/payloads/<payloadId>.json`` and listed as manifest segments.
    """
    root.mkdir(parents=True, exist_ok=True)
    files: list[tuple[str, bytes, str, str]] = []

    def put(path: str, data: bytes, media_type: str, role: str) -> None:
        target = root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        files.append((path, data, media_type, role))

    def jsonl(records: Iterable[Mapping[str, Any]]) -> bytes:
        return b"".join(json.dumps(r, ensure_ascii=False).encode("utf-8") + b"\n" for r in records)

    put("client/signals.jsonl", jsonl(client), "application/x-ndjson", "client-raw")
    for name, data in sorted((blobs or {}).items()):
        ext = name.rpartition(".")[2]
        media_type = "image/png" if ext == "png" else "application/octet-stream"
        put(f"client/blobs/{sha256_hex(data)}.{ext}", data, media_type, "client-blob")
    server = list(server)
    if server:
        put("network/signals.jsonl", jsonl(server), "application/x-ndjson", "network-raw")
    if network is not None:
        document = {"algorithms": {}, "derivedVersion": 1, "values": dict(network)}
        put(
            "derived/network.json",
            canonical_bytes(document) + b"\n",
            "application/json",
            "derived-cache",
        )
    if dropped is not None:
        put(
            "network/dropped.json",
            canonical_bytes({"observations": dict(dropped)}) + b"\n",
            "application/json",
            "network-raw",
        )
    css_probes = list(css_probes)
    if css_probes:
        put("network/css-probes.jsonl", jsonl(css_probes), "application/x-ndjson", "network-raw")
    envelopes = list(envelopes)
    for envelope in envelopes:
        put(
            f"client/payloads/{envelope['payloadId']}.json",
            canonical_bytes(envelope) + b"\n",
            "application/json",
            "client-raw",
        )
    manifest = {
        "bundleVersion": 1,
        "sessionId": session_id,
        "createdAt": "2026-12-02T09:15:01.000Z",
        "consentLevel": "T1",
        "origin": "synthetic",
        "sdk": {"version": "0.0.0", "buildHash": "test"},
        "server": {"version": "0.0.0", "buildHash": "test"},
        "registryVersion": "0.2.0",
        "algorithms": {},
        "collectors": [{"id": "env.navigator", "version": 1}],
        "segments": [
            {
                "payloadId": envelope["payloadId"],
                "mode": envelope.get("mode", "full"),
                "receivedAt": envelope.get("startedAt", "2026-12-02T09:15:00.000Z"),
            }
            for envelope in envelopes
        ],
        "files": [
            {
                "path": path,
                "sha256": sha256_hex(data),
                "mediaType": media_type,
                "bytes": len(data),
                "role": role,
            }
            for path, data, media_type, role in files
        ],
        "merkleRoot": "0" * 64,
    }
    (root / "manifest.json").write_bytes(json.dumps(manifest, indent=2).encode("utf-8") + b"\n")
    return root


def consistent_client_raws() -> dict[str, dict[str, Any]]:
    """Client raw values of the Chrome on Windows profile for every rule input, all consistent,
    in the shapes the W1 and W2 collectors produce."""
    raws: dict[str, dict[str, Any]] = chrome_windows_raws()
    raws.update(
        {
            "render.webgpu": {
                "preferredCanvasFormat": "bgra8unorm",
                "wgslLanguageFeatures": [],
                "powerPreferenceProbed": True,
                "adapters": [
                    {
                        "request": "default",
                        "info": {
                            "vendor": "nvidia",
                            "architecture": "ampere",
                            "device": "",
                            "description": "",
                            "subgroupMinSize": 32,
                            "subgroupMaxSize": 32,
                            "isFallbackAdapter": False,
                        },
                        "features": ["texture-compression-bc"],
                        "limits": {"maxTextureDimension2D": 16384},
                        "error": None,
                    }
                ],
                "computeBits": None,
                "computeError": None,
            },
            "render.fonts": fonts_raw(
                installed=["Arial", "Segoe UI", "Malgun Gothic"],
                probed=["Arial", "Segoe UI", "Malgun Gothic", "Apple SD Gothic Neo", "Menlo"],
            ),
            "engine.es-features": {
                "present": [
                    "Array.prototype.at",
                    "Array.prototype.findLast",
                    "Object.groupBy",
                    "Object.hasOwn",
                    "Promise.try",
                    "Promise.withResolvers",
                    "RegExp.escape",
                    "Set.prototype.union",
                    "structuredClone",
                    "Array.prototype.toSorted",
                    "Array.fromAsync",
                    "Iterator.prototype.map",
                    "Float16Array",
                ]
            },
            "audio.speech-voices": {
                "voices": [
                    {
                        "name": "Microsoft Heami - Korean (Korean)",
                        "lang": "ko-KR",
                        "localService": True,
                        "default": True,
                        "voiceURI": "Microsoft Heami - Korean (Korean)",
                    },
                    {
                        "name": "Google Korean",
                        "lang": "ko-KR",
                        "localService": False,
                        "default": False,
                        "voiceURI": "Google Korean",
                    },
                ],
                "voicesChangedFired": False,
                "waitedMs": 0,
            },
            "audio.codecs": {
                "canPlayType": {'audio/mp4; codecs="mp4a.40.2"': "probably", "audio/ogg": "maybe"},
                "mediaSource": {'audio/mp4; codecs="mp4a.40.2"': True},
                "managedMediaSource": None,
                "decodingInfo": None,
            },
            "media.ice": {
                "iceServers": ["stun:stun.lab.example:3478"],
                "candidates": [
                    {"type": "host", "address": "4f1c0c2e.local", "port": 50000, "protocol": "udp"},
                    {"type": "srflx", "address": "203.0.113.7", "port": 61000, "protocol": "udp"},
                ],
                "endOfCandidates": 1,
                "gatheringComplete": True,
                "gatheringMs": 41.0,
                "iceGatheringState": "complete",
            },
            "engine.context-consistency": snapshot("[object Window]"),
            "ext.automation": {
                "webdriver": False,
                "webdriverDefinition": "prototype",
                "globalMarkers": [],
                "documentMarkers": [],
                "notificationPermission": "default",
                "notificationQueryState": "prompt",
                "chromeKeys": ["app", "csi", "loadTimes", "runtime"],
                "pluginsLength": 5,
                "mimeTypesLength": 2,
                "headlessToken": False,
            },
            "engine.lie-detection": {
                "members": [
                    {
                        "member": "get:Navigator.prototype.userAgent",
                        "present": True,
                        "native": True,
                        "name": "get userAgent",
                        "length": 0,
                        "hasPrototype": False,
                        "shadowedOnInstance": False,
                        "foreignReceiver": "TypeError",
                        "stackNamesExtension": False,
                    }
                ],
                "toStringNative": True,
                "cleanFrameMismatches": [],
                "cleanFrameError": None,
            },
            "behavior.page-activity": {
                "firstInteractionMs": 812.3,
                "firstInteractionType": "pointerdown",
                "focusChanges": [],
                "visibilityChanges": [],
                "eventCounts": {
                    "pointerdown": {"trusted": 2, "untrusted": 0},
                    "keydown": {"trusted": 5, "untrusted": 0},
                },
            },
            "behavior.pointer-dynamics": {
                "columns": ["t", "type", "x", "y", "pointerType", "trusted"],
                "rows": 40,
                "dropped": 0,
                "events": "e" * 64,
                "byType": {"pointermove": 38, "pointerdown": 2},
                "byPointerKind": {"mouse": 40},
                "untrusted": 0,
            },
            "css.media-queries": {
                "matches": {
                    "(prefers-color-scheme: light)": True,
                    "(prefers-color-scheme: dark)": False,
                    "(pointer: none)": False,
                    "(pointer: coarse)": False,
                    "(pointer: fine)": True,
                    "(hover: hover)": True,
                    "(hover: none)": False,
                    "(update: fast)": None,
                    "(min-monochrome: 0)": False,
                },
                "unparsed": [],
                "colorBits": 8,
                "monochrome": None,
                "resolutionDppx": 1,
            },
        }
    )
    return raws


def snapshot(scope: str, **overrides: Any) -> dict[str, Any]:
    """engine.context-consistency raw of one execution context (W1 shape)."""
    raw: dict[str, Any] = {
        "globalScope": scope,
        "userAgent": CHROME_WIN_UA,
        "appVersion": CHROME_WIN_UA.removeprefix("Mozilla/"),
        "platform": "Win32",
        "language": "ko-KR",
        "languages": ["ko-KR", "ko", "en-US", "en"],
        "hardwareConcurrency": 8,
        "deviceMemory": 8,
        "webdriver": False,
        "uaBrands": ["Google Chrome/143", "Chromium/143", "Not A(Brand/24"],
        "uaPlatform": "Windows",
        "uaMobile": False,
        "timeZone": "Asia/Seoul",
        "locale": "ko-KR",
        "timezoneOffset": -540,
        "webgl": None,
        "webglError": None,
    }
    raw.update(overrides)
    return raw


def consistent_server_raws() -> dict[str, dict[str, Any]]:
    raws = {record["id"]: record["raw"] for record in server_records()}
    # W3's record of the primary connection's request: headers as [name, value] pairs in wire
    # order, names as received.
    raws["net.http.headers"] = {
        "protocol": "HTTP/1.1",
        "method": "GET",
        "target": "/",
        "headers": [
            ["Host", "lab.example"],
            ["User-Agent", CHROME_WIN_UA],
            ["Accept-Language", "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7"],
        ],
        "lineEnding": "crlf",
        "complete": True,
    }
    # The IP data of the resolver's network on the record (resolverNetworks, approved for N8:
    # docs/proposals/W5-contract.md §5).
    raws["net.dns.resolver"]["resolverNetworks"] = [
        resolver_network("198.51.100.0/24", "198.51.100.53", "KR")
    ]
    return raws


LIGHT_FINE_POINTER = {
    "media.prefers-color-scheme.light": True,
    "media.prefers-color-scheme.dark": False,
    "media.pointer.fine": True,
    "media.pointer.coarse": False,
}


def css_bits(values: Mapping[str, bool] | None = None, **overrides: Any) -> dict[str, Any]:
    """W4's decoded CSS probe loads (``cssBits`` in derived/network.json, css-probe-bits-v1):
    ``values`` maps probe ids of catalog nunchi-css v1 to their condition. ``bits`` holds one
    character per catalog bit; this fixture shortens it."""
    decoded: dict[str, Any] = {
        "algo": "css-probe-bits-v1",
        "catalog": "nunchi-css",
        "version": 1,
        "bits": "1101",
        "loaded": 3,
        "controlsLoaded": True,
        "canaryHits": [],
        "allBits": False,
        "preload": False,
        "values": dict(LIGHT_FINE_POINTER if values is None else values),
    }
    decoded.update(overrides)
    return decoded


CSS_PROBE_VECTORS = Path(__file__).resolve().parent / "vectors" / "nunchi-css.v1.vectors.json"
"""W4's decode vectors of catalog nunchi-css v1, copied unchanged from ``CSS_PROBE_ORIGINAL``."""

CSS_PROBE_ORIGINAL = (
    Path(__file__).resolve().parents[2]
    / "packages"
    / "css-probes"
    / "generated"
    / CSS_PROBE_VECTORS.name
)
"""The vectors W4's generator writes, in a checkout of the whole repository."""


def css_probe_vector(name: str) -> dict[str, Any]:
    """The decoded ``cssBits`` of one of W4's decode vectors."""
    document = json.loads(CSS_PROBE_VECTORS.read_text(encoding="utf-8"))
    (vector,) = (item for item in document["vectors"] if item["name"] == name)
    return dict(vector["result"])


CONSISTENT_NETWORK: dict[str, Any] = {**NETWORK_VALUES, "cssBits": css_bits()}


def consistent_session(
    client: Mapping[str, Mapping[str, Any]] | None = None,
    server: Mapping[str, Mapping[str, Any]] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Client and server records of the consistent profile; overrides replace raw fields."""
    client_raws = consistent_client_raws()
    server_raws = consistent_server_raws()
    for raws, overrides in ((client_raws, client), (server_raws, server)):
        for signal_id, override in (overrides or {}).items():
            raws[signal_id] = {**raws.get(signal_id, {}), **override}
    client_records = [
        signal(signal_id, raw, runs=2, stable=True)
        if signal_id in REPEATED
        else signal(signal_id, raw)
        for signal_id, raw in client_raws.items()
    ]
    # The context snapshot also runs in a dedicated worker (W1 runs it in several contexts).
    client_records.append(
        signal(
            "engine.context-consistency",
            snapshot("[object DedicatedWorkerGlobalScope]"),
            ctx="worker",
        )
    )
    server_records_ = [
        signal(signal_id, raw, ctx="server") for signal_id, raw in server_raws.items()
    ]
    return client_records, server_records_


PAGE_NONCE = "n_synthetic_page"

CSS_PAGE: dict[str, Any] = {
    "record_nonces": {("css.media-queries", "window"): PAGE_NONCE},
    "css_hits": {PAGE_NONCE: frozenset({("nunchi-css", 1, 0)})},
}
"""``Evidence`` arguments of a session whose media queries and CSS probe loads are one page's:
bit 0 of the catalog is ``control.background``."""


def page_payload(
    payload_id: str, nonce: str, records: Iterable[Mapping[str, Any]], **fields: Any
) -> dict[str, Any]:
    """A payload as ``client/payloads/<payloadId>.json`` stores it, its signals included."""
    examples = Path(__file__).resolve().parents[2] / "schemas" / "examples"
    payload = json.loads((examples / "collect-payload.example.json").read_text(encoding="utf-8"))
    payload.update(payloadId=payload_id, nonce=nonce, mode="full", skipped=[])
    return {**payload, "signals": list(records), **fields}


def css_probe(nonce: str, bit: int = 0, **data: Any) -> dict[str, Any]:
    """A line of ``network/css-probes.jsonl``: the page of ``nonce`` requested the URL of
    ``bit``."""
    load = {"type": "hit", "instance": "ns1", "catalog": "nunchi-css", "version": 1, "bit": bit}
    return {
        "kind": "css-probes",
        "signal": "css.nojs-probes",
        "at": "2026-12-02T09:15:00.200Z",
        "nonce": nonce,
        "data": {**load, "path": "/", "client": "203.0.113.7:51516", "headers": {}, **data},
    }


SESSION_BODY_BYTES = 16 * 2**20
"""What a session's payload bodies hold together at most (collect-payload.md, "Limits"), counted
at their canonical size, which is the larger for every payload here."""


def bundle_at_collect_limits(root: Path) -> tuple[Path, str]:
    """A bundle of one session at the collect limits: its one payload's canonical body is exactly
    16 MiB because ``navigator.userAgent`` is padded with commas, and network records and
    ``derived/network.json`` come with it. Returns the bundle and that user agent."""
    examples = Path(__file__).resolve().parents[2] / "schemas" / "examples"
    payload = json.loads((examples / "collect-payload.example.json").read_text(encoding="utf-8"))
    payload.update(payloadId="p_limits", mode="full", skipped=[], signals=chrome_windows_session())
    room = SESSION_BODY_BYTES - len(canonical_bytes(payload))
    agent = CHROME_WIN_UA + " " + "," * (room - 1)
    payload["signals"] = chrome_windows_session({"env.navigator": {"userAgent": agent}})
    assert len(canonical_bytes(payload)) == SESSION_BODY_BYTES
    bundle = write_bundle(
        root,
        payload["signals"],
        server=server_records(),
        network={"ja4": "t13d1516h2_x_y"},
        envelopes=[payload],
    )
    return bundle, agent


def per_visit_raws(visit: int = 0) -> dict[str, dict[str, Any]]:
    """Raw values of the signals that derive-v3 normalizes for issue #84, as one browser sends them
    at its visit number ``visit``: lists in another order and other counts, times, samples and ids
    at each visit, the rest the same."""
    turn = 1 - 2 * (visit % 2)  # 1 or -1: the order of a list at this visit
    session = 4611686018427387904 + 7919 * visit
    ufrag, pwd, cname = f"Vq{visit:02}", f"Pw{visit:022}", f"{{c{visit:035}}}"
    fingerprint = ":".join([f"{(visit * 37) % 256:02X}"] * 32)
    sdp = (
        f"v=0\r\no=- {session} 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0 1\r\n"
        "a=extmap-allow-mixed\r\na=msid-semantic: WMS\r\n"
        "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9 0 8\r\nc=IN IP4 0.0.0.0\r\n"
        "a=rtcp:9 IN IP4 0.0.0.0\r\n"
        f"a=ice-ufrag:{ufrag}\r\na=ice-pwd:{pwd}\r\na=ice-options:trickle\r\n"
        f"a=fingerprint:sha-256 {fingerprint}\r\na=setup:actpass\r\na=mid:0\r\n"
        "a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level\r\na=recvonly\r\n"
        f"a=ssrc:{session % 4294967296} cname:{cname}\r\na=rtcp-mux\r\n"
        "a=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=1\r\n"
        "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\n"
        f"a=ice-ufrag:{ufrag}\r\na=ice-pwd:{pwd}\r\na=ice-options:trickle\r\n"
        f"a=fingerprint:sha-256 {fingerprint}\r\na=setup:actpass\r\na=mid:1\r\n"
        "a=sctp-port:5000\r\na=max-message-size:262144\r\n"
    )
    return {
        "env.api-surface": {
            "globalInterfaces": ["Window", "Lock", "Event", "GPU", "AbortSignal"][::turn],
            "navigatorPrototype": ["userAgent", "language", "hardwareConcurrency"][::turn],
            "elementPrototype": ["id", "after", "attachShadow"],
            "htmlElementPrototype": ["title", "hidden", "popover"],
            "documentPrototype": ["body", "URL", "startViewTransition"],
            "cssProperties": ["accent-color", "align-content", "color", "zoom"][::turn],
            "probes": {"in:window.safari": False, "in:window.TouchEvent": True},
        },
        "render.webgpu": {
            "preferredCanvasFormat": "bgra8unorm",
            "wgslLanguageFeatures": ["readonly_and_readwrite_storage_textures", "packed_4x8"][
                ::turn
            ],
            "powerPreferenceProbed": False,
            "adapters": [
                {
                    "request": "default",
                    "info": {
                        "vendor": "nvidia",
                        "architecture": "ampere",
                        "device": "",
                        "description": "",
                        "subgroupMinSize": 32,
                        "subgroupMaxSize": 32,
                    },
                    "isFallbackAdapter": False,
                    "features": ["texture-compression-bc", "timestamp-query", "shader-f16"][::turn],
                    "limits": {"maxTextureDimension2D": 16384, "maxBindGroups": 4},
                    "error": None,
                }
            ],
            "computeBits": [1065353216, 0],
            "computeError": None,
        },
        "engine.timers": {
            "steps": [0.10000000149011612, 0.09999999962747097, 0.2][: 2 + visit % 2],
            "minStepMs": (0.10000000149011612, 0.09999999962747097)[visit % 2],
            "crossOriginIsolated": False,
            "sharedArrayBuffer": False,
            "timeOrigin": 1796973467790.1 + 86400000 * visit,
            "clockOffsetMs": -0.3 + 0.1 * visit,
            "frameIntervalsMs": [16.7, 16.6, 16.8 + visit],
        },
        "media.sdp": {
            "offers": [{"name": "datachannel-av", "sdp": sdp, "error": None}],
            "certificates": [
                {
                    "label": "ECDSA-P256",
                    "supported": True,
                    "error": None,
                    "fingerprintAlgorithms": ["sha-256"],
                },
                {
                    "label": "RSASSA-PKCS1-v1_5-1024",
                    "supported": False,
                    "error": {"name": "NotSupportedError", "message": f"Visit {visit}"},
                    "fingerprintAlgorithms": None,
                },
            ],
        },
        "env.storage": {
            "apis": {
                "localStorage": "present",
                "sessionStorage": "present",
                "indexedDB": "present",
            },
            "quota": 296630877388 + 2157 * visit,
            "quotaError": None,
            "usage": 2157 * visit,
            "persisted": False,
            "cookieEnabled": True,
            "available": {"caches": True, "storageBuckets": True},
        },
        "hw.device-list": {
            "mediaDevices": [
                {
                    "kind": "audioinput",
                    "label": "Default - Microphone (Realtek(R) Audio)",
                    "deviceId": "default",
                    "groupId": f"{visit:064x}",
                },
                {
                    "kind": "videoinput",
                    "label": "Integrated Camera (04f2:b6dd)",
                    "deviceId": f"{visit + 1:064x}",
                    "groupId": f"{visit + 2:064x}",
                },
            ],
            "usb": [],
            "hid": [{"vendorId": 1133, "productId": 49970, "productName": "USB Receiver"}],
            "serial": [],
            "bluetooth": [{"id": f"aB{visit}cD==", "name": "Buds"}],
            "midi": {
                "inputs": [],
                "outputs": [
                    {"id": f"o{visit}", "name": "Synth", "manufacturer": None, "version": None}
                ],
            },
            "errors": {},
        },
        "hw.generic-sensors": {
            "sensors": [
                {
                    "sensor": "Accelerometer",
                    "present": True,
                    "policyAllowed": True,
                    "observedHz": 59.8 + visit,
                    "error": None,
                },
                {
                    "sensor": "Gyroscope",
                    "present": True,
                    "policyAllowed": True,
                    "observedHz": None,
                    # The error event came within the 300 ms at one visit and after it at the next.
                    "error": {"name": "NotReadableError", "message": "busy"} if visit % 2 else None,
                },
                {
                    "sensor": "Magnetometer",
                    "present": False,
                    "policyAllowed": None,
                    "observedHz": None,
                    "error": None,
                },
            ]
        },
        "hw.motion-sensors": {
            "permissionRequired": False,
            "policyAllowed": True,
            "sampled": True,
            "motionColumns": ["t", "ax", "ay", "az"],
            "motionSamples": 88 + visit,
            "motion": f"{visit:064}",
            "orientationColumns": ["t", "alpha", "beta", "gamma", "absolute"],
            "orientationSamples": 40 - visit,
            "orientation": None,
        },
    }


def generic_per_visit_raws(visit: int = 0) -> dict[str, dict[str, Any]]:
    """``audio.live.fft`` and ``hw.pointer`` as one browser sends them at visit ``visit``. derive-v3
    leaves them to the generic normalizer and the worker leaves them out (``PER_VISIT``)."""
    return {
        "hw.pointer": {
            "maxTouchPoints": 10,
            "pointerKinds": {"touch": 12 + 3 * visit},
            "pressureValues": [0.5, 0.25 * (1 + visit % 3)],
            "contactWidths": [23.0 + visit],
            "contactHeights": [23.0],
            "tiltSeen": bool(visit % 2),
            "coalescedIntervalsMs": [8.3, 8.4 + visit],
        },
        "audio.live.fft": {
            "timedOut": False,
            "binsSha256": f"{visit:064x}",
            "binCount": 1024,
            "finiteBinSum": -91234.5 - visit,
            "nonFiniteBins": visit % 2,
            "sampleRate": 48000,
            "baseLatency": 0.01,
            "outputLatency": 0.04 + 0.01 * visit,
            "stateAtCreate": ("running", "suspended")[visit % 2],
            "stateAtRead": "running",
            "firstCallbackMs": 91.5 + visit,
            "stateAfterClose": "closed",
        },
    }
