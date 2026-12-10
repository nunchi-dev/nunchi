"""The client part of a bundle, as docs/specs/evidence-bundle.md ("Client files") names its files
and ingest writes them. Ingest can run the same vectors
(repro/fixtures/client-part.vectors.json)."""

import json
import re
from pathlib import Path
from typing import Any

import client_part_vectors
import pytest
from client_part_vectors import VECTORS
from conftest import REPO_ROOT, SERVER, inline_blob, make_payload, navigator_result

from nunchi_repro.assemble import BLOB_EXTENSIONS, assemble, reingest
from nunchi_repro.bundle import Bundle, BundleError, client_part
from nunchi_repro.cli import main
from nunchi_repro.diff import diff_bundles

CASES = json.loads(VECTORS.read_text(encoding="utf-8"))["cases"]
RECEIVED = [f"2026-12-02T09:15:0{second}.000Z" for second in range(3)]
UNDECLARED = "ab" * 32


def test_the_vectors_are_current() -> None:
    assert VECTORS.read_text(encoding="utf-8") == client_part_vectors.text()


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
def test_the_assembler_makes_the_client_part_of_the_vectors(case: dict, tmp_path: Path) -> None:
    writer = assemble(
        [item["payload"] for item in case["payloads"]],
        received_at=[item["receivedAt"] for item in case["payloads"]],
        origin="lab",
        server=SERVER,
    )
    bundle = writer.write(tmp_path / "bundle")
    assert bundle.verify().ok
    for manifest in (bundle.manifest, reingest(bundle).manifest()):
        files = [
            {name: value for name, value in entry.items() if name != "occurrences"}
            for entry in manifest["files"]
        ]
        assert files == case["files"]
        assert manifest["segments"] == case["segments"]
        assert manifest.get("missingBlobs", []) == case["missingBlobs"]


def test_blobs_are_named_as_the_spec_lists_them() -> None:
    spec = (REPO_ROOT / "docs" / "specs" / "evidence-bundle.md").read_text(encoding="utf-8")
    _, heading, section = spec.partition("\n## Client files\n")
    if not heading:
        pytest.skip("the section comes with nunchi-dev/nunchi#32")
    rows = [line.split("|")[1:3] for line in section.split("\n## ")[0].splitlines() if "|" in line]
    listed = {
        media_type: extension.strip(" `")
        for media_types, extension in rows
        for media_type in re.findall("`([^`]+/[^`]+)`", media_types)
    }
    assert listed == BLOB_EXTENSIONS


def test_a_session_without_records_lists_an_empty_record_stream(tmp_path: Path) -> None:
    beats = [make_payload([], mode="heartbeat"), make_payload([], mode="heartbeat")]
    writer = assemble(beats, received_at=RECEIVED[:2], origin="lab", server=SERVER)
    bundle = writer.write(tmp_path / "bundle")
    assert bundle.read("client/signals.jsonl") == b""
    assert bundle.signal_records() == []
    assert bundle.verify().ok
    assert main(["replay", "--bundle", str(bundle.root)]) == 0


def two(first: dict[str, Any], **second: Any) -> list[dict[str, Any]]:
    """Two payloads of a session, the second with other members."""
    return [make_payload([first]), make_payload([navigator_result("worker")]) | second]


# Sessions that ingest took, whose payloads a lab run would refuse: each is refused here unless it
# is already stored. A client chooses all of this, so its bundle must still read and replay.
CLIENTS_OWN = {
    "an undeclared blobRef": (
        [make_payload([navigator_result() | {"blobRefs": [UNDECLARED]}])],
        "references blobs",
    ),
    "a heartbeat with a record": (
        [make_payload([navigator_result()], mode="heartbeat")],
        "carries signals",
    ),
    "two registry versions": (
        two(navigator_result(), registryVersion="0.3.0"),
        "several registry versions",
    ),
    "two versions of a collector": (
        two(navigator_result(), signals=[navigator_result() | {"v": 2}]),
        "recorded with versions 1 and 2",
    ),
    "another size than the blob has": (
        [make_payload([], blobs=[inline_blob(b"blob") | {"bytes": 5}])],
        "does not match",
    ),
}


@pytest.mark.parametrize(("payloads", "refusal"), CLIENTS_OWN.values(), ids=CLIENTS_OWN)
def test_a_stored_bundle_replays_whatever_its_client_sent(
    payloads: list[dict], refusal: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # nunchi-dev/nunchi#46: a blobRef that is neither a file nor in missingBlobs is a gap of that
    # one record. No reader rejects the bundle for it: the client chose the digest, and could
    # otherwise make its own bundle unreadable. The same goes for the rest.
    arguments = {"received_at": RECEIVED[: len(payloads)], "origin": "lab", "server": SERVER}
    with pytest.raises(BundleError, match=refusal):
        assemble(payloads, **arguments)
    bundle = assemble(payloads, **arguments, accepted=True).write(tmp_path / "bundle")
    stored = Bundle.open(bundle.root)
    assert stored.verify().ok
    assert client_part(reingest(stored).manifest()) == client_part(stored.manifest)
    assert diff_bundles(stored, stored).identical
    root = str(stored.root)
    for command in (
        ["verify", root],
        ["replay", "--bundle", root],
        ["recompute", "--bundle", root],
    ):
        assert main(command) == 0, capsys.readouterr()
