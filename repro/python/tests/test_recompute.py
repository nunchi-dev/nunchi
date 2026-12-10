import json
import os
import subprocess
import sys
import tracemalloc
import types
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path

import pytest
from conftest import SERVER, deadline, make_payload, navigator_result
from nunchi_analysis.recompute import ADAPTERS_FILE, ANOMALIES_FILE, FINGERPRINTS_FILE
from nunchi_analysis.recompute import recompute as analyse

import nunchi_repro.bundle as bundle_module
import nunchi_repro.recompute as recompute_module
from nunchi_repro.assemble import assemble
from nunchi_repro.bundle import Bundle, BundleError, OutOfMemoryError
from nunchi_repro.recompute import (
    AnalysisProducer,
    CommandProducer,
    default_producers,
    parse_algorithm_overrides,
    recompute,
)

FINGERPRINTS = b'{"algorithms":{"l1":"murmur3-v1"},"l1":{"env.navigator":"abc"}}\n'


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
    changed = b'{"algorithms":{"l1":"murmur3-v1"},"l1":{"env.navigator":"abd"}}\n'
    producer = FakeProducer({"derived/fingerprints.json": changed})
    report = recompute(bundle, [producer])
    (item,) = report.files
    assert item.status == "mismatch"
    assert [c.path for c in item.changes] == ["/l1/env.navigator"]
    assert not report.ok()


def test_serialisation_only_differences_are_flagged(write_bundle) -> None:
    bundle = bundle_with_derived(write_bundle)
    spaced = b'{ "algorithms": {"l1": "murmur3-v1"}, "l1": {"env.navigator": "abc"} }\n'
    producer = FakeProducer({"derived/fingerprints.json": spaced})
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


def test_recomputed_files_the_bundle_does_not_store_are_optional_caches(write_bundle) -> None:
    # Derived files are caches (lab bundles and fresh server bundles have none): reported, and a
    # failure only with --strict.
    bundle = write_bundle([make_payload([navigator_result()])])
    producer = FakeProducer({"derived/fingerprints.json": FINGERPRINTS})
    report = recompute(bundle, [producer])
    assert [f.status for f in report.files] == ["not-stored"]
    assert report.ok()
    assert not report.ok(strict=True)


@dataclass
class CrashingProducer(FakeProducer):
    def recompute(self, bundle: Bundle, algorithms: Mapping[str, str]) -> dict[str, bytes]:
        raise RuntimeError("cannot load the bundle")


def test_a_producer_that_raises_fails_the_run_whatever_the_bundle_stores(write_bundle) -> None:
    # The bundle stores none of the producer's files: the error used to vanish and the run passed.
    bundle = write_bundle([make_payload([navigator_result()])])
    report = recompute(bundle, [CrashingProducer({"derived/fingerprints.json": b""}, "analysis")])
    assert report.failed == {"analysis": "RuntimeError: cannot load the bundle"}
    assert not report.ok()
    assert "producer analysis: FAILED (RuntimeError: cannot load the bundle)" in report.render()
    assert report.to_json()["failed"] == report.failed
    # A stored file it owns is also marked.
    stored = bundle_with_derived(write_bundle)
    report = recompute(stored, [CrashingProducer({"derived/fingerprints.json": b""}, "analysis")])
    assert [(f.path, f.status) for f in report.files] == [("derived/fingerprints.json", "error")]
    assert not report.ok()


def test_a_derived_file_past_the_memory_is_no_verdict(write_bundle, monkeypatch) -> None:
    # repro-core-r10-2: read as a file that does not parse, the stored suite would silently be
    # the latest one, and an --algo override that was applied would fail the run as not applied.
    bundle = bundle_with_derived(write_bundle, b'{"suite":"derive-v1"}\n')
    producer = FakeProducer({"derived/fingerprints.json": b'{"suite":"derive-v1"}\n'})
    overrides = {"suite": "derive-v1"}
    assert recompute(bundle, [producer], algorithms=overrides).ok(strict=True)
    loads = json.loads

    def exhausted(text: str, **options: object) -> object:
        if '"suite"' in text:
            raise MemoryError
        return loads(text, **options)

    with monkeypatch.context() as patch:
        patch.setattr("nunchi_repro.bundle.json.loads", exhausted)
        with pytest.raises(OutOfMemoryError):
            AnalysisProducer.suite(bundle, {})
        with pytest.raises(OutOfMemoryError):
            recompute(bundle, [producer], algorithms=overrides)
        # Without an override nothing needs what the recomputed documents record.
        assert recompute(bundle, [producer]).ok(strict=True)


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
    # The tool receives -- before the name=version arguments (end of flags).
    bundle = write_bundle([make_payload([])], extra={"derived/network.json": b"-- ja4=ja4-v1\n"})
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


