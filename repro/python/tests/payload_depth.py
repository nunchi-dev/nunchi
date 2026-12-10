"""Writes repro/fixtures/payload-depth-56.json: a collect payload nested exactly 56 levels deep,
the most that ingest accepts (docs/specs/collect-payload.md, PR #49).

Its deepest value sits in ``raw.languages`` of ``env.navigator``, a value that rules cite (R09)
and adapters copy. The bundle files that ingest writes from the payload nest at most 56 levels,
which leaves 8 of the 64 a bundle file may have for documents that embed the value: every derived
document built from this payload, and the visitor report, must stay within 64 levels and 64 MiB
(docs/specs/evidence-bundle.md, "Limits on bundle files").

Run ``uv run python tests/payload_depth.py`` in repro/python to regenerate the file.
"""

from __future__ import annotations

import hashlib
import sys
from pathlib import Path
from typing import Any

from nunchi_repro.assemble import MAX_PAYLOAD_DEPTH
from nunchi_repro.canonical import canonical_bytes

VECTOR = Path(__file__).resolve().parents[2] / "fixtures" / "payload-depth-56.json"
# The envelope, ``signals``, the signal result and ``raw`` hold ``languages`` four levels down.
ABOVE_LANGUAGES = 4
USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "HeadlessChrome/159.0.0.0 Safari/537.36"
)
PLUGINS = (
    "PDF Viewer",
    "Chrome PDF Viewer",
    "Chromium PDF Viewer",
    "Microsoft Edge PDF Viewer",
    "WebKit built-in PDF",
)
PDF = "Portable Document Format"
ABSENT = {"$js": "undefined"}  # a property that the browser does not have


def nested_languages(levels: int) -> list[Any]:
    """``["en-US", [[...["en-US"]...]]]``: a languages array that nests ``levels`` deep."""
    inner: list[Any] = ["en-US"]
    for _ in range(levels - 2):
        inner = [inner]
    return ["en-US", inner]


def payload(depth: int = MAX_PAYLOAD_DEPTH) -> dict[str, Any]:
    """A full payload with the pinned Chromium's ``env.navigator`` result, ``depth`` deep."""
    mime_types = [
        {"type": media_type, "suffixes": "pdf", "description": PDF}
        for media_type in ("application/pdf", "text/pdf")
    ]
    raw = {
        "appVersion": USER_AGENT.removeprefix("Mozilla/"),
        "browserLanguage": ABSENT,
        "cookieEnabled": True,
        "cpuClass": ABSENT,
        "doNotTrack": None,
        "globalPrivacyControl": None,
        "javaEnabled": False,
        "language": "en-US",
        "languages": nested_languages(depth - ABOVE_LANGUAGES),
        "mimeTypes": [entry["type"] for entry in mime_types],
        "onLine": False,
        "oscpu": ABSENT,
        "pdfViewerEnabled": True,
        "platform": "Linux x86_64",
        "plugins": [
            {
                "name": name,
                "filename": "internal-pdf-viewer",
                "description": PDF,
                "mimeTypes": mime_types,
            }
            for name in PLUGINS
        ],
        "product": "Gecko",
        "productSub": "20030107",
        "systemLanguage": ABSENT,
        "userAgent": USER_AGENT,
        "userLanguage": ABSENT,
        "vendor": "Google Inc.",
        "vendorSub": "",
        "webdriver": True,
    }
    return {
        "payloadVersion": 1,
        "sid": "lab_0123456789abcdef",
        "nonce": "n_0123456789abcdef",
        "payloadId": "00000000-0000-4000-8000-000000000056",
        "attempt": 1,
        "mode": "full",
        "envDigest": hashlib.sha256(b"nunchi payload depth vector").hexdigest(),
        "sdk": {"buildHash": "vector", "version": "0.0.0"},
        "registryVersion": "0.3.0",
        "consentLevel": "T1",
        "page": {"origin": "http://127.0.0.1:8765", "path": "/index.html"},
        "startedAt": "2026-12-03T00:00:00.000Z",
        "finishedAt": "2026-12-03T00:00:00.100Z",
        "signals": [
            {
                "id": "env.navigator",
                "v": 2,
                "ctx": "window",
                "ok": True,
                "err": None,
                "ms": 1.5,
                "raw": raw,
                "runs": 1,
            }
        ],
    }


def text() -> str:
    """The payload as ingest stores it: canonical JSON and a line feed."""
    return (canonical_bytes(payload()) + b"\n").decode("utf-8")


if __name__ == "__main__":
    VECTOR.write_text(text(), encoding="utf-8", newline="\n")
    sys.stdout.write(f"wrote {VECTOR}\n")
