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


def signal(
    signal_id: str,
    raw: Any = None,
    *,
    ctx: str = "window",
    v: int = 1,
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
        "v": v,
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


def navigator_raw(**overrides: Any) -> dict[str, Any]:
    raw: dict[str, Any] = {
        "userAgent": CHROME_WIN_UA,
        "appVersion": CHROME_WIN_UA.removeprefix("Mozilla/"),
        "platform": "Win32",
        "vendor": "Google Inc.",
        "vendorSub": "",
        "product": "Gecko",
        "productSub": "20030107",
        "oscpu": None,
        "language": "ko-KR",
        "languages": ["ko-KR", "ko", "en-US", "en"],
        "cookieEnabled": True,
        "doNotTrack": None,
        "globalPrivacyControl": None,
        "webdriver": False,
        "pdfViewerEnabled": True,
        "plugins": [
            "PDF Viewer",
            "Chrome PDF Viewer",
            "Chromium PDF Viewer",
            "Microsoft Edge PDF Viewer",
            "WebKit built-in PDF",
        ],
        "mimeTypes": ["application/pdf", "text/pdf"],
        "onLine": True,
    }
    raw.update(overrides)
    return raw


def screen_raw(**overrides: Any) -> dict[str, Any]:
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
    }
    raw.update(overrides)
    return raw


def audio_raw(**overrides: Any) -> dict[str, Any]:
    raw: dict[str, Any] = {
        "sumAbs": 124.04347527516074,
        "sampleRate": 44100,
        "length": 5000,
        "compressorReduction": -20.538286209106445,
    }
    raw.update(overrides)
    return raw


FIREFOX_WIN_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:145.0) Gecko/20100101 Firefox/145.0"
NVIDIA_ANGLE = (
    "ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 (0x00002484) Direct3D11 vs_5_0 ps_5_0, D3D11)"
)


def uach_raw(**overrides: Any) -> dict[str, Any]:
    raw: dict[str, Any] = {
        "brands": [
            {"brand": "Google Chrome", "version": "143"},
            {"brand": "Chromium", "version": "143"},
            {"brand": "Not A(Brand", "version": "24"},
        ],
        "mobile": False,
        "platform": "Windows",
        "architecture": "x86",
        "bitness": "64",
        "model": "",
        "platformVersion": "19.0.0",
        "fullVersionList": [
            {"brand": "Google Chrome", "version": "143.0.7499.40"},
            {"brand": "Chromium", "version": "143.0.7499.40"},
            {"brand": "Not A(Brand", "version": "24.0.0.0"},
        ],
        "wow64": False,
        "formFactors": ["Desktop"],
    }
    raw.update(overrides)
    return raw


def canvas_raw(**overrides: Any) -> dict[str, Any]:
    names = ["fpjs-text", "fpjs-geometry", "emoji", "hangul-cjk", "winding", "known-answer"]
    raw: dict[str, Any] = {
        "variants": [
            {
                "name": name,
                "width": 240,
                "height": 60,
                "pngSha256": sha256_hex(f"synthetic-png:{name}".encode()),
                "rgbaSha256": sha256_hex(f"synthetic-rgba:{name}".encode()),
                "winding": name == "winding",
            }
            for name in names
        ],
        "knownAnswerDeviation": 0,
        "crossSiteDiffers": False,
    }
    raw.update(overrides)
    return raw


def gl_context(**overrides: Any) -> dict[str, Any]:
    """One WebGL context as W2's render.webgl-params collector reports it (GlParamsRaw)."""
    gl: dict[str, Any] = {
        "contextAttributes": {"alpha": True, "antialias": True, "depth": True},
        "parameters": {
            "VENDOR": "WebKit",
            "RENDERER": "WebKit WebGL",
            "VERSION": "WebGL 1.0 (OpenGL ES 2.0 Chromium)",
            "MAX_TEXTURE_SIZE": 16384,
            "MAX_VIEWPORT_DIMS": [32767, 32767],
        },
        "unmaskedVendor": "Google Inc. (NVIDIA)",
        "unmaskedRenderer": NVIDIA_ANGLE,
        "debugRendererInfoQueried": True,
        "extensions": [
            "ANGLE_instanced_arrays",
            "EXT_blend_minmax",
            "EXT_color_buffer_half_float",
            "WEBGL_debug_renderer_info",
        ],
        "extensionConstants": {},
        "extensionParameters": {},
        "shaderPrecisions": {"VERTEX_SHADER.HIGH_FLOAT": [127, 127, 23]},
        "constantNames": ["ACTIVE_ATTRIBUTES", "ACTIVE_TEXTURE"],
    }
    gl.update(overrides)
    return gl


