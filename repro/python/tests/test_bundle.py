import hashlib
import json
from pathlib import Path

import pytest
from conftest import SDK, SERVER, make_payload, navigator_result

from nunchi_repro.bundle import Bundle, BundleError, BundleWriter, merkle_root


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
    (bundle.root / "client" / "signals.jsonl").write_bytes(b"{}\n")
    (bundle.root / "client" / "extra.bin").write_bytes(b"?")
    kinds = {problem.kind for problem in bundle.verify().problems}
    assert kinds == {"size-mismatch", "digest-mismatch", "unlisted-file"}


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
    with pytest.raises(BundleError, match="missing required field"):
        Bundle.open(tmp_path)
