"""End-to-end: the pinned image regenerates the stored golden fixtures (needs Docker).

Run with ``uv run pytest -m docker`` after building the SDK (``pnpm --filter @nunchi/sdk build``).
"""

import shutil
import subprocess

import pytest
from conftest import REPO_ROOT

from nunchi_repro.cli import SDK_PROBE, main
from nunchi_repro.envspec import EnvSpec
from nunchi_repro.runner.host import ensure_image, find_image, run_job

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


def test_network_latency_scenario(tmp_path) -> None:
    import yaml

    data = yaml.safe_load(ENV.read_text(encoding="utf-8")) | {"network": {"latencyMs": 200}}
    slow = tmp_path / "chromium-linux-swiftshader.yaml"
    slow.write_text(yaml.safe_dump(data), encoding="utf-8")
    # `run` fails with status 2 when the measured loopback round trip misses the declared latency.
    args = ["run", "--env", str(slow), "--repo", str(REPO_ROOT), "--out", str(tmp_path / "out")]
    assert main(args) == 0
    assert (tmp_path / "out" / "run-1" / "manifest.json").is_file()


def test_the_harness_loads_the_hrtf_database_before_the_sdk_runs() -> None:
    # Chromium could hang an HRTF graph's render while other graphs rendered
    # (repro/harness/hrtf.js); the harness loads the database on the idle page first, at the
    # sample rates the collectors declare.
    env = EnvSpec.load(ENV)
    image = find_image(env, REPO_ROOT / "repro" / "images")
    ensure_image(image)
    probe = SDK_PROBE | {"contexts": ["window"]}
    result = run_job(
        env, image, image.tag, repo_root=REPO_ROOT, probes=[probe], runs=1, sdk_dist=SDK_DIST.parent
    )
    output = result["runs"][0]["probes"]["sdk"]["output"]
    rates = [item["sampleRate"] for item in output["prepared"]["hrtf"]]
    assert 44100 in rates and rates == sorted(set(rates))
    signals = {signal["id"]: signal for signal in output["outputs"][0]["signals"]}
    variants = signals["audio.offline.variants"]["raw"]["variants"]
    assert [variant["name"] for variant in variants if variant.get("error")] == []
    assert {variant["sampleRate"] for variant in variants} <= set(rates)