def webgl_raw(webgl2: dict[str, Any] | None = None, **gl_overrides: Any) -> dict[str, Any]:
    """render.webgl-params raw (W2 shape); keyword arguments change the ``webgl`` context."""
    return {"webgl": gl_context(**gl_overrides), "webgl2": webgl2, "majorPerformanceCaveat": False}


def firefox_webgl_raw(renderer: str = "NVIDIA GeForce GTX 980, or similar") -> dict[str, Any]:
    """Gecko does not query WEBGL_debug_renderer_info and reports the unmasked values as
    VENDOR and RENDERER."""
    parameters = {"VENDOR": "NVIDIA Corporation", "RENDERER": renderer, "VERSION": "WebGL 1.0"}
    return webgl_raw(
        unmaskedVendor=None,
        unmaskedRenderer=None,
        debugRendererInfoQueried=False,
        parameters=parameters,
    )


BASE_SIZES = [[384, 55], [365, 55], [384, 55]]  # monospace, sans-serif, serif


def fonts_raw(installed: list[str], probed: list[str]) -> dict[str, Any]:
    """render.fonts raw (W2 shape): installed families measure differently from the fallback."""
    fallback = [value for pair in BASE_SIZES for value in pair]
    sizes = [
        [value + 7 if family in installed else value for value in fallback] for family in probed
    ]
    return {
        "testString": "mmMwWLliI0O&1",
        "textSize": "48px",
        "baseFonts": ["monospace", "sans-serif", "serif"],
        "base": BASE_SIZES,
        "families": probed,
        "skippedFamilies": [],
        "sizes": sizes,
        "preferences": {"default": 132.5, "mono": 120.0},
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
        "engine.math": {"nanSignByte": 255, "results": {"tan(-1e300)": -1.4214488238747245}},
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


def server_records(**overrides: Mapping[str, Any]) -> list[dict[str, Any]]:
    """Synthetic server-side records (``network/signals.jsonl``) matching the Chrome profile."""
    raws: dict[str, dict[str, Any]] = {
        "net.ip.intel": {
            "ip": "203.0.113.7",
            "asn": 64500,
            "asnType": "isp",
            "country": "KR",
            "timeZone": "Asia/Seoul",
        },
        "net.tls.clienthello": {
            "recordVersion": 769,
            "handshakeVersion": 771,
            "cipherSuites": [0x3A3A, 4865, 4866, 4867, 49195, 49199],
            "extensions": [0x5A5A, 0, 23, 65281, 10, 11, 35, 16, 5, 13, 18, 51, 45, 43, 27, 17513],
            "supportedGroups": [0x8A8A, 4588, 29, 23, 24],
            "keyShareGroups": [0x8A8A, 4588, 29],
            "signatureAlgorithms": [1027, 2052, 1025, 1283, 2053, 1281, 2054, 1537],
            "supportedVersions": [0x2A2A, 772, 771],
            "alpn": ["h2", "http/1.1"],
            "ecPointFormats": [0],
            "sniPresent": True,
            "paddingLength": None,
        },
        "net.tcp.syn": {"ttl": 116, "mss": 1460, "windowSize": 64240, "windowScale": 8},
        "net.http.headers": {
            "headers": [
                ["host", "lab.example"],
                ["user-agent", CHROME_WIN_UA],
                ["accept-language", "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7"],
            ]
        },
        "net.http2.frames": {"pseudoHeaderOrder": [":method", ":authority", ":scheme", ":path"]},
    }
    for key, override in overrides.items():
        signal_id = key.replace("_", ".")
        raws[signal_id] = {**raws.get(signal_id, {}), **override}
    return [signal(signal_id, raw, ctx="server") for signal_id, raw in raws.items()]


NETWORK_VALUES = {
    "ja4": "t13d1516h2_8daaf6152771_e5627efa2ab1",
    "akamaiH2": "1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p",
    "p0f": "4:116+12:0:1460:mss*44,8:mss,sok,ts,nop,ws:df,id+:0",
    # JA4+ outputs, present only where the optional JA4+ adapters are enabled
    "ja4t": "64240_2-4-8-1-3_1460_8",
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
) -> Path:
    """Write a synthetic bundle directory (manifest, client and optional server records).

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