def test_default_producers_run_the_network_adapters_first() -> None:
    replay, analysis = default_producers(replay_bin="definitely-not-installed-nunchi-replay")
    assert isinstance(analysis, AnalysisProducer)
    assert replay.unavailable() == "definitely-not-installed-nunchi-replay not found"
    assert replay.owns("derived/network.json")
    for path in (FINGERPRINTS_FILE, ANOMALIES_FILE, ADAPTERS_FILE):
        assert analysis.owns(path)
        assert not replay.owns(path)
    assert not analysis.owns("derived/network.json")


def test_the_analysis_of_a_sealed_bundle_recomputes(tmp_path: Path) -> None:
    # The documents of W5's latest suite, sealed as the capture server seals an upload of them.
    payload = make_payload([navigator_result()])
    arguments = {"received_at": ["2026-12-02T09:15:00.000Z"], "origin": "lab", "server": SERVER}
    raw = assemble([payload], **arguments).write(tmp_path / "raw")
    derived = analyse(raw.root)
    writer = assemble([payload], **arguments, algorithms=derived.algorithms())
    for path, data in derived.files().items():
        writer.add_file(path, data, media_type="application/json", role="derived-cache")
    sealed = writer.write(tmp_path / "sealed")
    report = recompute(sealed, [AnalysisProducer()])
    assert report.ok(strict=True)
    assert {item.path: (item.status, item.producer) for item in report.files} == {
        path: ("match", "analysis") for path in (ADAPTERS_FILE, ANOMALIES_FILE, FINGERPRINTS_FILE)
    }


def test_algorithm_overrides() -> None:
    assert parse_algorithm_overrides(["ja4=ja4-v2", "signalHash=signal-hash-v1"]) == {
        "ja4": "ja4-v2",
        "signalHash": "signal-hash-v1",
    }
    assert parse_algorithm_overrides(["derive-v2"]) == {"suite": "derive-v2"}
    for bad in (["ja4"], ["ja4=latest"], ["derive"], ["-out=ja4-v1"], ["=ja4-v1"], ["a b=ja4-v1"]):
        with pytest.raises(ValueError):
            parse_algorithm_overrides(bad)


@pytest.mark.parametrize(
    "algorithms",
    [
        {"-out": "ja4-v1"},
        {"-bundle=/elsewhere": "ja4-v1"},
        {"ja4=x": "ja4-v1"},
        {"ja4 ja3": "ja4-v1"},
        {"ja4\u0000": "ja4-v1"},
        {"ja4": "-out=/tmp/x"},
        {"ja4": 1},
    ],
)
def test_algorithms_from_a_bundle_never_reach_a_command_line_as_flags(
    write_bundle, tmp_path: Path, algorithms: dict
) -> None:
    from nunchi_repro.assemble import assemble

    writer = assemble(
        [make_payload([navigator_result()])],
        received_at=["2026-12-02T09:15:00.000Z"],
        origin="lab",
        server={"version": "test", "buildHash": "test"},
        algorithms=algorithms,
    )
    bundle = writer.write(tmp_path / "hostile")
    producer = FakeProducer({"derived/network.json": b"{}\n"}, name="replay")
    with pytest.raises(ValueError, match="manifest algorithms"):
        recompute(bundle, [producer])
    assert producer.seen == []  # refused before any producer ran
    with pytest.raises(ValueError, match="--algo"):
        recompute(bundle_with_derived(write_bundle), [producer], algorithms={"-out": "ja4-v1"})


