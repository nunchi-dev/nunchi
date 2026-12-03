"""End-to-end: the pinned image regenerates the stored golden fixtures (needs Docker).

Run with ``uv run pytest -m docker`` after building the SDK (``pnpm --filter @nunchi/sdk build``).
"""

import shutil
import subprocess

import pytest
from conftest import REPO_ROOT

from nunchi_repro.cli import main

ENV = REPO_ROOT / "repro" / "envs" / "chromium-linux-swiftshader.yaml"
SDK_DIST = REPO_ROOT / "packages" / "sdk" / "dist" / "index.js"


def docker_available() -> bool:
    if shutil.which("docker") is None:
        return False
    return subprocess.run(["docker", "info"], capture_output=True, check=False).returncode == 0


pytestmark = [
    pytest.mark.docker,
    pytest.mark.skipif(not docker_available(), reason="Docker engine not available"),
    pytest.mark.skipif(not SDK_DIST.is_file(), reason="SDK not built (packages/sdk/dist)"),
]


def test_golden_fixtures_regenerate_identically(capsys: pytest.CaptureFixture[str]) -> None:
    assert main(["golden", "--env", str(ENV), "--runs", "3", "--repo", str(REPO_ROOT)]) == 0
    out = capsys.readouterr().out
    assert "identical across runs" in out
    assert " 0 changed, 0 missing, 0 new" in out
