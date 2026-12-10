import errno
import hashlib
import io
import json
import os
import re
from contextlib import contextmanager
from pathlib import Path

import manifest_text
import pytest
from conftest import (
    OTHER_SEED,
    REPO_ROOT,
    RFC8032_KEY_ID,
    RFC8032_PUBLIC,
    RFC8032_SEED,
    SDK,
    SERVER,
    deadline,
    inline_blob,
    make_payload,
    navigator_result,
    public_key,
    sign_bundle,
    signature,
)
from manifest_text import VECTORS

import nunchi_repro.bundle as bundle_module
from nunchi_repro.bundle import (
    MAX_JSON_DEPTH,
    MAX_JSON_FILE_BYTES,
    Bundle,
    BundleError,
    BundleWriter,
    OutOfMemoryError,
    client_part,
    is_payload_id,
    key_id,
    manifest_root,
    merkle_root,
    metadata_digest,
    parse_json,
)
from nunchi_repro.diff import diff_bundles


def leaf(path: str, data: bytes) -> bytes:
    digest = hashlib.sha256(data).digest()
    return hashlib.sha256(b"\x00" + path.encode() + b"\x00" + digest).digest()


def node(left: bytes, right: bytes) -> bytes:
    return hashlib.sha256(b"\x01" + left + right).digest()


def test_merkle_root_of_one_file_is_its_leaf() -> None:
    digest = hashlib.sha256(b"x").hexdigest()
    assert merkle_root([("client/a", digest)]) == leaf("client/a", b"x").hex()


def test_merkle_root_sorts_paths_and_promotes_odd_nodes() -> None:
    files = {"network/c": b"3", "client/a": b"1", "client/b": b"2"}
    entries = [(path, hashlib.sha256(data).hexdigest()) for path, data in files.items()]
    a, b, c = (leaf(p, files[p]) for p in ("client/a", "client/b", "network/c"))
    assert merkle_root(entries) == node(node(a, b), c).hex()


def test_merkle_root_with_five_files() -> None:
    names = [f"client/{n}" for n in "abcde"]
    entries = [(name, hashlib.sha256(name.encode()).hexdigest()) for name in names]
    leaves = [leaf(name, name.encode()) for name in names]
    level1 = [node(leaves[0], leaves[1]), node(leaves[2], leaves[3]), leaves[4]]
    level2 = [node(level1[0], level1[1]), level1[2]]
    assert merkle_root(entries) == node(level2[0], level2[1]).hex()


def test_merkle_root_rejects_duplicates_and_empty_lists() -> None:
    digest = hashlib.sha256(b"x").hexdigest()
    with pytest.raises(BundleError):
        merkle_root([("client/a", digest), ("client/a", digest)])
    with pytest.raises(BundleError):
        merkle_root([])


def test_written_bundles_verify_and_are_deterministic(tmp_path: Path) -> None:
    def build() -> BundleWriter:
        writer = BundleWriter(
            session_id="lab_0123456789abcdef",
            created_at="2026-12-02T09:15:00.000Z",
            consent_level="T1",
            registry_version="0.2.0",
            sdk=SDK,
            server=SERVER,
            origin="lab",
        )
        writer.add_file(
            "client/signals.jsonl", b"{}\n", media_type="application/x-ndjson", role="client-raw"
        )
        writer.add_file(
            "network/tls-clienthello.bin",
            b"\x16\x03\x01",
            media_type="application/octet-stream",
            role="network-raw",
        )
        writer.add_file(
            "network/tls-clienthello.bin",
            b"\x16\x03\x01",
            media_type="application/octet-stream",
            role="network-raw",
        )
        return writer

    first = build().write(tmp_path / "a")
    second = build().write(tmp_path / "b")
    assert (tmp_path / "a" / "manifest.json").read_bytes() == (
        tmp_path / "b" / "manifest.json"
    ).read_bytes()
    report = first.verify()
    assert report.ok, report.problems
    assert report.merkle_root == first.manifest["merkleRoot"] == second.manifest["merkleRoot"]
    occurrences = {f["path"]: f.get("occurrences", 1) for f in first.manifest["files"]}
    assert occurrences["network/tls-clienthello.bin"] == 2


def test_verify_reports_tampering(write_bundle) -> None:
    bundle = write_bundle([make_payload([navigator_result()])])
    signals = bundle.root / "client" / "signals.jsonl"
    original = signals.read_bytes()
    signals.write_bytes(b"{}\n")
    (bundle.root / "client" / "extra.bin").write_bytes(b"?")
    # A file of another size is not read: its size already tells.
    assert {problem.kind for problem in bundle.verify().problems} == {
        "size-mismatch",
        "unlisted-file",
    }
    signals.write_bytes(original.replace(b"window", b"worker", 1))  # the size, other content
    kinds = {problem.kind for problem in bundle.verify().problems}
    assert kinds == {"digest-mismatch", "unlisted-file"}


def test_verify_reports_missing_files_and_wrong_roots(write_bundle) -> None:
    bundle = write_bundle([make_payload([navigator_result()])])
    (bundle.root / "client" / "signals.jsonl").unlink()
    manifest = json.loads((bundle.root / "manifest.json").read_text())
    manifest["merkleRoot"] = "0" * 64
    (bundle.root / "manifest.json").write_text(json.dumps(manifest))
    kinds = {problem.kind for problem in Bundle.open(bundle.root).verify().problems}
    assert kinds == {"missing-file", "merkle-mismatch"}


def test_paths_outside_the_layout_are_refused(write_bundle) -> None:
    bundle = write_bundle([make_payload([navigator_result()])])
    for path in ("manifest.json", "client/../manifest.json", "other/file", "client/a b"):
        with pytest.raises(BundleError):
            bundle.read(path)
    writer = BundleWriter(
        "lab_0123456789abcdef", "2026-12-02T09:15:00Z", "T1", "0.2.0", SDK, SERVER
    )
    with pytest.raises(BundleError):
        writer.add_file("client/./x", b"", media_type="x", role="client-raw")
    with pytest.raises(BundleError):
        writer.add_file("client/x", b"", media_type="x", role="unknown")


