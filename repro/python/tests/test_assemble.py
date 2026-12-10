import hashlib
import json

import pytest
from conftest import SERVER, inline_blob, make_payload, navigator_result

from nunchi_repro.assemble import MAX_SESSION_PAYLOADS, assemble, blob_path, reingest
from nunchi_repro.bundle import Bundle, BundleError, client_part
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
    writer = assemble(
        [payload],
        received_at=["t"],
        origin="lab",
        server=SERVER,
        blob_store={blob["sha256"]: b"abc"},
    )
    assert any(f["role"] == "client-blob" for f in writer.file_list())
    assert "missingBlobs" not in writer.manifest()
    # An inline blob comes with its payload: without its data the bundle cannot be built.
    inline = inline_blob(b"inline")
    del inline["data"]
    with pytest.raises(BundleError, match="not available"):
        assemble([make_payload([], blobs=[inline])], received_at=["t"], origin="lab", server=SERVER)


def test_uploads_the_bundle_lacks_are_listed_in_missing_blobs() -> None:
    # nunchi-dev/nunchi#46: a declared upload that never reached the bundle is listed from its
    # first declaration, sorted by sha256, with its reason; one the bundle holds is not.
    held, lost, refused = (inline_blob(data) for data in (b"held", b"lost", b"refused"))
    for blob in (held, lost, refused):
        del blob["data"]
        blob["encoding"] = "upload"
    first = make_payload(
        [], blobs=[lost, refused], payload_id="0192f4a1-0000-7000-8000-000000000001"
    )
    later = make_payload(
        [],
        blobs=[held, lost | {"mediaType": "image/png"}],
        payload_id="0192f4a1-0000-7000-8000-000000000002",
    )
    writer = assemble(
        [first, later],
        received_at=["t1", "t2"],
        origin="lab",
        server=SERVER,
        blob_store={held["sha256"]: b"held"},
        missing={refused["sha256"]: "rejected"},
    )
    expected = [
        {
            "sha256": lost["sha256"],
            "bytes": 4,
            "mediaType": lost["mediaType"],
            "reason": "not-received",
        },
        {
            "sha256": refused["sha256"],
            "bytes": 7,
            "mediaType": refused["mediaType"],
            "reason": "rejected",
        },
    ]
    assert writer.manifest()["missingBlobs"] == sorted(expected, key=lambda m: m["sha256"])
    with pytest.raises(BundleError, match="unknown missingBlobs reason"):
        assemble(
            [first],
            received_at=["t"],
            origin="lab",
            server=SERVER,
            missing={lost["sha256"]: "gone"},
        )


def test_payloads_of_different_sessions_cannot_share_a_bundle() -> None:
    with pytest.raises(BundleError, match="several sessions"):
        assemble(
            [make_payload([]), make_payload([], sid="lab_fedcba9876543210")],
            received_at=["t1", "t2"],
            origin="lab",
            server=SERVER,
        )


def consented(*levels: str | None) -> list[dict]:
    """A session with a payload of each consent level; None names none."""
    payloads = []
    for number, level in enumerate(levels, start=1):
        mode = "full" if number == 1 else "delta"
        payload_id = f"0192f4a1-0000-7000-8000-{number:012d}"
        payload = make_payload([navigator_result()], mode=mode, payload_id=payload_id)
        del payload["consentLevel"]
        payloads.append(payload if level is None else payload | {"consentLevel": level})
    return payloads


@pytest.mark.parametrize(
    ("levels", "highest"),
    [
        (["T1", "T3"], "T3"),  # a delta once the visitor consents
        (["T1", "T3", "T2", "T1"], "T3"),  # and a later page with less: the T3 records stay
        (["T0"], "T0"),
        (["T0", None], "T1"),
        ([None, "T0"], "T1"),
        (["T4", None], "T4"),
    ],
)
def test_the_consent_level_is_the_highest_of_the_payloads(
    levels: list[str | None], highest: str, write_bundle
) -> None:
    bundle = write_bundle(consented(*levels))
    assert bundle.manifest["consentLevel"] == highest
    assert reingest(bundle).manifest() == bundle.manifest


def test_a_repeated_payload_does_not_raise_the_consent_level(write_bundle) -> None:
    (payload,) = consented("T1")
    bundle = write_bundle([payload, payload | {"attempt": 2, "consentLevel": "T3"}])
    assert bundle.manifest["consentLevel"] == "T1"


