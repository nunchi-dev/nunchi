import sys
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path

import pytest
from conftest import make_payload, navigator_result

from nunchi_repro.bundle import Bundle
from nunchi_repro.recompute import (
    AnalysisProducer,
    CommandProducer,
    default_producers,
    parse_algorithm_overrides,
    recompute,
)

FINGERPRINTS = b'{"l1":{"env.navigator":"abc"}}\n'


@dataclass
class FakeProducer:
    files: dict[str, bytes]
    name: str = "fake"
    reason: str | None = None
    seen: list[dict[str, str]] = field(default_factory=list)

    def unavailable(self) -> str | None:
        return self.reason

    def owns(self, path: str) -> bool:
        return path in self.files

    def recompute(self, bundle: Bundle, algorithms: Mapping[str, str]) -> dict[str, bytes]:
        self.seen.append(dict(algorithms))
        return dict(self.files)


def bundle_with_derived(write_bundle, data: bytes = FINGERPRINTS) -> Bundle:
    return write_bundle(
        [make_payload([navigator_result()])], extra={"derived/fingerprints.json": data}
    )


def test_matching_derived_files(write_bundle) -> None:
    bundle = bundle_with_derived(write_bundle)
    producer = FakeProducer({"derived/fingerprints.json": FINGERPRINTS})
    report = recompute(bundle, [producer], algorithms={"l1": "murmur3-v1"})
    assert report.ok(strict=True)
    assert [(f.path, f.status) for f in report.files] == [("derived/fingerprints.json", "match")]
    assert producer.seen == [{"l1": "murmur3-v1"}]


def test_mismatches_are_explained(write_bundle) -> None:
    bundle = bundle_with_derived(write_bundle)
    producer = FakeProducer({"derived/fingerprints.json": b'{"l1":{"env.navigator":"abd"}}\n'})
    report = recompute(bundle, [producer])
    (item,) = report.files
    assert item.status == "mismatch"
    assert [c.path for c in item.changes] == ["/l1/env.navigator"]
    assert not report.ok()


def test_serialisation_only_differences_are_flagged(write_bundle) -> None:
    bundle = bundle_with_derived(write_bundle)
    producer = FakeProducer({"derived/fingerprints.json": b'{ "l1": {"env.navigator": "abc"} }\n'})
    (item,) = recompute(bundle, [producer]).files
    assert item.status == "mismatch"
    assert "serialisation" in item.detail


def test_unavailable_producers_leave_files_unverified(write_bundle) -> None:
    bundle = bundle_with_derived(write_bundle)
    producer = FakeProducer({"derived/fingerprints.json": FINGERPRINTS}, reason="not installed")
    report = recompute(bundle, [producer])
    assert report.unavailable == {"fake": "not installed"}
    assert [f.status for f in report.files] == ["not-recomputed"]
    assert report.ok()
    assert not report.ok(strict=True)


def test_recomputed_files_missing_from_the_bundle_fail(write_bundle) -> None:
    bundle = write_bundle([make_payload([navigator_result()])])
    producer = FakeProducer({"derived/fingerprints.json": FINGERPRINTS})
    report = recompute(bundle, [producer])
    assert [f.status for f in report.files] == ["not-stored"]
    assert not report.ok()


def test_tampered_bundles_fail_integrity(write_bundle) -> None:
    bundle = bundle_with_derived(write_bundle)
    (bundle.root / "client" / "signals.jsonl").write_bytes(b"{}\n")
    report = recompute(bundle, [])
    assert not report.verify.ok
    assert not report.ok()
    assert "integrity: FAILED" in report.render()


def test_out_directory_receives_recomputed_files(write_bundle, tmp_path: Path) -> None:
    bundle = bundle_with_derived(write_bundle)
    producer = FakeProducer({"derived/fingerprints.json": FINGERPRINTS})
    recompute(bundle, [producer], out=tmp_path / "out")
    assert (tmp_path / "out" / "derived" / "fingerprints.json").read_bytes() == FINGERPRINTS


def test_command_producer_runs_an_external_tool(write_bundle, tmp_path: Path) -> None:
    script = tmp_path / "derive.py"
    script.write_text(
        "import pathlib, sys\n"
        "out = pathlib.Path(sys.argv[2])\n"
        "(out / 'derived').mkdir()\n"
        "data = ' '.join(sys.argv[3:]) + chr(10)\n"
        "(out / 'derived' / 'network.json').write_bytes(data.encode())\n"
    )
    bundle = write_bundle([make_payload([])], extra={"derived/network.json": b"ja4=ja4-v1\n"})
    producer = CommandProducer(
        name="replay",
        command=(sys.executable, str(script), "{bundle}", "{out}", "{algo}"),
        patterns=("derived/network.json",),
    )
    report = recompute(bundle, [producer], algorithms={"ja4": "ja4-v1"})
    assert [(f.path, f.status) for f in report.files] == [("derived/network.json", "match")]


def test_failing_commands_are_reported_per_file(write_bundle, tmp_path: Path) -> None:
    bundle = write_bundle([make_payload([])], extra={"derived/network.json": b"{}\n"})
    producer = CommandProducer(
        name="replay",
        command=(sys.executable, "-c", "import sys; sys.exit(3)"),
        patterns=("derived/network.json",),
    )
    (item,) = recompute(bundle, [producer]).files
    assert item.status == "error"
    assert "exited 3" in item.detail


def test_default_producers_report_missing_tools() -> None:
    analysis, replay = default_producers(replay_bin="definitely-not-installed-nunchi-replay")
    assert isinstance(analysis, AnalysisProducer)
    assert analysis.unavailable() is not None  # until track W5 publishes recompute()
    assert replay.unavailable() == "definitely-not-installed-nunchi-replay not found"
    assert analysis.owns("derived/fingerprints.json")
    assert replay.owns("derived/network.json")


def test_algorithm_overrides() -> None:
    assert parse_algorithm_overrides(["ja4=ja4-v2", "l1=murmur3-v1"]) == {
        "ja4": "ja4-v2",
        "l1": "murmur3-v1",
    }
    with pytest.raises(ValueError):
        parse_algorithm_overrides(["ja4"])
