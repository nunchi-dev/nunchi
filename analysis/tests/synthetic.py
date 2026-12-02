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


def chrome_windows_session(**raw_overrides: Mapping[str, Any]) -> list[dict[str, Any]]:
    """A minimal T1 session of a synthetic Chrome on Windows lab profile."""
    raws: dict[str, Any] = {
        "env.navigator": navigator_raw(),
        "env.hardware": {"hardwareConcurrency": 8, "deviceMemory": 8, "maxTouchPoints": 0},
        "env.screen": screen_raw(),
        "env.intl": {"timeZone": "Asia/Seoul", "locale": "ko-KR", "calendar": "gregory"},
        "audio.offline.compressor": audio_raw(),
    }
    for signal_id, override in raw_overrides.items():
        key = signal_id.replace("_", ".")
        raws[key] = {**raws.get(key, {}), **override}
    records = [signal(signal_id, raw) for signal_id, raw in raws.items()]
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
) -> Path:
    """Write a synthetic bundle directory (manifest, client and optional server records)."""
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
    (root / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return root