def test_conflicting_content_at_one_path_is_refused() -> None:
    writer = BundleWriter(
        "lab_0123456789abcdef", "2026-12-02T09:15:00Z", "T1", "0.2.0", SDK, SERVER
    )
    writer.add_file(
        "network/a.bin", b"1", media_type="application/octet-stream", role="network-raw"
    )
    with pytest.raises(BundleError, match="different content"):
        writer.add_file(
            "network/a.bin", b"2", media_type="application/octet-stream", role="network-raw"
        )


PAYLOAD_ID = "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b"
NOT_CANONICAL = [
    PAYLOAD_ID.upper(),
    PAYLOAD_ID[:-3] + "A0b",
    f"urn:uuid:{PAYLOAD_ID}",
    f"{{{PAYLOAD_ID}}}",
    PAYLOAD_ID.replace("-", ""),
    PAYLOAD_ID + "\n",
    "",
]


@pytest.mark.parametrize("payload_id", NOT_CANONICAL)
def test_payload_ids_are_lowercase_uuids(payload_id: str) -> None:
    # Ids that are equal as UUIDs must be equal as strings: they name the envelope files.
    assert is_payload_id(PAYLOAD_ID)
    assert not is_payload_id(payload_id)
    writer = BundleWriter(
        "lab_0123456789abcdef", "2026-12-02T09:15:00Z", "T1", "0.2.0", SDK, SERVER
    )
    with pytest.raises(BundleError, match="lowercase"):
        writer.add_segment(payload_id, "full", "2026-12-02T09:15:00Z")
    with pytest.raises(BundleError):
        writer.add_json(f"client/payloads/{payload_id}.json", {}, role="client-raw")
    assert writer.segments == []


def test_paths_that_differ_only_in_letter_case_are_refused() -> None:
    writer = BundleWriter(
        "lab_0123456789abcdef", "2026-12-02T09:15:00Z", "T1", "0.2.0", SDK, SERVER
    )
    writer.add_file(
        "network/a.bin", b"1", media_type="application/octet-stream", role="network-raw"
    )
    with pytest.raises(BundleError, match="letter case"):
        writer.add_file(
            "network/A.bin", b"1", media_type="application/octet-stream", role="network-raw"
        )
    assert [entry["path"] for entry in writer.file_list()] == ["network/a.bin"]


