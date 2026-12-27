"""Golden bundles pin the output of released suites byte for byte.

A golden directory is a complete synthetic evidence bundle with its ``derived/`` files. ``verify``
must reproduce them exactly. Suites are frozen once on ``main``, so these files never change for
an existing suite; a new suite gets new golden directories. To regenerate after an intentional
change on an unmerged suite, run ``NUNCHI_UPDATE_GOLDEN=1 uv run pytest tests/test_golden.py``.
"""

import os
import shutil
from pathlib import Path
from typing import Any

import pytest
from synthetic import (
    CHROME_SEC_CH_UA,
    CHROME_WIN_UA,
    CONSISTENT_NETWORK,
    FIREFOX_WIN_UA,
    NETWORK_VALUES,
    PAGE_NONCE,
    chrome_windows_session,
    consistent_session,
    css_probe,
    fonts_raw,
    generic_per_visit_raws,
    page_payload,
    per_visit_raws,
    resolver_network,
    server_records,
    signal,
    uach_raw,
    write_bundle,
)

from nunchi_analysis.canonical import sha256_hex
from nunchi_analysis.recompute import recompute, verify

GOLDEN = Path(__file__).resolve().parent / "golden"


def build_chrome_windows(root: Path) -> None:
    write_bundle(
        root,
        chrome_windows_session(),
        server=server_records(),
        network=NETWORK_VALUES,
        session_id="s_golden_chrome_windows",
    )


def build_digest_record(root: Path) -> None:
    """A server record kept as a digest only (#46), which derive-v1 hashes like any other."""
    entry = {"connId": "c_golden", "$digest": "5" * 64, "bytes": 20211}
    cut = signal("net.http.headers", {**entry, "connections": [entry]}, ctx="server")
    write_bundle(
        root,
        chrome_windows_session(),
        server=[*(r for r in server_records() if r["id"] != cut["id"]), cut],
        network=NETWORK_VALUES,
        session_id="s_golden_digest_record",
    )


def write_one_page(
    root: Path,
    client: list[dict[str, Any]],
    server: list[dict[str, Any]],
    session_id: str,
    blobs: dict[str, bytes] | None = None,
) -> None:
    """A bundle of one page: one payload, and the CSS probe loads its page requested."""
    write_bundle(
        root,
        client,
        server=server,
        network=CONSISTENT_NETWORK,
        session_id=session_id,
        envelopes=[page_payload("p_golden", PAGE_NONCE, client, sid=session_id)],
        css_probes=[css_probe(PAGE_NONCE)],
        blobs=blobs,
    )


def build_consistent(root: Path) -> None:
    client, server = consistent_session()
    write_one_page(root, client, server, "s_golden_consistent")


def build_spoofed(root: Path) -> None:
    """Windows Chrome claims on a stack that contradicts them in several places."""
    client, server = consistent_session(
        client={
            "env.navigator": {"platform": "MacIntel", "webdriver": True},
            "env.uach": {"highEntropy": dict(uach_raw()["highEntropy"], architecture="arm")},
            "render.fonts": fonts_raw(
                installed=["Arial", "Apple SD Gothic Neo"],
                probed=["Arial", "Segoe UI", "Malgun Gothic", "Apple SD Gothic Neo", "Menlo"],
            ),
        },
        server={
            "net.tls.clienthello": {"cipherSuites": [4865, 4866], "extensions": [0, 10, 11]},
            "net.tcp.syn": {"ttl": 54, "mss": 1360},
            "net.ip.intel": {"asnType": "hosting", "hosting": True, "country": "NL"},
            "net.dns.resolver": {
                "resolverNetworks": [resolver_network("198.51.100.0/24", "198.51.100.53", "NL")]
            },
        },
    )
    write_one_page(root, client, server, "s_golden_spoofed")


def build_per_visit(root: Path) -> None:
    """The signals that derive-v3 normalizes (issue #84), as one browser sends them at a visit, and
    two that it leaves to the generic normalizer."""
    client, server = consistent_session(client={**per_visit_raws(0), **generic_per_visit_raws(0)})
    write_one_page(root, client, server, "s_golden_per_visit")


def build_cut_off(root: Path) -> None:
    """The page cut the CSS probe loads off after two hit (issue #83), which derive-v4 hashes as
    the catalog, its version and ``cutOff`` alone; the client sends what derive-v3 normalizes."""
    client, server = consistent_session(client={**per_visit_raws(0), **generic_per_visit_raws(0)})
    (probes,) = (record for record in server if record["id"] == "css.nojs-probes")
    loads = probes["raw"]["loads"]
    path = loads[0]["path"].rsplit("/", 1)[0] + "/cutoff"
    loads.append(
        {**{k: v for k, v in loads[-1].items() if k != "bit"}, "type": "cutoff", "path": path}
    )
    write_one_page(root, client, server, "s_golden_cut_off")


def build_settled(root: Path) -> None:
    """Firefox laid the serif text measurement out once before its fonts were ready and loaded two
    of its intervals (issue #50); derive-v5 hashes the one that loaded last. The client sends what
    derive-v3 normalizes."""
    client, server = consistent_session(client={**per_visit_raws(0), **generic_per_visit_raws(0)})
    (probes,) = (record for record in server if record["id"] == "css.nojs-probes")
    loads = probes["raw"]["loads"]
    stylesheet, hit = loads[0], loads[1]
    prefix = hit["path"].rsplit("/", 1)[0]
    # control.background, control.font, measure.serif-ch.860-920, then .920-980
    loads[:] = [stylesheet] + [
        {**hit, "path": f"{prefix}/{bit}", "bit": bit} for bit in (0, 1, 136, 137)
    ]
    write_one_page(root, client, server, "s_golden_settled")


