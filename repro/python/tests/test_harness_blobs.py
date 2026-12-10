"""Blobs collected by the SDK travel from the harness to lab payloads and golden records."""

import base64
import hashlib
import json
import shutil
import subprocess
from typing import Any

import pytest
from conftest import REPO_ROOT, SERVER, navigator_result

from nunchi_repro.assemble import assemble, blob_path
from nunchi_repro.bundle import BundleError
from nunchi_repro.golden import golden_set
from nunchi_repro.runner.host import RunnerError, sdk_payload

BLOBS_JS = REPO_ROOT / "repro" / "harness" / "blobs.js"
NODE = shutil.which("node")
PIXELS = bytes(range(256)) * 300  # larger than one chunk of the base64 fallback


def payload_blob(data: bytes, media_type: str = "application/vnd.nunchi.rgba8") -> dict[str, Any]:
    digest = hashlib.sha256(data).hexdigest()
    return {
        "ref": digest,
        "mediaType": media_type,
        "sha256": digest,
        "bytes": len(data),
        "encoding": "base64",
        "data": base64.b64encode(data).decode("ascii"),
    }


@pytest.mark.skipif(NODE is None, reason="Node.js is not installed")
def test_the_harness_returns_the_reports_blobs_as_payload_blobs() -> None:
    script = (
        f"import {{ payloadBlobs }} from {json.dumps(BLOBS_JS.as_uri())};\n"
        "const pixels = new Uint8Array(256 * 300).map((_, i) => i % 256);\n"
        "const digest = 'ab'.repeat(32);\n"
        "const report = { blobs: [{ sha256: digest, mediaType: 'application/vnd.nunchi.rgba8',"
        " data: pixels }] };\n"
        "console.log(JSON.stringify([payloadBlobs(report), payloadBlobs({ results: [] })]));\n"
    )
    completed = subprocess.run(
        [NODE, "--input-type=module", "-e", script],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    blobs, without = json.loads(completed.stdout)
    expected = payload_blob(PIXELS) | {"ref": "ab" * 32, "sha256": "ab" * 32}
    assert blobs == [expected]
    assert without == []  # an SDK whose reports carry no blobs


def sdk_output_with_blob() -> dict[str, Any]:
    blob = payload_blob(PIXELS)
    canvas = navigator_result() | {"id": "render.canvas2d", "blobRefs": [blob["ref"]]}
    window = {
        "ctx": "window",
        "registryVersion": "0.2.0",
        "startedAt": "2026-12-02T09:15:00.100Z",
        "finishedAt": "2026-12-02T09:15:00.200Z",
        "signals": [navigator_result(), canvas],
        "skipped": [],
        "blobs": [blob, payload_blob(b"unreferenced")],
    }
    worker = window | {"ctx": "worker", "signals": [navigator_result("worker")], "blobs": []}
    return {"outputs": [window, worker], "envSummary": {"userAgent": "x"}}


def test_lab_payloads_carry_the_blobs_their_signals_reference(tmp_path) -> None:
    sdk = {"version": "0.0.0", "buildHash": "dev"}
    payload = sdk_payload(sdk_output_with_blob(), sdk=sdk, origin="http://127.0.0.1:8765")
    assert payload["blobs"] == [payload_blob(PIXELS)]  # referenced ones only, once
    bundle = assemble(
        [payload], received_at=["2026-12-02T09:15:00.000Z"], origin="lab", server=SERVER
    ).write(tmp_path / "lab")
    stored = bundle.read(
        blob_path(hashlib.sha256(PIXELS).hexdigest(), "application/vnd.nunchi.rgba8")
    )
    assert stored == PIXELS
    assert bundle.verify().ok
    # A delta payload without the signal leaves the blob out.
    delta = sdk_payload(
        sdk_output_with_blob(), sdk=sdk, origin="o", mode="delta", signals=["env.navigator"]
    )
    assert "blobs" not in delta


def test_a_blob_the_sdk_did_not_return_is_an_error() -> None:
    output = sdk_output_with_blob()
    output["outputs"][0]["blobs"] = []
    with pytest.raises(RunnerError, match="no blob"):
        sdk_payload(output, sdk={"version": "0", "buildHash": "dev"}, origin="o")


def test_golden_records_resolve_the_harness_blobs() -> None:
    golden = golden_set(sdk_output_with_blob()["outputs"], scope=["render.canvas2d"])
    record = golden.records[("render.canvas2d", "window")].record
    digest = hashlib.sha256(PIXELS).hexdigest()
    assert record["blobs"] == [{"sha256": digest, "mediaType": "application/vnd.nunchi.rgba8"}]


def test_signals_may_not_reference_blobs_their_payload_lacks() -> None:
    payload = sdk_payload(
        sdk_output_with_blob(), sdk={"version": "0", "buildHash": "dev"}, origin="o"
    )
    del payload["blobs"]
    with pytest.raises(BundleError, match="does not carry"):
        assemble([payload], received_at=["t"], origin="lab", server=SERVER)
