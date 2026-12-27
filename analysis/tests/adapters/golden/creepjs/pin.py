"""The pinned CreepJS files the reference runs and the variants are recorded from."""

from __future__ import annotations

import hashlib
import urllib.request
from pathlib import Path

COMMIT = "10aa6724cd33a1015db1574211890518cd04f0cc"
RAW = f"https://raw.githubusercontent.com/abrahamjuliot/creepjs/{COMMIT}/docs/"
# name: (SHA-256, content type the lab serves it with)
FILES = {
    "index.html": (
        "e59328901b58f9cd77776a282a9de8c01aa57e4ea36b3e94283050807ae28b59",
        "text/html; charset=utf-8",
    ),
    "creep.js": (
        "80f43f364bd973bc03cb5b82de033ce28b2bbb145cb04237632a46ef040a92be",
        "text/javascript",
    ),
    "style.min.css": (
        "6756a37800b6050c73d799a5099da121b3498d75ed01577d84f3e182e105cbd3",
        "text/css",
    ),
}


def load(source: Path | None) -> dict[str, bytes]:
    """The pinned files, from ``source`` (``docs/`` of a checkout) or from GitHub, checked."""
    files = {}
    for name, (digest, _) in FILES.items():
        if source is not None:
            body = (source / name).read_bytes()
        else:
            with urllib.request.urlopen(RAW + name, timeout=60) as response:
                body = response.read()
        if hashlib.sha256(body).hexdigest() != digest:
            raise SystemExit(f"{name}: SHA-256 mismatch")
        files[name] = body
    return files