CHROME_REQUEST_HEADERS = {
    "net.http.headers": {
        "headers": [
            ["Host", "lab.example"],
            ["sec-ch-ua", CHROME_SEC_CH_UA],
            ["sec-ch-ua-mobile", "?0"],
            ["sec-ch-ua-platform", '"Windows"'],
            ["User-Agent", CHROME_WIN_UA],
            ["Sec-Fetch-Site", "none"],
            ["Sec-Fetch-Mode", "navigate"],
            ["Sec-Fetch-Dest", "document"],
            ["Accept-Language", "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7"],
        ]
    }
}
"""The request as Chrome sends it, with client hints and fetch metadata, which rules-v2 checks
(R41, R42) and the consistent profile's three headers leave out."""


def _blob_session(client: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], dict[str, bytes]]:
    """The records with ``blobRefs`` naming the canvas and audio blobs, and those blobs' bytes."""
    blobs: dict[str, bytes] = {}
    out: list[dict[str, Any]] = []
    for record in client:
        raw = record.get("raw")
        if record["id"] == "audio.offline.compressor":
            refs = [raw["pcmSha256"]]
            blobs["pcm.bin"] = b"synthetic-pcm:compressor"
        elif record["id"] == "render.canvas2d":
            refs = []
            for variant in raw["variants"]:
                name = variant["name"]
                if "pngSha256" in variant:
                    refs.append(variant["pngSha256"])
                    blobs[f"{name}.png"] = f"synthetic-png:{name}".encode()
                if "rgbaSha256" in variant:
                    refs.append(variant["rgbaSha256"])
                    blobs[f"{name}.rgba.bin"] = f"synthetic-rgba:{name}".encode()
            refs = sorted(set(refs))
        else:
            out.append(record)
            continue
        out.append({**record, "blobRefs": refs})
    # The known-answer scene's PNG is left out, so one hash is null.
    del blobs["known-answer.png"]
    return out, blobs


def build_v6_consistent(root: Path) -> None:
    """The consistent profile with Chrome's request headers and its canvas and audio blobs, which
    derive-v6 hashes (sha256-v1) and checks with rules-v2."""
    client, server = consistent_session(server=CHROME_REQUEST_HEADERS)
    client, blobs = _blob_session(client)
    write_one_page(root, client, server, "s_golden_v6_consistent", blobs)


def build_v6_contradictions(root: Path) -> None:
    """Chrome claims that rules-v2 contradicts in several layers: an Apple vendor string, a
    Firefox HTTP user agent, a headless brand and a virtual machine's GPU."""
    headers = [
        h if h[0] != "User-Agent" else ["User-Agent", FIREFOX_WIN_UA]
        for h in CHROME_REQUEST_HEADERS["net.http.headers"]["headers"]
    ]
    brands = [
        {"brand": "HeadlessChrome", "version": "143"},
        {"brand": "Chromium", "version": "143"},
        {"brand": "Not A(Brand", "version": "24"},
    ]
    client, server = consistent_session(
        client={
            "env.navigator": {"vendor": "Apple Computer, Inc."},
            "env.uach": {"brands": brands},
            "render.webgl-params": {"unmaskedRenderer": "VMware SVGA 3D"},
        },
        server={"net.http.headers": {"headers": headers}},
    )
    client, blobs = _blob_session(client)
    write_one_page(root, client, server, "s_golden_v6_contradictions", blobs)


def build_v7_png_core(root: Path) -> None:
    """The derive-v6 consistent profile with render.canvas2d version 3: each PNG has a core
    (``pngCore``) and Firefox's ``deBG`` chunk, which derive-v7 hashes in place of ``pngSha256``."""
    client, server = consistent_session(server=CHROME_REQUEST_HEADERS)
    for record in client:
        if record["id"] == "render.canvas2d":
            record["v"] = 3
            record["raw"] = {
                **record["raw"],
                "pngCore": [
                    {
                        "name": variant["name"],
                        "sha256": sha256_hex(f"synthetic-png-core:{variant['name']}".encode()),
                        "extraChunks": ["deBG"],
                    }
                    for variant in record["raw"]["variants"]
                    if "pngSha256" in variant
                ],
            }
    client, blobs = _blob_session(client)
    write_one_page(root, client, server, "s_golden_v7_png_core", blobs)


BUNDLES = {
    "derive-v1/chrome-windows": ("derive-v1", build_chrome_windows),
    "derive-v1/digest-record": ("derive-v1", build_digest_record),
    "derive-v2/consistent": ("derive-v2", build_consistent),
    "derive-v2/spoofed": ("derive-v2", build_spoofed),
    "derive-v3/per-visit": ("derive-v3", build_per_visit),
    "derive-v4/cut-off": ("derive-v4", build_cut_off),
    "derive-v5/settled": ("derive-v5", build_settled),
    "derive-v6/consistent": ("derive-v6", build_v6_consistent),
    "derive-v6/contradictions": ("derive-v6", build_v6_contradictions),
    "derive-v7/png-core": ("derive-v7", build_v7_png_core),
}


@pytest.mark.parametrize("name", sorted(BUNDLES))
def test_golden_bundles_recompute_exactly(name: str) -> None:
    suite, build = BUNDLES[name]
    root = GOLDEN / name
    if os.environ.get("NUNCHI_UPDATE_GOLDEN") == "1":
        shutil.rmtree(root, ignore_errors=True)
        build(root)
        for path, data in recompute(root, suite=suite).files().items():
            (root / path).parent.mkdir(parents=True, exist_ok=True)
            (root / path).write_bytes(data)
    assert verify(root) == []
    assert verify(root, suite=suite) == []