@pytest.mark.parametrize("level", ["T5", "", None, 3, ["T1"]], ids=repr)
def test_an_unknown_consent_level_is_refused(level: object) -> None:
    # Ingest answers it with 400.
    (payload,) = consented("T1")
    with pytest.raises(BundleError, match="unknown consentLevel"):
        assemble(
            [payload | {"consentLevel": level}], received_at=["t"], origin="lab", server=SERVER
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


def three_segments() -> list[dict]:
    blob = inline_blob(b"\x00\x01\x02", "application/vnd.nunchi.pcm-f32le")
    full = make_payload([navigator_result() | {"blobRefs": [blob["ref"]]}], blobs=[blob])
    delta = make_payload([navigator_result(languages=["de-DE"])], mode="delta")
    return [full, delta, make_payload([], mode="heartbeat")]


def test_reingesting_stored_payloads_rebuilds_a_client_only_bundle(write_bundle) -> None:
    # A bundle that holds nothing but its client part comes back whole.
    bundle = write_bundle(three_segments())
    rebuilt = reingest(bundle).manifest()
    assert rebuilt == bundle.manifest
    assert rebuilt["merkleRoot"] == bundle.manifest["merkleRoot"]


def test_reingest_rebuilds_the_client_part_and_nothing_else(tmp_path) -> None:
    # What a capture server writes: the session starts before its first payload, its connections
    # leave network files and server-side collectors, and derived files name their algorithms.
    received = ["2026-12-02T09:15:00.000Z", "2026-12-02T09:15:01.000Z", "2026-12-02T09:15:03.000Z"]
    writer = assemble(
        three_segments(),
        received_at=received,
        origin="lab",
        server=SERVER,
        algorithms={"ja4": "ja4-v1", "suite": "derive-v1"},
    )
    writer.created_at = "2026-12-02T09:14:58.500Z"
    writer.add_collector("net.tls.clienthello", 1)
    for path, data, media_type, role, occurrences in (
        (
            "network/connections.jsonl",
            b'{"connId":"c_1"}\n',
            "application/x-ndjson",
            "network-raw",
            1,
        ),
        ("network/tls-clienthello.bin", b"\x01\x00", "application/octet-stream", "network-raw", 2),
        ("derived/network.json", b"{}\n", "application/json", "derived-cache", 1),
    ):
        writer.add_file(path, data, media_type=media_type, role=role, occurrences=occurrences)
    bundle = writer.write(tmp_path / "server-written")

    rebuilt = reingest(bundle).manifest()
    assert client_part(rebuilt) == client_part(bundle.manifest)
    assert len(client_part(rebuilt)["files"]) == 5  # signals, three envelopes, one blob
    # The envelopes do not carry the original connections, and derived files are recomputed.
    assert {entry["path"].split("/")[0] for entry in rebuilt["files"]} == {"client"}
    assert "algorithms" not in rebuilt
    assert rebuilt["collectors"] == [{"id": "env.navigator", "version": 1}]
    assert rebuilt["createdAt"] == received[0] != bundle.manifest["createdAt"]
    assert rebuilt["merkleRoot"] != bundle.manifest["merkleRoot"]


def test_reingest_notices_client_files_that_disagree_with_the_envelopes(write_bundle) -> None:
    bundle = write_bundle(three_segments())
    # The stored record stream reports another language than the delta envelope does.
    signals = bundle.read("client/signals.jsonl").replace(b"de-DE", b"fr-FR")
    (bundle.root / "client" / "signals.jsonl").write_bytes(signals)
    manifest = json.loads((bundle.root / "manifest.json").read_text(encoding="utf-8"))
    for entry in manifest["files"]:
        if entry["path"] == "client/signals.jsonl":
            entry["sha256"] = hashlib.sha256(signals).hexdigest()
    (bundle.root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    stored = Bundle.open(bundle.root)
    before, after = client_part(stored.manifest), client_part(reingest(stored).manifest())
    assert before["segments"] == after["segments"]
    changed = {path for path in before["files"] if before["files"][path] != after["files"][path]}
    assert changed == {"client/signals.jsonl"}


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


def test_a_session_holds_at_most_64_payloads() -> None:
    # docs/specs/collect-payload.md, "Limits": ingest answers the 65th payload of a session with
    # 413 session-full. A repeated send of a stored payload is a duplicate and needs no room.
    payloads = [
        make_payload([], mode="heartbeat", payload_id=f"0192f4a1-0000-7000-8000-{number:012d}")
        for number in range(1, MAX_SESSION_PAYLOADS + 2)
    ]
    received = [f"2026-12-02T09:16:00.{number:03d}Z" for number in range(len(payloads))]
    full = assemble(payloads[:-1], received_at=received[:-1], origin="lab", server=SERVER)
    assert len(full.segments) == MAX_SESSION_PAYLOADS
    again = [*payloads[:-1], payloads[0]]
    assert len(assemble(again, received_at=received, origin="lab", server=SERVER).segments) == 64
    with pytest.raises(BundleError, match="payload 65 of its session, which holds 64"):
        assemble(payloads, received_at=received, origin="lab", server=SERVER)


def test_reingest_rebuilds_missing_blobs(tmp_path) -> None:
    # nunchi-dev/nunchi#46: replaying the envelopes rebuilds missingBlobs, reasons included; a
    # reason that differs is a difference of the client part.
    lost, refused = inline_blob(b"lost"), inline_blob(b"refused")
    for blob in (lost, refused):
        del blob["data"]
        blob["encoding"] = "upload"
    result = navigator_result() | {"blobRefs": [lost["ref"], refused["ref"]]}
    payload = make_payload([result], blobs=[lost, refused])
    writer = assemble(
        [payload],
        received_at=["2026-12-02T09:15:00.000Z"],
        origin="lab",
        server=SERVER,
        missing={refused["sha256"]: "rejected"},
    )
    bundle = writer.write(tmp_path / "bundle")
    assert not bundle.verify().problems
    reasons = {blob["sha256"]: blob["reason"] for blob in bundle.manifest["missingBlobs"]}
    assert reasons == {lost["sha256"]: "not-received", refused["sha256"]: "rejected"}
    rebuilt = reingest(bundle).manifest()
    assert client_part(rebuilt) == client_part(bundle.manifest)
    changed = [blob | {"reason": "not-received"} for blob in bundle.manifest["missingBlobs"]]
    assert client_part(rebuilt | {"missingBlobs": changed}) != client_part(bundle.manifest)
