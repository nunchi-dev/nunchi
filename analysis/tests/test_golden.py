"""Golden bundles pin the output of released suites byte for byte.

A golden directory is a complete synthetic evidence bundle with its ``derived/`` files. ``verify``
must reproduce them exactly. Suites are frozen once on ``main``, so these files never change for
an existing suite; a new suite gets new golden directories. To regenerate after an intentional
change on an unmerged suite, run ``NUNCHI_UPDATE_GOLDEN=1 uv run pytest tests/test_golden.py``.
"""

import os
import shutil
from pathlib import Path

import pytest
from synthetic import (
    CONSISTENT_NETWORK,
    NETWORK_VALUES,
    chrome_windows_session,
    consistent_session,
    fonts_raw,
    resolver_network,
    server_records,
    uach_raw,
    write_bundle,
)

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


def build_consistent(root: Path) -> None:
    client, server = consistent_session()
    write_bundle(
        root, client, server=server, network=CONSISTENT_NETWORK, session_id="s_golden_consistent"
    )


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
    write_bundle(
        root, client, server=server, network=CONSISTENT_NETWORK, session_id="s_golden_spoofed"
    )


BUNDLES = {
    "derive-v1/chrome-windows": ("derive-v1", build_chrome_windows),
    "derive-v2/consistent": ("derive-v2", build_consistent),
    "derive-v2/spoofed": ("derive-v2", build_spoofed),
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
