"""The window harness loads Chromium's HRTF database before the SDK runs (repro/harness/hrtf.js).

Chromium can deadlock the first offline render of an HRTF panner while other graphs keep the CPUs
busy (hrtf.js explains the lock order); the golden job then saw ``panner-hrtf`` time out in one
run of three. These tests drive the preparation with a stand-in ``OfflineAudioContext`` in
Node.js; ``test_e2e_docker.py`` checks it in the pinned browser.
"""

import json
import shutil
import subprocess
from typing import Any

import pytest
from conftest import REPO_ROOT

HRTF_JS = REPO_ROOT / "repro" / "harness" / "hrtf.js"
SDK_DIST = REPO_ROOT / "packages" / "sdk" / "dist" / "index.js"
NODE = shutil.which("node")

pytestmark = pytest.mark.skipif(NODE is None, reason="Node.js is not installed")

# A stand-in OfflineAudioContext that logs what the preparation does, with milliseconds since
# the script started. `render(context)` decides what startRendering() returns.
FAKE = """
const log = [];
const t0 = performance.now();
const stamp = (what) => log.push([what, performance.now() - t0]);
const param = () => ({ value: 0 });
const fake = (render) =>
  class {
    constructor(channels, length, sampleRate) {
      stamp(`new ${channels} ${length} ${sampleRate}`);
      this.sampleRate = sampleRate;
      this.destination = { name: 'destination' };
    }
    createOscillator() {
      return { frequency: param(), connect() {}, start: () => stamp('start') };
    }
    createPanner() {
      return {
        positionX: param(),
        positionY: param(),
        positionZ: param(),
        set panningModel(value) { stamp(`panningModel ${value}`); },
        connect: (node) => stamp(`connect ${node.name}`),
      };
    }
    startRendering() {
      stamp(`render ${this.sampleRate}`);
      return render(this);
    }
  };
const buffer = (right) => ({
  numberOfChannels: 2,
  getChannelData: (channel) => new Float32Array([0, channel === 1 ? right : 0]),
});
const settle = (promise) =>
  promise.then((value) => ({ value }), (error) => ({ error: String(error.message) }));
"""


def run_node(body: str) -> Any:
    script = (
        f"import * as hrtf from {json.dumps(HRTF_JS.as_uri())};\n"
        + FAKE
        + body
        + "\nconsole.log(JSON.stringify(result));\n"
    )
    completed = subprocess.run(
        [NODE, "--input-type=module", "-e", script],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
        timeout=60,
    )
    return json.loads(completed.stdout)


def test_the_declared_sample_rates_come_from_the_collectors_params() -> None:
    result = run_node(
        "const result = hrtf.declaredSampleRates([\n"
        "  { id: 'a', params: { context: { sampleRate: 48000 }, thumbmark: {\n"
        "    context: { sampleRate: 44100 } } } },\n"
        "  { id: 'b', params: { clips: [{ sampleRate: 22050 }, { sampleRate: '8000' }] } },\n"
        "  { id: 'c' },\n"
        "  { id: 'd', params: { context: { sampleRate: 44100 } } },\n"
        "]);"
    )
    assert result == [22050, 44100, 48000]  # numbers only, each once, ascending


@pytest.mark.skipif(not SDK_DIST.is_file(), reason="SDK not built (packages/sdk/dist)")
def test_the_sdk_declares_the_sample_rate_of_its_hrtf_graph() -> None:
    result = run_node(
        f"const sdk = await import({json.dumps(SDK_DIST.as_uri())});\n"
        "const variants = sdk.collectors.find((c) => c.id === 'audio.offline.variants');\n"
        "const result = { rates: hrtf.declaredSampleRates(sdk.collectors),\n"
        "  hrtfGraph: variants.params.variants.includes('panner-hrtf'),\n"
        "  hrtfRate: variants.params.context.sampleRate };"
    )
    assert result["hrtfGraph"]
    assert result["hrtfRate"] in result["rates"]


def test_each_database_loads_with_a_head_start_and_stays_loaded() -> None:
    result = run_node(
        "const Offline = fake(() => Promise.resolve(buffer(0.25)));\n"
        "const loaded = await hrtf.loadHrtfDatabases(Offline, [44100, 48000],\n"
        "  { headStartMs: 30 });\n"
        "const result = { loaded, log, kept: hrtf.keptContexts() };"
    )
    assert [item["sampleRate"] for item in result["loaded"]] == [44100, 48000]
    assert all(isinstance(item["ms"], int) for item in result["loaded"])
    steps = [what for what, _ in result["log"]]
    per_rate = ["panningModel HRTF", "connect destination", "start"]
    assert steps == [
        "new 2 1024 44100",
        *per_rate,
        "render 44100",
        "new 2 1024 48000",
        *per_rate,
        "render 48000",
    ]  # one rate at a time: a load never competes with another
    for chunk in (result["log"][:5], result["log"][5:]):
        # The loader thread starts with the HRTF panning model and gets its head start before
        # the render thread asks for the database.
        (_, panning_set), (_, render_started) = chunk[1], chunk[4]
        assert render_started - panning_set >= 25
    assert result["kept"] == 2  # the page keeps every prepared context, so the loaders stay


def test_a_render_that_never_finishes_fails_the_preparation() -> None:
    result = run_node(
        "const Offline = fake(() => new Promise(() => {}));\n"
        "const result = await settle(hrtf.loadHrtfDatabases(Offline, [44100],\n"
        "  { headStartMs: 0, timeoutMs: 40 }));"
    )
    assert result["error"].startswith("the HRTF database for 44100 Hz did not load within 40 ms")
    assert "deadlocked" in result["error"]


def test_a_silent_render_fails_the_preparation() -> None:
    result = run_node(
        "const Offline = fake(() => Promise.resolve(buffer(0)));\n"
        "const result = await settle(hrtf.loadHrtfDatabases(Offline, [44100],\n"
        "  { headStartMs: 0 }));"
    )
    assert result == {"error": "the HRTF graph at 44100 Hz rendered silence"}