def rewrite_manifest(bundle: Bundle, files: list[dict], segments: list[dict]) -> Bundle:
    """Lists ``files`` and ``segments`` with a matching Merkle root, as another writer might."""
    manifest = dict(bundle.manifest, files=files, segments=segments)
    manifest["merkleRoot"] = manifest_root(manifest)
    (bundle.root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return Bundle.open(bundle.root)


# The Merkle root vector of the capture server (track W3, server/internal/bundle/bundle_test.go):
# three files and the metadata leaf.
W3_FILES = {
    "network/tls-clienthello.bin": b"hello",
    "client/signals.jsonl": b'{"id":"env.navigator"}\n',
    "derived/fingerprints.json": b"{}\n",
}
W3_MANIFEST = {
    "bundleVersion": 1,
    "sessionId": "s_8f2c41d0a7e94b1c",
    "createdAt": "2026-12-02T09:15:01.000Z",
    "consentLevel": "T1",
    "sdk": {"version": "0.0.0", "buildHash": "dev"},
    "server": {"version": "0.0.0", "buildHash": "dev"},
    "registryVersion": "0.2.0",
    "collectors": [],
    "files": [
        {
            "path": path,
            "sha256": hashlib.sha256(data).hexdigest(),
            "mediaType": "application/octet-stream",
            "bytes": len(data),
            "role": "network-raw",
        }
        for path, data in sorted(W3_FILES.items())
    ],
}


def test_the_root_binds_the_manifest_through_a_metadata_leaf() -> None:
    meta = "5ec370a140c7aafe94d9c0e7fb9219132f8cba65a0b09302b4734a3b61c9fde7"
    assert metadata_digest(W3_MANIFEST) == meta
    root = "3f53cbfc74e1735d6d6f8ccf6732fffe7131688a67ca80aeee9022b80baecbea"
    assert manifest_root(W3_MANIFEST) == root
    leaves = [(entry["path"], entry["sha256"]) for entry in W3_MANIFEST["files"]]
    assert merkle_root([*leaves, ("manifest.json", meta)]) == root
    # merkleRoot and signature are not part of the metadata leaf.
    signed = W3_MANIFEST | {"merkleRoot": root, "signature": signature(root)}
    assert signed["signature"]["keyId"] == RFC8032_KEY_ID
    assert manifest_root(signed) == root


def test_key_id_follows_the_spec() -> None:
    # docs/specs/evidence-bundle.md: the first 16 lowercase hex characters of the SHA-256 of the
    # raw 32-byte Ed25519 public key, as the capture server's seal.go derives it.
    assert public_key(RFC8032_SEED) == RFC8032_PUBLIC
    assert key_id(RFC8032_PUBLIC) == RFC8032_KEY_ID
    with pytest.raises(BundleError, match="32 bytes"):
        key_id(RFC8032_PUBLIC[:31])


def test_verify_checks_the_signature_against_the_given_key(write_bundle) -> None:
    bundle = write_bundle([make_payload([navigator_result()])])
    unsigned = Bundle.open(bundle.root)
    report = unsigned.verify()
    assert (report.ok, report.signature, report.key_id) == (True, "absent", None)
    # With a key, an unsigned bundle fails: stripping the signature would pass a tampered one.
    report = unsigned.verify(RFC8032_PUBLIC)
    assert (report.signature, [p.kind for p in report.problems]) == (
        "missing",
        ["signature-missing"],
    )

    sign_bundle(bundle.root)
    signed = Bundle.open(bundle.root)
    report = signed.verify()
    assert (report.ok, report.signature, report.key_id) == (True, "unchecked", RFC8032_KEY_ID)
    report = signed.verify(RFC8032_PUBLIC)
    assert (report.ok, report.signature, report.key_id) == (True, "valid", RFC8032_KEY_ID)

    # A key whose id the signature does not name did not make it: reported, not tried.
    other = public_key(OTHER_SEED)
    report = signed.verify(other)
    assert (report.signature, [p.kind for p in report.problems]) == (
        "unknown-key",
        ["signature-unknown-key"],
    )
    assert RFC8032_KEY_ID in report.problems[0].detail
    assert key_id(other) in report.problems[0].detail
    with pytest.raises(BundleError, match="32 bytes"):
        signed.verify(RFC8032_PUBLIC[:31])


@pytest.mark.parametrize(
    ("seed", "members"),
    [
        (OTHER_SEED, {"keyId": RFC8032_KEY_ID}),
        (RFC8032_SEED, {"value": signature("00" * 32)["value"]}),
        (RFC8032_SEED, {"alg": "ed448"}),
        (RFC8032_SEED, {"value": "not base64"}),
    ],
    ids=["another-key-naming-this-one", "another-root", "alg", "not-base64"],
)
def test_verify_rejects_a_signature_by_the_named_key_that_does_not_match(
    write_bundle, seed, members
) -> None:
    bundle = write_bundle([make_payload([navigator_result()])])
    sign_bundle(bundle.root, seed, **members)
    report = Bundle.open(bundle.root).verify(RFC8032_PUBLIC)
    assert (report.signature, report.key_id) == ("invalid", RFC8032_KEY_ID)
    assert [p.kind for p in report.problems] == ["signature-invalid"]


def test_signature_values_are_decoded_as_the_go_verifier_decodes_them(write_bundle) -> None:
    # Go's base64.StdEncoding skips line breaks; both verifiers must judge a bundle alike.
    bundle = write_bundle([make_payload([navigator_result()])])
    manifest = json.loads((bundle.root / "manifest.json").read_text(encoding="utf-8"))
    value = signature(manifest["merkleRoot"])["value"]
    sign_bundle(bundle.root, value=value[:40] + "\r\n" + value[40:])
    assert Bundle.open(bundle.root).verify(RFC8032_PUBLIC).signature == "valid"
    sign_bundle(bundle.root, value=value[:40] + " " + value[40:])
    assert Bundle.open(bundle.root).verify(RFC8032_PUBLIC).signature == "invalid"


@pytest.mark.parametrize(
    "value",
    [
        "ed25519",
        ["ed25519"],
        {"alg": "ed25519", "keyId": RFC8032_KEY_ID, "value": "", "by": "server"},
        {"alg": 25519},
        {"keyId": 1},
        {"alg": "ed25519", "keyId": RFC8032_KEY_ID, "value": None},
        {"alg": "ed25519", "keyId": RFC8032_KEY_ID},
        None,
    ],
    ids=[
        "string",
        "array",
        "unknown-member",
        "number-alg",
        "number-keyid",
        "null-value",
        "no-value",
        "null",
    ],
)
def test_open_refuses_a_signature_that_the_go_decoder_refuses(write_bundle, value) -> None:
    bundle = write_bundle([make_payload([navigator_result()])])
    path = bundle.root / "manifest.json"
    manifest = json.loads(path.read_text(encoding="utf-8"))
    path.write_text(json.dumps(manifest | {"signature": value}), encoding="utf-8")
    with pytest.raises(BundleError, match="signature"):
        Bundle.open(bundle.root)


@pytest.mark.parametrize(
    "forge",
    [
        lambda m: m.update(sessionId="lab_ffffffffffffffff"),
        lambda m: m.update(createdAt="2020-01-01T00:00:00.000Z"),
        lambda m: m.update(origin="visitor", retainUntil="2099-01-01T00:00:00.000Z"),
        lambda m: m.update(consentLevel="T3"),
        lambda m: m["files"][0].update(role="derived-cache"),
        lambda m: m["files"][0].update(mediaType="text/plain"),
        lambda m: m["segments"][0].update(receivedAt="2020-01-01T00:00:00.000Z"),
    ],
)
def test_verify_detects_edited_manifest_fields(write_bundle, forge) -> None:
    bundle = write_bundle([make_payload([navigator_result()])])
    manifest = json.loads((bundle.root / "manifest.json").read_text(encoding="utf-8"))
    forge(manifest)  # an edit that leaves every file and digest as it was
    (bundle.root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    kinds = {problem.kind for problem in Bundle.open(bundle.root).verify().problems}
    assert kinds == {"merkle-mismatch"}


def deep(levels: int) -> str:
    return "[" * levels + "]" * levels


def test_json_nested_deeper_than_64_levels_is_malformed(write_bundle) -> None:
    # Brackets inside a string do not count, and an escaped quote does not end the string.
    assert parse_json('{"a":"' + "[" * 500 + '\\"' + '"}', "x") == {"a": "[" * 500 + '"'}
    assert parse_json(deep(MAX_JSON_DEPTH), "x") is not None
    for levels in (MAX_JSON_DEPTH + 1, 100_000):  # the second would exhaust the stack
        with pytest.raises(BundleError, match="deeper than 64"):
            parse_json(deep(levels), "x")
    # An escaped backslash does end a string: what follows counts.
    with pytest.raises(BundleError, match="deeper than 64"):
        parse_json('["\\\\", ' + deep(MAX_JSON_DEPTH) + "]", "x")
    bundle = write_bundle([make_payload([navigator_result()])])
    signals = bundle.root / "client" / "signals.jsonl"
    signals.write_text('{"raw":' + deep(MAX_JSON_DEPTH) + "}\n", encoding="utf-8")
    with pytest.raises(BundleError, match="nested deeper than 64"):
        bundle.signal_records()
    manifest = bundle.root / "manifest.json"
    manifest.write_text('{"x":' + deep(100_000) + "}", encoding="utf-8")
    with pytest.raises(BundleError, match="deeper than 64"):
        Bundle.open(bundle.root)


def test_bundle_json_files_hold_at_most_64_mib(write_bundle, monkeypatch) -> None:
    assert MAX_JSON_FILE_BYTES == 64 * 1024 * 1024
    bundle = write_bundle([make_payload([navigator_result(), navigator_result("worker")])])
    signals = bundle.read("client/signals.jsonl")
    (envelope,) = [path for path in bundle.file_entries if path.startswith("client/payloads/")]
    envelope_size = len(bundle.read(envelope))
    monkeypatch.setattr(bundle_module, "MAX_JSON_FILE_BYTES", 10)
    assert parse_json(b'"12345678"', "x") == "12345678"
    for text in (b'"123456789"', '"1234567\u00fc"'):  # the str counts in UTF-8 bytes: 11
        with pytest.raises(BundleError, match="11 bytes, more than the 10 bytes"):
            parse_json(text, "x")
    # A JSON Lines file counts as a whole, not line by line.
    assert max(len(line) for line in signals.split(b"\n")) < len(signals) - 1
    monkeypatch.setattr(bundle_module, "MAX_JSON_FILE_BYTES", len(signals))
    assert len(bundle.signal_records()) == 2
    monkeypatch.setattr(bundle_module, "MAX_JSON_FILE_BYTES", len(signals) - 1)
    with pytest.raises(BundleError, match=re.escape("client/signals.jsonl")):
        bundle.signal_records()
    monkeypatch.setattr(bundle_module, "MAX_JSON_FILE_BYTES", envelope_size - 1)
    with pytest.raises(BundleError, match=re.escape(envelope)):
        bundle.payloads()
    manifest = (bundle.root / "manifest.json").read_bytes()
    monkeypatch.setattr(bundle_module, "MAX_JSON_FILE_BYTES", len(manifest) - 1)
    with pytest.raises(BundleError, match="more than"):
        Bundle.open(bundle.root)


def test_client_blobs_are_opaque_bytes_whatever_their_media_type(write_bundle) -> None:
    # Readers check a blob's digest and size only: a JSON blob need not parse or nest within 64.
    bundles = []
    for data in (b"{not json", deep(MAX_JSON_DEPTH + 1).encode()):
        blob = inline_blob(data, "application/json")
        result = navigator_result() | {"blobRefs": [blob["ref"]]}
        bundle = write_bundle([make_payload([result], blobs=[blob])])
        assert not bundle.verify().problems
        assert bundle.signal_records()[0]["blobRefs"] == [blob["ref"]]
        assert bundle.payloads()[0]["blobs"][0]["sha256"] == blob["sha256"]
        bundles.append(bundle)
    assert diff_bundles(*bundles).signals


def test_verify_reports_payload_ids_in_another_spelling(write_bundle) -> None:
    payload = make_payload([navigator_result()], payload_id=PAYLOAD_ID)
    bundle = write_bundle([payload])
    lower, upper = (f"client/payloads/{name}.json" for name in (PAYLOAD_ID, PAYLOAD_ID.upper()))
    data = bundle.read(lower)
    (bundle.root / lower).unlink()
    (bundle.root / upper).write_bytes(data)
    files = [dict(e, path=upper) if e["path"] == lower else e for e in bundle.manifest["files"]]
    segments = [dict(s, payloadId=PAYLOAD_ID.upper()) for s in bundle.manifest["segments"]]
    broken = rewrite_manifest(bundle, files, segments)
    problems = broken.verify().problems
    assert [(p.kind, p.path) for p in problems] == [
        ("bad-payload-id", "manifest.json"),
        ("bad-payload-id", upper),
    ]
    # Such an envelope is not replayed either.
    with pytest.raises(BundleError, match="lowercase UUID"):
        broken.payloads()


def test_verify_reports_paths_that_differ_only_in_letter_case(write_bundle) -> None:
    bundle = write_bundle(
        [make_payload([navigator_result()])], extra={"network/h1-request.bin": b"GET /"}
    )
    entry = next(e for e in bundle.manifest["files"] if e["path"] == "network/h1-request.bin")
    twin = dict(entry, path="network/H1-request.bin")
    # One file on a case-insensitive file system, two on a case-sensitive one.
    (bundle.root / twin["path"]).write_bytes(b"GET /")
    broken = rewrite_manifest(
        bundle, [*bundle.manifest["files"], twin], bundle.manifest["segments"]
    )
    assert [(p.kind, p.path) for p in broken.verify().problems] == [
        ("case-collision", "network/H1-request.bin")
    ]


def test_an_envelope_is_named_after_its_payload(tmp_path: Path) -> None:
    writer = BundleWriter(
        "lab_0123456789abcdef", "2026-12-02T09:15:00Z", "T1", "0.2.0", SDK, SERVER
    )
    other = "0192f4a1-7b3c-7e2d-9a10-000000000000"
    writer.add_segment(PAYLOAD_ID, "heartbeat", "2026-12-02T09:15:00Z")
    writer.add_json(f"client/payloads/{PAYLOAD_ID}.json", {"payloadId": other}, role="client-raw")
    bundle = writer.write(tmp_path / "misnamed")
    (problem,) = bundle.verify().problems
    envelope = f"client/payloads/{PAYLOAD_ID}.json"
    assert str(problem) == f"bad-payload: {envelope}: the envelope holds payloadId '{other}'"
    with pytest.raises(BundleError, match="holds payloadId"):
        bundle.payloads()


def test_client_part_is_the_client_files_and_the_segments(write_bundle) -> None:
    payload = make_payload([navigator_result()], payload_id=PAYLOAD_ID)
    bundle = write_bundle([payload], extra={"network/h1-request.bin": b"GET /"})
    part = client_part(bundle.manifest)
    assert sorted(part) == ["files", "missingBlobs", "segments"]
    assert part["missingBlobs"] == []
    assert sorted(part["files"]) == [f"client/payloads/{PAYLOAD_ID}.json", "client/signals.jsonl"]
    signals = bundle.read("client/signals.jsonl")
    assert part["files"]["client/signals.jsonl"] == {
        "sha256": hashlib.sha256(signals).hexdigest(),
        "bytes": len(signals),
        "mediaType": "application/x-ndjson",
    }
    assert part["segments"] == bundle.manifest["segments"]


def test_visitor_bundles_need_retention(tmp_path: Path) -> None:
    writer = BundleWriter(
        "s_0123456789abcdef", "2026-12-02T09:15:00Z", "T1", "0.2.0", SDK, SERVER, origin="visitor"
    )
    writer.add_file(
        "client/signals.jsonl", b"", media_type="application/x-ndjson", role="client-raw"
    )
    with pytest.raises(BundleError, match="retainUntil"):
        writer.write(tmp_path / "visitor")


def test_open_rejects_non_bundles(tmp_path: Path) -> None:
    with pytest.raises(BundleError, match="not a bundle"):
        Bundle.open(tmp_path)
    (tmp_path / "manifest.json").write_text('{"bundleVersion": 1}')
    with pytest.raises(BundleError, match="lacks the member"):
        Bundle.open(tmp_path)


def test_manifest_text_vectors_are_current() -> None:
    assert VECTORS.read_text(encoding="utf-8") == manifest_text.text()


MANIFEST_TEXT = json.loads(VECTORS.read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", MANIFEST_TEXT["cases"], ids=lambda case: case["name"])
def test_manifest_text_is_judged_like_the_go_verifier(case: dict, tmp_path: Path) -> None:
    # server/internal/replay runs the same vectors (TestManifestTextIsJudgedLikeThePythonTool).
    vector = MANIFEST_TEXT | case  # a case with an envelope has its own files and manifest
    files = {} if case.get("omitFiles") else vector["files"]
    for path, content in files.items():
        (tmp_path / path).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / path).write_bytes(content.encode("utf-8"))
    sealed = vector["manifest"].encode("utf-8")
    (tmp_path / "manifest.json").write_bytes(manifest_text.edited(sealed, case))
    try:
        accepted = Bundle.open(tmp_path).verify().ok
    except ValueError:  # a malformed manifest, or a lone surrogate canonical JSON cannot write
        accepted = False
    assert accepted is case["accept"]


def resealed(bundle: Bundle, **members: object) -> Bundle:
    """The bundle with members of its manifest replaced, or left out for None, and a new root."""
    manifest = {
        name: value for name, value in (bundle.manifest | members).items() if value is not None
    }
    manifest["merkleRoot"] = manifest_root(manifest)
    (bundle.root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return Bundle.open(bundle.root)


def test_verify_reports_a_declared_blob_that_the_bundle_does_not_account_for(write_bundle) -> None:
    # nunchi-dev/nunchi#46: the capture server lists every declared upload it lacks, so a bundle
    # that says nothing of one was altered or written wrongly. Not so for a blobRef that its
    # payload does not declare (test_client_part.py).
    lost = {name: value for name, value in inline_blob(b"lost").items() if name != "data"}
    lost["encoding"] = "upload"
    result = navigator_result() | {"blobRefs": [lost["ref"]]}
    bundle = write_bundle([make_payload([result], blobs=[lost, lost], payload_id=PAYLOAD_ID)])
    assert bundle.verify().ok
    (problem,) = resealed(bundle, missingBlobs=None).verify().problems
    envelope = f"client/payloads/{PAYLOAD_ID}.json"
    assert str(problem) == (
        f"missing-blob: {envelope}: declares blob {lost['sha256']}, neither a file nor in "
        "missingBlobs"
    )


def test_verify_reports_a_blob_that_is_not_the_content_it_is_named_after(write_bundle) -> None:
    # repro-core-r8-2: the name of a blob file is its content address, so one with other content
    # is not the blob that a payload declares.
    declared, other = inline_blob(b"declared", "image/png"), b"something else"
    bundle = write_bundle([make_payload([], blobs=[declared], payload_id=PAYLOAD_ID)])
    path = f"client/blobs/{declared['sha256']}.png"
    (bundle.root / path).write_bytes(other)
    digest = hashlib.sha256(other).hexdigest()
    entry = {"bytes": len(other), "sha256": digest}
    files = [item | entry if item["path"] == path else item for item in bundle.manifest["files"]]
    assert [str(problem) for problem in resealed(bundle, files=files).verify().problems] == [
        f"bad-blob-name: {path}: a blob is named after its sha256, {digest}",
        f"missing-blob: client/payloads/{PAYLOAD_ID}.json: declares blob {declared['sha256']}, "
        "neither a file nor in missingBlobs",
    ]


def test_verify_reports_an_envelope_that_cannot_be_read(write_bundle) -> None:
    # It would hide a blob that the bundle does not account for.
    bundle = write_bundle([make_payload([navigator_result()], payload_id=PAYLOAD_ID)])
    envelope, data = f"client/payloads/{PAYLOAD_ID}.json", b'{"blobs":[],"blobs":[]}'
    (bundle.root / envelope).write_bytes(data)
    entry = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
    files = [
        item | entry if item["path"] == envelope else item for item in bundle.manifest["files"]
    ]
    (problem,) = resealed(bundle, files=files).verify().problems
    assert (problem.kind, problem.path) == ("bad-payload", envelope)
    assert problem.detail == "member 'blobs' appears more than once in an object"


def forged_manifest(genuine: dict, **fields: object) -> dict:
    """A manifest with attacker-chosen metadata and the root and signature of ``genuine``."""
    copied = ("bundleVersion", "createdAt", "registryVersion", "sdk", "server")
    return {name: genuine[name] for name in copied} | {
        "sessionId": "s_attacker_chosen",
        "consentLevel": "T3",
        "origin": "visitor",
        "retainUntil": "2099-01-01T00:00:00.000Z",
        "collectors": [],
        "merkleRoot": genuine["merkleRoot"],
        "signature": genuine["signature"],
        **fields,
    }


def test_a_manifest_that_lists_no_files_is_refused(write_bundle, tmp_path: Path) -> None:
    # repro-core-r4-1: copying the root and signature of a genuine bundle into a manifest that
    # lists no files must not give attacker-chosen metadata a valid signature. The schema
    # (files.minItems 1) and nunchi-replay refuse such a manifest when it is opened.
    bundle = write_bundle([make_payload([navigator_result()])])
    sign_bundle(bundle.root)
    assert Bundle.open(bundle.root).verify(RFC8032_PUBLIC).ok
    genuine = json.loads((bundle.root / "manifest.json").read_text(encoding="utf-8"))
    forged = tmp_path / "forged"
    forged.mkdir()
    (forged / "manifest.json").write_text(json.dumps(forged_manifest(genuine, files=[])))
    with pytest.raises(BundleError, match="lists no files"):
        Bundle.open(forged)


def test_the_root_binds_the_metadata_when_no_listed_path_is_usable(write_bundle) -> None:
    # The metadata leaf is checked even when every listed path is refused, so the stated root and
    # its signature never stand for metadata they do not cover.
    bundle = write_bundle([make_payload([navigator_result()])])
    sign_bundle(bundle.root)
    path = bundle.root / "manifest.json"
    genuine = json.loads(path.read_text(encoding="utf-8"))
    entries = [{**entry, "path": "../" + entry["path"]} for entry in genuine["files"]]
    path.write_text(json.dumps(forged_manifest(genuine, files=entries)), encoding="utf-8")
    report = Bundle.open(bundle.root).verify(RFC8032_PUBLIC)
    kinds = {problem.kind for problem in report.problems}
    assert {"bad-path", "merkle-mismatch"} <= kinds
    assert report.merkle_root is not None and report.merkle_root != genuine["merkleRoot"]
    assert not report.ok


@pytest.mark.parametrize(
    "text",
    [
        b'{"a":1,"a":1}',
        b'{"a":1,"\\u0061":2}',
        b'[{"x":{"b":[],"b":{}}}]',
        '{"files":[],"files":[]}',
    ],
)
def test_repeated_member_names_are_refused(text: bytes | str) -> None:
    # repro-replay-sim-net-r4-1: bundle JSON is I-JSON. json.loads would keep the last copy and
    # encoding/json merges the copies, so the two verifiers would read different values.
    with pytest.raises(BundleError, match="appears more than once"):
        parse_json(text, "x")
    assert parse_json(b'{"a":{"a":1},"b":[{"a":2},{"a":3}]}', "x")["b"][1] == {"a": 3}


def test_a_manifest_with_a_repeated_member_is_refused(write_bundle) -> None:
    bundle = write_bundle([make_payload([navigator_result()])])
    path = bundle.root / "manifest.json"
    text = path.read_text(encoding="utf-8")
    path.write_text('{"segments":[],' + text[1:], encoding="utf-8")
    with pytest.raises(BundleError, match="'segments' appears more than once"):
        Bundle.open(bundle.root)


def test_readers_accept_every_file_within_both_limits(write_bundle) -> None:
    # PR #49: a reader refuses a file past 64 levels or 64 MiB, accepts every file within both, and
    # sets no limit of its own on elements, string length or anything else. This record nests
    # exactly 64 levels, holds more than 2**24 array elements and one string of over 30 MiB, and
    # with its line feed it makes a file of exactly 64 MiB.
    elements = 2**24 + 1
    deep = b"[" * (MAX_JSON_DEPTH - 1) + b"0" + b"]" * (MAX_JSON_DEPTH - 1)
    head = b'{"deep":' + deep + b',"long":"'
    tail = b'","many":[' + b"0," * (elements - 1) + b"0]}\n"
    length = MAX_JSON_FILE_BYTES - len(head) - len(tail)
    data = head + b"x" * length + tail
    assert len(data) == MAX_JSON_FILE_BYTES
    bundle = write_bundle(
        [make_payload([navigator_result()])], extra={"network/signals.jsonl": data}
    )
    assert bundle.verify().ok
    (record,) = bundle.server_records()
    assert len(record["many"]) == elements
    assert len(record["long"]) == length > 30 * 1024 * 1024
    levels, value = 1, record["deep"]
    while isinstance(value, list):
        levels, value = levels + 1, value[0]
    assert levels == MAX_JSON_DEPTH


# missingBlobs as nunchi-dev/nunchi#46 adds it to the schema, which lacks it on main until #46
# merges.
MISSING_BLOBS_46 = {
    "type": "array",
    "items": {
        "type": "object",
        "required": ["sha256", "bytes", "mediaType", "reason"],
        "properties": {
            "sha256": {"type": "string"},
            "bytes": {"type": "integer", "minimum": 0},
            "mediaType": {"type": "string"},
            "reason": {"enum": ["not-received", "rejected"]},
        },
    },
}


def schema_shape(definition: dict, schema: dict) -> object:
    """The shape bundle.py checks for a schema definition: objects by member and requiredness,
    arrays, maps, integers, strings (and string enums), and anything for env."""
    reference = definition.get("$ref", "")
    if reference.startswith("#/$defs/"):
        definition = schema["$defs"][reference.removeprefix("#/$defs/")]
    if "properties" in definition:
        members = {name: schema_shape(d, schema) for name, d in definition["properties"].items()}
        return bundle_module._object(members, *definition.get("required", ()))
    if definition.get("type") == "object":
        return bundle_module._Map(schema_shape(definition["additionalProperties"], schema))
    if definition.get("type") == "array":
        return bundle_module._Array(schema_shape(definition["items"], schema))
    if definition.get("type") == "integer" or isinstance(definition.get("const"), int):
        assert definition.get("minimum", definition.get("const")) >= 0  # as _INTEGER requires
        return bundle_module._INTEGER
    strings = definition.get("enum", [definition.get("const", 0)])
    if definition.get("type") == "string" or all(isinstance(value, str) for value in strings):
        return bundle_module._STRING
    return bundle_module._ANY


def test_the_manifest_shape_is_the_schemas() -> None:
    # repro-core-r5-2, r6-1 and r6-3: Bundle.open checks each member's spelling, type and
    # requiredness as nunchi-replay's contract structs and checks do; the shape must not drift from
    # the schema, missingBlobs included (nunchi-dev/nunchi#46, named here until it merges).
    schema = json.loads(
        (REPO_ROOT / "schemas" / "evidence-bundle.schema.json").read_text(encoding="utf-8")
    )
    schema["properties"].setdefault("missingBlobs", MISSING_BLOBS_46)
    assert schema_shape(schema, schema) == bundle_module._MANIFEST
    reasons = schema["properties"]["missingBlobs"]["items"]["properties"]["reason"]["enum"]
    assert tuple(reasons) == bundle_module.MISSING_REASONS


def test_a_listed_path_that_is_not_a_regular_file_is_not_read(write_bundle) -> None:
    # repro-core-r5-3: only a regular file's size bounds what reading it returns.
    bundle = write_bundle([make_payload([navigator_result()])])
    signals = bundle.root / "client" / "signals.jsonl"
    signals.unlink()
    signals.mkdir()
    refused = re.escape("client/signals.jsonl: not a regular file")
    for read in (bundle.signal_records, lambda: bundle.read("client/signals.jsonl")):
        with pytest.raises(BundleError, match=refused):
            read()
    assert [problem.kind for problem in bundle.verify().problems] == ["not-regular-file"]
    manifest = bundle.root / "manifest.json"
    manifest.unlink()
    manifest.mkdir()
    with pytest.raises(BundleError, match=re.escape("manifest.json: not a regular file")):
        Bundle.open(bundle.root)


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="FIFOs and /dev/zero need a POSIX system")
def test_a_fifo_or_a_device_is_refused_without_waiting_or_reading(write_bundle) -> None:
    # repro-core-r5-3: a FIFO reports size 0 and waits for a writer; /dev/zero reports size 0
    # and never ends. Neither may pass the 64 MiB check.
    bundle = write_bundle([make_payload([navigator_result()])])
    signals = bundle.root / "client" / "signals.jsonl"
    signals.unlink()
    os.mkfifo(signals)
    (envelope,) = [path for path in bundle.file_entries if path.startswith("client/payloads/")]
    (bundle.root / envelope).unlink()
    (bundle.root / envelope).symlink_to("/dev/zero")
    with deadline(10):
        with pytest.raises(BundleError, match="not a regular file"):
            bundle.signal_records()
        with pytest.raises(BundleError, match="not a regular file"):
            bundle.payloads()
        kinds = [problem.kind for problem in bundle.verify().problems]
        assert kinds == ["not-regular-file", "not-regular-file"]
        manifest = bundle.root / "manifest.json"
        manifest.unlink()
        os.mkfifo(manifest)
        with pytest.raises(BundleError, match=re.escape("manifest.json: not a regular file")):
            Bundle.open(bundle.root)
        manifest.unlink()
        manifest.symlink_to("/dev/zero")
        with pytest.raises(BundleError, match=re.escape("manifest.json: not a regular file")):
            Bundle.open(bundle.root)


def test_a_file_that_cannot_be_opened_is_unreadable(write_bundle, monkeypatch) -> None:
    # repro-core-r6-2: any other failure to open a listed file (ENXIO for a socket, ELOOP, EINVAL
    # for a name Windows refuses) is unreadable-file in verify, as nunchi-replay reports it, and a
    # BundleError for the readers, never a traceback.
    bundle = write_bundle([make_payload([navigator_result()])])
    real_open = os.open

    def refuse(path, flags, *args):
        if str(path).endswith("signals.jsonl"):
            raise OSError(errno.ENXIO, os.strerror(errno.ENXIO), str(path))
        return real_open(path, flags, *args)

    monkeypatch.setattr(bundle_module.os, "open", refuse)
    signals = bundle.root / "client" / "signals.jsonl"
    refused = pytest.raises(
        bundle_module.UnreadableFileError, match=re.escape("client/signals.jsonl")
    )
    with refused, bundle_module.open_regular(signals, "client/signals.jsonl"):
        pass
    problems = bundle.verify().problems
    assert [(p.kind, p.path) for p in problems] == [("unreadable-file", "client/signals.jsonl")]
    for read in (bundle.signal_records, lambda: bundle.read("client/signals.jsonl")):
        with pytest.raises(
            bundle_module.UnreadableFileError, match=re.escape("client/signals.jsonl")
        ):
            read()


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="symbolic links need a POSIX system")
def test_a_symbolic_link_loop_is_unreadable(write_bundle) -> None:
    bundle = write_bundle([make_payload([navigator_result()])])
    signals = bundle.root / "client" / "signals.jsonl"
    signals.unlink()
    signals.symlink_to(signals)  # ELOOP
    assert [p.kind for p in bundle.verify().problems] == ["unreadable-file"]
    with pytest.raises(BundleError, match=re.escape("client/signals.jsonl")):
        bundle.signal_records()


def blob_bundle(write_bundle, data: bytes = b"blob") -> tuple[Bundle, str]:
    blob = inline_blob(data)
    result = navigator_result() | {"blobRefs": [blob["ref"]]}
    bundle = write_bundle([make_payload([result], blobs=[blob])])
    (path,) = [p for p, e in bundle.file_entries.items() if e["role"] == "client-blob"]
    return bundle, path


def reopened(bundle: Bundle, path: str, **entry: object) -> Bundle:
    """The bundle opened again after its manifest entry for path was changed."""
    manifest = json.loads((bundle.root / "manifest.json").read_text(encoding="utf-8"))
    for item in manifest["files"]:
        if item["path"] == path:
            item.update(entry)
    (bundle.root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return Bundle.open(bundle.root)


def test_read_returns_a_listed_file_of_its_listed_size_only(write_bundle) -> None:
    # repro-core-r6-4: read() reads no more than the listed size and one byte, and a client blob
    # within the 16 MiB a blob may hold.
    bundle, path = blob_bundle(write_bundle)
    assert bundle.read(path) == b"blob"
    (bundle.root / path).write_bytes(b"blob and more")
    with pytest.raises(BundleError, match="13 bytes, manifest 4"):
        bundle.read(path)
    large = reopened(bundle, path, bytes=bundle_module.MAX_BLOB_BYTES + 1)
    with pytest.raises(BundleError, match="more than the 16777216 a client blob may hold"):
        large.read(path)


def test_running_out_of_memory_is_reported(write_bundle, monkeypatch) -> None:
    # repro-core-r6-4: a file within its limit can still be more than the machine has left for
    # it, or for what its JSON decodes to. That is an error of the file, not a traceback.
    bundle = write_bundle([make_payload([navigator_result()], payload_id=PAYLOAD_ID)])
    signals, envelope = "client/signals.jsonl", f"client/payloads/{PAYLOAD_ID}.json"

    def exhausted(*_: object, **__: object) -> None:
        raise MemoryError

    with monkeypatch.context() as patch:
        patch.setattr(bundle_module.json, "loads", exhausted)
        with pytest.raises(OutOfMemoryError, match=f"{signals}:1: not enough memory to read it"):
            bundle.signal_records()
        # repro-core-r9-1: verify raises as well. Nothing is wrong with the bundle.
        for read in (bundle.payloads, bundle.verify):
            with pytest.raises(OutOfMemoryError, match=f"{envelope}: not enough memory to read it"):
                read()
    with monkeypatch.context() as patch:
        patch.setattr(Bundle, "chunks", exhausted)
        with pytest.raises(OutOfMemoryError, match=f"{signals}: not enough memory to read it"):
            bundle.read(signals)
    with monkeypatch.context() as patch:
        patch.setattr(bundle_module, "canonical_bytes", exhausted)
        with pytest.raises(OutOfMemoryError, match="x: not enough memory to read it"):
            bundle_module._declared_blobs(b"{}", "x")
    with monkeypatch.context() as patch:
        patch.setattr(bundle_module, "check_json_size", exhausted)
        with pytest.raises(OutOfMemoryError, match=f"{signals}: not enough memory to read it"):
            bundle.read_document(signals)


def test_every_listed_file_is_read_up_to_a_limit(write_bundle, monkeypatch) -> None:
    # repro-core-r7-1: the role is the bundle's own word, so a client blob is told by its path as
    # well, and a file that is none has a limit too: the manifest alone must not say how much
    # memory or disk reading the file takes.
    bundle, path = blob_bundle(write_bundle)
    signals = "client/signals.jsonl"
    blob_size, file_size = bundle_module.MAX_BLOB_BYTES + 1, MAX_JSON_FILE_BYTES + 1
    for listed, size, role, limit in (
        (path, blob_size, "client-raw", "more than the 16777216 a client blob may hold"),
        (path, blob_size, "network-raw", "more than the 16777216 a client blob may hold"),
        (signals, blob_size, "client-blob", "more than the 16777216 a client blob may hold"),
        (signals, file_size, "client-raw", "more than the 67108864 a file of a bundle may hold"),
    ):
        with pytest.raises(BundleError, match=limit):
            reopened(bundle, listed, bytes=size, role=role).read(listed)
    # A file as large as its limit is read.
    small, path = blob_bundle(write_bundle)
    monkeypatch.setattr(bundle_module, "MAX_BLOB_BYTES", len(b"blob"))
    assert small.read(path) == b"blob"
    monkeypatch.setattr(bundle_module, "MAX_BLOB_BYTES", len(b"blob") - 1)
    with pytest.raises(BundleError, match="4 bytes, more than the 3 a client blob may hold"):
        small.read(path)


def test_a_file_is_read_in_pieces(write_bundle) -> None:
    data = bytes(range(256)) * 8192 + b"tail"  # 2 MiB and 4 bytes
    bundle, path = blob_bundle(write_bundle, data)
    pieces = list(bundle.chunks(path))
    assert [len(piece) for piece in pieces] == [1 << 20, 1 << 20, 4]
    assert b"".join(pieces) == data == bundle.read(path)


@pytest.mark.parametrize(("content", "read"), [(b"blob and more", 5), (b"bl", 2)])
def test_a_file_that_reads_other_than_its_size_is_refused(
    content: bytes, read: int, write_bundle, monkeypatch
) -> None:
    # As a procfs file does, or one that is written to meanwhile: its size is the listed one, but
    # reading it gives more or fewer bytes.
    bundle, path = blob_bundle(write_bundle)

    @contextmanager
    def opened(target: Path, source: str):
        yield io.BytesIO(content), 4

    monkeypatch.setattr(bundle_module, "open_regular", opened)
    with pytest.raises(BundleError, match=f"{read} bytes read, manifest 4"):
        bundle.read(path)


def test_the_file_entries_are_built_once(write_bundle) -> None:
    # repro-core-r7-3: a manifest can list half a million files, and reading each of them built
    # the whole map twice.
    bundle, path = blob_bundle(write_bundle)
    entries = bundle.file_entries
    assert bundle.read(path) == b"blob"
    assert bundle.file_entries is entries


@pytest.mark.skipif(not Path("/proc/self/status").is_file(), reason="procfs is Linux's")
def test_a_procfs_file_is_read_no_further_than_its_size(write_bundle) -> None:
    # A procfs file is a regular file of size 0 that returns data when read.
    bundle, path = blob_bundle(write_bundle)
    (bundle.root / path).unlink()
    (bundle.root / path).symlink_to("/proc/self/status")
    zero = reopened(bundle, path, bytes=0)
    with pytest.raises(BundleError, match="1 bytes read, manifest 0"):
        zero.read(path)
    assert "size-mismatch" in [p.kind for p in zero.verify().problems]


def test_a_digest_reads_no_further_than_its_limit() -> None:
    # verify hashes at most a file's size and one byte: a procfs file reports size 0 and keeps
    # returning data.
    assert bundle_module._digest_of(io.BytesIO(b"abcdef"), 3) == (
        3,
        hashlib.sha256(b"abc").hexdigest(),
    )