# manifest.algorithms of a bundle sealed after an analysis upload: the slots of W5's suite
# (Suite.algorithms(): norm:*, norm:<signal id>, <signal id>:<derived name>, layers), the network
# outputs and suite (docs/specs/evidence-bundle.md: "slot or output name").
ANALYSED_ALGORITHMS = {
    "browserFP": "browser-fp-v1",
    "canonical": "canonical-json-v1",
    "env.screen:browserChrome": "window-chrome-v1",
    "env.screen:taskbarInsets": "screen-insets-v1",
    "ja4": "ja4-v1",
    "norm:*": "norm-generic-v1",
    "norm:env.device-apis": "norm-env.device-apis-v1",
    "norm:env.navigator": "norm-env.navigator-v1",
    "norm:storage.session-correlation": "norm-storage.session-correlation-v1",
    "render.canvas2d:noiseVerdict": "canvas-noise-v1",
    "signalHash": "signal-hash-v1",
    "suite": "derive-v1",
}


def test_analysed_bundles_with_suite_slot_names_recompute(tmp_path: Path) -> None:
    from nunchi_repro.assemble import assemble

    writer = assemble(
        [make_payload([navigator_result()])],
        received_at=["2026-12-02T09:15:00.000Z"],
        origin="lab",
        server={"version": "test", "buildHash": "test"},
        algorithms=ANALYSED_ALGORITHMS,
    )
    bundle = writer.write(tmp_path / "analysed")
    producer = FakeProducer({"derived/fingerprints.json": FINGERPRINTS}, name="analysis")
    report = recompute(
        bundle, [producer], algorithms={"norm:env.navigator": "norm-env.navigator-v2"}
    )
    assert producer.seen == [ANALYSED_ALGORITHMS | {"norm:env.navigator": "norm-env.navigator-v2"}]
    assert report.algorithms["norm:*"] == "norm-generic-v1"
    assert parse_algorithm_overrides(
        ["norm:env.screen=norm-env.screen-v2", "norm:*=norm-x-v2"]
    ) == {
        "norm:env.screen": "norm-env.screen-v2",
        "norm:*": "norm-x-v2",
    }

    calls: list[list[str]] = []

    def runner(args, **_: object) -> subprocess.CompletedProcess[str]:
        calls.append(list(args))
        return subprocess.CompletedProcess(args, 0, "", "")

    CommandProducer(
        "replay", ("nunchi-replay", "{algo}"), ("derived/network.json",), runner
    ).recompute(bundle, ANALYSED_ALGORITHMS)
    assert calls == [
        [
            "nunchi-replay",
            "--",
            *(f"{name}={id_}" for name, id_ in sorted(ANALYSED_ALGORITHMS.items())),
        ]
    ]


def test_the_command_line_ends_flags_before_the_algorithms(write_bundle) -> None:
    calls: list[list[str]] = []

    def runner(args, **_: object) -> subprocess.CompletedProcess[str]:
        calls.append(list(args))
        return subprocess.CompletedProcess(args, 0, "", "")

    (replay,) = default_producers(replay_bin="nunchi-replay")[:1]
    producer = CommandProducer(replay.name, replay.command, replay.patterns, runner)
    producer.recompute(bundle_with_derived(write_bundle), {"ja4": "ja4-v1", "suite": "derive-v1"})
    (args,) = calls
    assert args[:3] == ["nunchi-replay", "recompute", "-bundle"]
    assert args[-3:] == ["--", "ja4=ja4-v1", "suite=derive-v1"]


def test_overrides_that_no_producer_applied_fail_the_run(write_bundle) -> None:
    # The analysis package applies whole suites; a per-slot override reaches no code and used to
    # be reported as if it had produced the match.
    document = b'{"algorithms":{"signalHash":"signal-hash-v1"},"suite":"derive-v1"}\n'
    bundle = bundle_with_derived(write_bundle, document)
    analysis = FakeProducer({"derived/fingerprints.json": document}, name="analysis")
    report = recompute(bundle, [analysis], algorithms={"signalHash": "signal-hash-v2"})
    assert [f.status for f in report.files] == ["match"]
    assert report.not_applied == {"signalHash": "analysis used signal-hash-v1"}
    assert not report.ok()
    assert "override signalHash=signal-hash-v2: NOT applied" in report.render()
    assert report.to_json()["notApplied"] == report.not_applied
    # Applied overrides (a slot or the suite the documents record) pass.
    report = recompute(bundle, [analysis], algorithms={"suite": "derive-v1"})
    assert report.not_applied == {}
    assert report.ok()
    # An override nothing computed: the producer that could have applied it did not run.
    missing = FakeProducer({}, name="replay", reason="nunchi-replay not found")
    report = recompute(bundle, [missing, analysis], algorithms={"ja4": "ja4-v2"})
    assert report.not_applied == {"ja4": "no recomputed document records it (not run: replay)"}
    assert not report.ok()


