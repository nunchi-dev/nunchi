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
from synthetic import NETWORK_VALUES, chrome_windows_session, server_records, write_bundle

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


BUNDLES = {"derive-v1/chrome-windows": ("derive-v1", build_chrome_windows)}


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
