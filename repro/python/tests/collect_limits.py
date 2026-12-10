"""Writes repro/fixtures/payload-size-16mib.json.gz: a session at the collect limits whose cited
value is as large as those limits allow (docs/specs/collect-payload.md, "Limits", and
docs/specs/evidence-bundle.md, "Limits on bundle files"; PR #49).

The session is one payload whose body is exactly 16 MiB: the most a decompressed request body may
hold, and the most the payloads of one session may hold together, so the session has no room for
another payload. Nearly all of the body is the ``userAgent`` of ``env.navigator``, a value that
rules cite (``env.navigator/userAgent``). Every document built from the session must stay within
the bundle file limits: an analysis embeds the user agent only in the digest form
``{"$digest": ..., "bytes": n}``, as it is far over 4 KiB, and one analysis totals at most 32 MiB.

The file is the request body gzip-compressed, as the SDK sends it. The body is the payload's
canonical JSON with no line feed: the SDK writes numbers in their shortest form, so the body is its
own canonical form and both sizes that ingest counts are 16 MiB. Compressed, it is far under the
4 MiB a compressed request body may hold. Ingest stores the body with a line feed added.

Run ``uv run python tests/collect_limits.py`` in repro/python to regenerate the file.
"""

from __future__ import annotations

import gzip
import hashlib
import sys
from pathlib import Path
from typing import Any

import payload_depth
from payload_depth import USER_AGENT

from nunchi_repro.assemble import MAX_BODY_BYTES
from nunchi_repro.canonical import canonical_bytes

VECTOR = Path(__file__).resolve().parents[2] / "fixtures" / "payload-size-16mib.json.gz"
MAX_COMPRESSED_BODY_BYTES = 4 * 1024 * 1024  # docs/specs/collect-payload.md, "Limits"
PAYLOAD_ID = "00000000-0000-4000-8000-000016777216"


def payload(size: int = MAX_BODY_BYTES) -> dict[str, Any]:
    """The pinned Chromium's ``env.navigator`` payload, ``size`` bytes in canonical form: its
    ``userAgent`` takes all that the rest of the payload leaves."""
    vector = payload_depth.payload()
    vector["payloadId"] = PAYLOAD_ID
    vector["envDigest"] = hashlib.sha256(b"nunchi collect limits vector").hexdigest()
    raw = vector["signals"][0]["raw"]
    raw["languages"] = ["en-US"]
    raw["userAgent"] = ""
    room = size - len(canonical_bytes(vector))
    if room < 0:
        raise ValueError(f"a payload of {size} bytes has no room for a user agent")
    # The user agent over and over: ASCII that needs no escape, so that each character is one byte
    # of the canonical form, and repetitive, so that the body compresses far under 4 MiB.
    unit = USER_AGENT + " "
    raw["userAgent"] = (unit * (room // len(unit) + 1))[:room]
    return vector


def body() -> bytes:
    """The request body before compression: canonical JSON, with no line feed."""
    return canonical_bytes(payload())


def write() -> bool:
    """Writes the vector unless the file already holds this body; reports whether it wrote. The
    compressed bytes depend on the zlib build, so only a change of the body rewrites them."""
    data = body()
    if VECTOR.exists() and gzip.decompress(VECTOR.read_bytes()) == data:
        return False
    # mtime 0 and no file name: the gzip header records neither when nor where it was written.
    VECTOR.write_bytes(gzip.compress(data, compresslevel=9, mtime=0))
    return True


if __name__ == "__main__":
    wrote = write()
    sys.stdout.write(f"{'wrote' if wrote else 'unchanged'}: {VECTOR}\n")