class FakeDerived:
    """The shape of ``nunchi_analysis.recompute.Derived`` (analysis/docs/api.md)."""

    def __init__(self, files: dict[str, bytes]) -> None:
        self._files = files

    def files(self) -> dict[str, bytes]:
        return dict(self._files)


def fake_analysis(monkeypatch: pytest.MonkeyPatch, seen: list[dict]) -> AnalysisProducer:
    """An analysis module with W5's API that records what it was given."""
    module = types.ModuleType("fake_analysis_recompute")

    def recompute_documents(source: Path, *, suite: str | None = None) -> FakeDerived:
        network = Path(source) / "derived" / "network.json"
        stored = network.read_bytes() if network.is_file() else None
        seen.append({"suite": suite, "network": stored})
        return FakeDerived({"derived/fingerprints.json": b'{"suite":"derive-v1"}\n'})

    module.recompute = recompute_documents  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, module.__name__, module)
    return AnalysisProducer(module=module.__name__)


def test_analysis_reads_the_recomputed_network_outputs(write_bundle, monkeypatch) -> None:
    stored_network = b'{"algorithms":{},"derivedVersion":1,"values":{}}\n'
    recomputed_network = (
        b'{"algorithms":{"ja4":"ja4-v1"},"derivedVersion":1,"values":{"ja4":"x"}}\n'
    )
    bundle = write_bundle(
        [make_payload([navigator_result()])],
        extra={
            "derived/network.json": stored_network,
            "derived/fingerprints.json": b'{"suite":"derive-v1"}\n',
        },
    )
    seen: list[dict] = []
    network = FakeProducer({"derived/network.json": recomputed_network}, name="replay")
    report = recompute(bundle, [network, fake_analysis(monkeypatch, seen)])
    assert seen == [{"suite": "derive-v1", "network": recomputed_network}]
    statuses = {item.path: item.status for item in report.files}
    assert statuses == {"derived/fingerprints.json": "match", "derived/network.json": "mismatch"}
    assert (bundle.root / "derived" / "network.json").read_bytes() == stored_network  # untouched


def test_the_suite_comes_from_overrides_then_the_manifest(write_bundle, monkeypatch) -> None:
    bundle = write_bundle(
        [make_payload([navigator_result()])],
        extra={"derived/fingerprints.json": b'{"suite":"derive-v1"}\n'},
    )
    seen: list[dict] = []
    analysis = fake_analysis(monkeypatch, seen)
    recompute(bundle, [analysis], algorithms={"suite": "derive-v2"})
    assert seen[-1]["suite"] == "derive-v2"
    assert AnalysisProducer.suite(bundle, {}) == "derive-v1"  # recorded in the stored file


def test_the_suite_is_read_from_a_listed_fingerprints_file(write_bundle, monkeypatch) -> None:
    # repro-core-r6-4: a file the manifest does not list is no part of the bundle, and one it
    # lists is read within the limit of a JSON file.
    data = b'{"suite":"derive-v1"}\n'
    unlisted = write_bundle([make_payload([navigator_result()])])
    (unlisted.root / "derived").mkdir()
    (unlisted.root / "derived" / "fingerprints.json").write_bytes(data)
    assert AnalysisProducer.suite(unlisted, {}) is None
    listed = bundle_with_derived(write_bundle, data)
    assert AnalysisProducer.suite(listed, {}) == "derive-v1"
    # A file past the limit is not read at all.
    large = bundle_with_derived(write_bundle, data + b" " * (1 << 22))
    monkeypatch.setattr(bundle_module, "MAX_JSON_FILE_BYTES", 1 << 20)
    tracemalloc.start()
    try:
        assert AnalysisProducer.suite(large, {}) is None
        assert tracemalloc.get_traced_memory()[1] < 1 << 20
    finally:
        tracemalloc.stop()


