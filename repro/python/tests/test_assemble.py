import json

import pytest
from conftest import SERVER, inline_blob, make_payload, navigator_result

from nunchi_repro.assemble import assemble, blob_path, reingest
from nunchi_repro.bundle import BundleError
from nunchi_repro.canonical import canonical_json


def test_segments_are_appended_and_duplicates_ignored(write_bundle) -> None:
    full = make_payload(
        [navigator_result(), navigator_result("worker")],
        payload_id="0192f4a1-0000-7000-8000-000000000001",
    )
    delta = make_payload(
        [navigator_result(languages=["de-DE"])],
        mode="delta",
        payload_id="0192f4a1-0000-7000-8000-000000000002",
    )
    heartbeat = make_payload(
        [], mode="heartbeat", payload_id="0192f4a1-0000-7000-8000-000000000003"
    )
    retry = dict(delta, attempt=2)
    bundle = write_bundle([full, delta, retry, heartbeat])
    assert [s["mode"] for s in bundle.manifest["segments"]] == ["full", "delta", "heartbeat"]
    assert [s["receivedAt"] for s in bundle.manifest["segments"]] == [
        "2026-12-02T09:15:00.000Z",
        "2026-12-02T09:15:01.000Z",
        "2026-12-02T09:15:03.000Z",
    ]
    records = bundle.signal_records()
    assert [(r["ctx"], r["raw"]["languages"]) for r in records] == [
        ("window", ["en-US"]),
        ("worker", ["en-US"]),
        ("window", ["de-DE"]),
    ]
    assert [p["payloadId"] for p in bundle.payloads()] == [
        full["payloadId"],
        delta["payloadId"],
        heartbeat["payloadId"],
    ]
    assert bundle.manifest["collectors"] == [{"id": "env.navigator", "version": 1}]
    assert bundle.verify().ok


def test_signal_lines_are_canonical_json(write_bundle) -> None:
    result = navigator_result()
    bundle = write_bundle([make_payload([result])])
    lines = bundle.read("client/signals.jsonl").decode().splitlines()
    assert lines == [canonical_json(result)]


def test_inline_blobs_are_stored_once_by_digest(write_bundle) -> None:
    blob = inline_blob(b"\x00\x01\x02", "application/vnd.nunchi.pcm-f32le")
    result = navigator_result() | {"blobRefs": [blob["ref"]]}
    bundle = write_bundle([make_payload([result], blobs=[blob])])
    path = blob_path(blob["sha256"], blob["mediaType"])
    assert path.endswith(".f32")
    assert bundle.read(path) == b"\x00\x01\x02"
    stored = bundle.payloads()[0]
    assert "data" not in stored["blobs"][0]
    assert stored["blobs"][0]["sha256"] == blob["sha256"]


def test_blobs_must_match_their_digest() -> None:
    blob = inline_blob(b"abc") | {"sha256": "0" * 64}
    with pytest.raises(BundleError, match="does not match"):
        assemble([make_payload([], blobs=[blob])], received_at=["t"], origin="lab", server=SERVER)


def test_uploaded_blobs_come_from_the_blob_store() -> None:
    blob = inline_blob(b"abc")
    del blob["data"]
    blob["encoding"] = "upload"
    payload = make_payload([], blobs=[blob])
    with pytest.raises(BundleError, match="not available"):
        assemble([payload], received_at=["t"], origin="lab", server=SERVER)
    writer = assemble(
        [payload],
        received_at=["t"],
        origin="lab",
        server=SERVER,
        blob_store={blob["sha256"]: b"abc"},
    )
    assert any(f["role"] == "client-blob" for f in writer.file_list())


def test_payloads_of_different_sessions_cannot_share_a_bundle() -> None:
    with pytest.raises(BundleError, match="several sessions"):
        assemble(
            [make_payload([]), make_payload([], sid="lab_fedcba9876543210")],
            received_at=["t1", "t2"],
            origin="lab",
            server=SERVER,
        )


def test_heartbeats_carry_no_signals() -> None:
    payload = make_payload([navigator_result()], mode="heartbeat")
    with pytest.raises(BundleError, match="heartbeat"):
        assemble([payload], received_at=["t"], origin="lab", server=SERVER)


def test_stored_payload_omits_nothing_but_inline_data(write_bundle) -> None:
    payload = make_payload([navigator_result()])
    bundle = write_bundle([payload])
    stored = json.loads(bundle.read(f"client/payloads/{payload['payloadId']}.json"))
    assert stored == payload


def test_reingesting_stored_payloads_rebuilds_the_bundle(write_bundle) -> None:
    blob = inline_blob(b"\x00\x01\x02", "application/vnd.nunchi.pcm-f32le")
    full = make_payload([navigator_result() | {"blobRefs": [blob["ref"]]}], blobs=[blob])
    delta = make_payload([navigator_result(languages=["de-DE"])], mode="delta")
    heartbeat = make_payload([], mode="heartbeat")
    bundle = write_bundle(
        [full, delta, heartbeat],
        extra={"network/tls-clienthello.bin": b"\x01\x00", "derived/network.json": b"{}\n"},
    )
    rebuilt = reingest(bundle).manifest()
    assert rebuilt == bundle.manifest
    assert rebuilt["merkleRoot"] == bundle.manifest["merkleRoot"]


@pytest.mark.parametrize(
    "payload_id",
    ["0192F4A1-7B3C-7E2D-9A10-5C6D7E8F9A0B", "urn:uuid:0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b"],
)
def test_payload_ids_in_another_spelling_are_refused(payload_id: str) -> None:
    # Ingest answers them with 400; accepted, an upper-case twin would be a second segment whose
    # envelope overwrites the first on a case-insensitive file system.
    lower = make_payload([navigator_result()], payload_id="0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b")
    twin = make_payload([navigator_result()], mode="delta", payload_id=payload_id)
    with pytest.raises(BundleError, match="lowercase"):
        assemble([lower, twin], received_at=["t1", "t2"], origin="lab", server=SERVER)


def test_reingest_needs_payload_envelopes(tmp_path) -> None:
    writer = assemble(
        [make_payload([navigator_result()])],
        received_at=["t"],
        origin="lab",
        server=SERVER,
        store_payloads=False,
    )
    bundle = writer.write(tmp_path / "no-payloads")
    with pytest.raises(BundleError, match="payload envelopes"):
        reingest(bundle)
