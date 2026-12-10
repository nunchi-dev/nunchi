"""The harness runs the collectors of an SDK build one after another."""

import json
import shutil
import subprocess

import pytest
from conftest import REPO_ROOT

COLLECTORS_JS = REPO_ROOT / "repro" / "harness" / "collectors.js"
NODE = shutil.which("node")
# An SDK of three collectors: the second is skipped, the others attach a blob each. It counts how
# many run at a time.
SCRIPT = """
let running = 0;
let most = 0;
const sdk = {
  REGISTRY_VERSION: '0.3.0',
  collectors: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
  currentEnvironment: () => 'the environment',
  async runCollectors(collectors, options) {
    running += collectors.length;
    most = Math.max(most, running);
    await new Promise((resolve) => setTimeout(resolve, 10));
    running -= collectors.length;
    const [{ id }] = collectors;
    if (id === 'b') return { results: [], skipped: [{ id, reason: 'consent' }], blobs: [] };
    const blob = { sha256: id.repeat(64), mediaType: 'image/png', data: new Uint8Array([1]) };
    return { results: [{ id, ...options }], skipped: [], blobs: [blob] };
  },
};
const output = await runCollectors(sdk, 'worker', 'T1');
console.log(JSON.stringify({ most, output }));
"""


@pytest.mark.skipif(NODE is None, reason="Node.js is not installed")
def test_the_harness_runs_the_collectors_one_at_a_time() -> None:
    script = f"import {{ runCollectors }} from {json.dumps(COLLECTORS_JS.as_uri())};\n{SCRIPT}"
    completed = subprocess.run(
        [NODE, "--input-type=module", "-e", script],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    result = json.loads(completed.stdout)
    assert result["most"] == 1
    output = result["output"]
    assert output["startedAt"] <= output["finishedAt"]
    assert (output["ctx"], output["registryVersion"]) == ("worker", "0.3.0")
    options = {"env": "the environment", "context": "worker", "consentTier": "T1"}
    assert output["signals"] == [{"id": "a"} | options, {"id": "c"} | options]
    assert output["skipped"] == [{"id": "b", "reason": "consent"}]
    assert [blob["ref"] for blob in output["blobs"]] == ["a" * 64, "c" * 64]