@dataclass
class ListingProducer(FakeProducer):
    """Records the files in the bundle it is given."""

    listed: list[str] = field(default_factory=list)

    def recompute(self, bundle: Bundle, algorithms: Mapping[str, str]) -> dict[str, bytes]:
        self.listed = sorted(
            item.relative_to(bundle.root).as_posix()
            for item in bundle.root.rglob("*")
            if item.is_file()
        )
        return super().recompute(bundle, algorithms)


def test_the_working_copy_holds_the_manifest_and_the_listed_files(write_bundle) -> None:
    # repro-core-r5-3: the copy a later producer reads holds the manifest and each listed file as
    # it is listed. An unlisted file, a symbolic link to /dev/zero or a FIFO is not copied.
    bundle = bundle_with_derived(write_bundle)
    (bundle.root / "client" / "extra.bin").write_bytes(b"unlisted")
    if hasattr(os, "mkfifo"):
        (bundle.root / "client" / "zero.bin").symlink_to("/dev/zero")
        os.mkfifo(bundle.root / "client" / "fifo.bin")
    first = FakeProducer({"derived/network.json": b"{}\n"}, name="replay")
    second = ListingProducer({"derived/fingerprints.json": FINGERPRINTS}, name="analysis")
    with deadline(30):
        recompute(bundle, [first, second])
    expected = {"manifest.json", "derived/network.json", *bundle.file_entries}
    assert second.listed == sorted(expected)


def test_a_working_copy_is_made_for_a_later_producer_only(write_bundle, monkeypatch) -> None:
    # repro-core-r7-1: after the last producer that can run, nothing reads a copy.
    bundle = bundle_with_derived(write_bundle)
    made = []
    make = recompute_module._working_copy

    def counted(*arguments):
        made.append(arguments)
        return make(*arguments)

    monkeypatch.setattr(recompute_module, "_working_copy", counted)
    analysis = FakeProducer({"derived/fingerprints.json": FINGERPRINTS}, name="analysis")
    absent = FakeProducer({"derived/network.json": b""}, name="absent", reason="not installed")
    for producers in ([absent, analysis], [analysis, absent]):
        assert recompute(bundle, producers).ok()
    assert made == []
    network = FakeProducer({"derived/network.json": b"{}\n"}, name="replay")
    assert recompute(bundle, [network, analysis, absent]).ok()
    assert len(made) == 1


def test_the_working_copy_holds_no_file_in_memory(write_bundle, monkeypatch, tmp_path) -> None:
    bundle = bundle_with_derived(write_bundle)

    def whole(self: Bundle, path: str) -> bytes:
        raise AssertionError(f"{path} was read whole")

    monkeypatch.setattr(Bundle, "read", whole)
    copy = recompute_module._working_copy(bundle, tmp_path / "copy")
    assert copy.verify().ok


def test_the_working_copy_leaves_out_what_does_not_read(
    write_bundle, monkeypatch, tmp_path
) -> None:
    # A manifest can list a file below another file. Nothing is created for a file that does not
    # open, or the copy would fail where the bundle has nothing to copy.
    bundle = write_bundle([make_payload([navigator_result()])])
    manifest = json.loads((bundle.root / "manifest.json").read_text(encoding="utf-8"))
    (signals,) = [f for f in manifest["files"] if f["path"] == "client/signals.jsonl"]
    manifest["files"].append(signals | {"path": "client/signals.jsonl/below"})
    (bundle.root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    listed = Bundle.open(bundle.root)
    copy = recompute_module._working_copy(listed, tmp_path / "copy")
    assert set(copy.iter_disk_files()) == set(bundle.file_entries)

    # A file that changes while it is copied is not left half copied.
    def changing(self: Bundle, path: str):
        yield b"half"
        raise BundleError(f"{path}: 4 bytes read, manifest 8")

    monkeypatch.setattr(Bundle, "chunks", changing)
    copy = recompute_module._working_copy(bundle, tmp_path / "changed")
    assert list(copy.iter_disk_files()) == []
