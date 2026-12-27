import json
import re
from pathlib import Path

import pytest
from conftest import REPO_ROOT, navigator_result
from nunchi_analysis.contract import SIGNALS

from nunchi_repro.golden import (
    HOST_DEPENDENT_RAW,
    UNORDERED_RAW,
    UNPINNED_RAW,
    GoldenError,
    compare,
    golden_record,
    golden_set,
    golden_signal_ids,
    load_fixtures,
    write_fixtures,
)


def sdk_output(ctx: str, signals: list[dict], skipped: list[dict] | None = None) -> dict:
    return {"ctx": ctx, "signals": signals, "skipped": skipped or []}


def test_scope_comes_from_the_generated_metadata() -> None:
    ids = golden_signal_ids()
    assert len(ids) == sum(1 for meta in SIGNALS.values() if meta["golden_fixture"])
    assert all(SIGNALS[i]["repro"] != "statistical" for i in ids)
    assert {i for i, meta in SIGNALS.items() if meta["repro"] == "emulator"} <= set(ids)
    assert "env.navigator" in ids
    assert "audio.offline.compressor" in ids  # raw class, goldenFixture: true


def test_golden_records_drop_timing_and_resolve_blobs() -> None:
    result = navigator_result() | {"blobRefs": ["b0"], "ms": 12.5}
    blobs = {"b0": {"ref": "b0", "sha256": "ab" * 32, "mediaType": "image/png"}}
    record = golden_record(result, blobs)
    assert "ms" not in record.record
    assert record.record["blobs"] == [{"sha256": "ab" * 32, "mediaType": "image/png"}]
    with pytest.raises(GoldenError, match="blob reference"):
        golden_record(result, {})


def test_the_order_in_which_blobs_got_ready_is_not_golden() -> None:
    blobs = {
        ref: {"ref": ref, "sha256": ref, "mediaType": "image/png"} for ref in ("cd" * 32, "ab" * 32)
    }
    records = [
        golden_record(navigator_result() | {"blobRefs": refs}, blobs)
        for refs in (list(blobs), list(reversed(blobs)))
    ]
    assert records[0] == records[1]
    assert [blob["sha256"] for blob in records[0].record["blobs"]] == ["ab" * 32, "cd" * 32]


def test_golden_records_leave_out_what_the_environment_does_not_pin() -> None:
    # Host memory, the clock and the positions of the SDK's code: on another machine, next year or
    # after an edit of the SDK, the same browser reports other values.
    raw = {"deviceMemory": 16, "hardwareConcurrency": 4}
    result = navigator_result() | {"id": "engine.context-consistency", "raw": raw}
    assert golden_record(result).record["raw"] == {"hardwareConcurrency": 4}
    assert result["raw"] == raw == {"deviceMemory": 16, "hardwareConcurrency": 4}  # as it was
    failed = result | {"ok": False, "raw": None}
    assert golden_record(failed).record["raw"] is None
    # Only in the signals listed.
    assert golden_record(result | {"id": "env.navigator"}).record["raw"] == raw


def test_the_sensors_of_the_host_are_not_golden() -> None:
    # repro-core-r10-1: the container sees the host's motion sensors through /sys. A laptop that has
    # one gives readings where the others give an error.
    def recorded(**values: object) -> dict:
        missing = {"sensor": "Magnetometer", "present": False, "policyAllowed": None}
        started = {"sensor": "Gyroscope", "present": True, "policyAllowed": True}
        sensors = [started | values, missing | {"observedHz": None, "error": None}]
        result = navigator_result() | {"id": "hw.generic-sensors", "raw": {"sensors": sensors}}
        record = golden_record(result).record
        assert record["raw"] == {"sensors": [started, missing]}
        return record

    error = {"name": "NotReadableError", "message": "Could not connect to a sensor"}
    assert recorded(observedHz=None, error=error) == recorded(observedHz=160 / 3, error=None)


def test_the_unpinned_members_are_those_of_golden_signals() -> None:
    assert set(UNPINNED_RAW) <= set(golden_signal_ids())
    # The registry names their raw members. PyYAML cannot read it, so it is searched as text.
    registry = (REPO_ROOT / "registry" / "signals.yaml").read_text(encoding="utf-8")
    for signal, paths in UNPINNED_RAW.items():
        entry = registry.partition(f"\n  - id: {signal}\n")[2].partition("\n  - id: ")[0]
        for path in paths:
            member, *nested = path.replace("*/", "").split("/")
            assert f" name: {member}," in entry, (signal, member)
            for name in nested:  # members of an object's items, which its description lists
                assert re.search(rf"description: \"{{[^}}]*\b{name}\b", entry), (signal, name)


def test_lists_an_engine_builds_in_no_fixed_order_are_sorted() -> None:
    # Firefox resolves some globals lazily, so the order Object.getOwnPropertyNames reports varies
    # from one run to the next while the set stays the same.
    first = {"id": "env.api-surface", "ctx": "window", "raw": {"globalInterfaces": ["b", "a"]}}
    second = first | {"raw": {"globalInterfaces": ["a", "b"]}}
    assert golden_record(first, engine="firefox") == golden_record(second, engine="firefox")
    assert golden_record(first, engine="chromium") != golden_record(second, engine="chromium")
    assert golden_record(first).record["raw"] == {"globalInterfaces": ["b", "a"]}
    for signals in UNORDERED_RAW.values():
        assert set(signals) <= set(golden_signal_ids())


def canvas_result(gradient: str) -> dict:
    variants = [
        {"name": "known-answer", "pngSha256": "aa" * 32, "error": None},
        {"name": "gradients-blend", "pngSha256": gradient, "rgbaSha256": gradient[::-1]},
    ]
    blobs = {
        ref: {"ref": ref, "sha256": digest, "mediaType": "image/png"}
        for ref, digest in (("b0", "aa" * 32), ("b1", gradient), ("b2", gradient[::-1]))
    }
    cores = [
        {"name": "known-answer", "sha256": "aa" * 32, "extraChunks": []},
        {"name": "gradients-blend", "sha256": gradient, "extraChunks": []},
    ]
    raw = {"variants": variants, "pngCore": cores}
    result = {"id": "render.canvas2d", "ctx": "window", "ok": True, "raw": raw}
    return result | {"blobRefs": list(blobs)}, blobs


def test_scenes_an_engine_draws_by_the_host_cpu_are_not_golden_for_it() -> None:
    # repro-core-r11-1: Firefox's software canvas follows the host's vector instructions in the
    # gradients-blend scene; the scene stays in the record by name, without its pixels.
    intel, amd = canvas_result("12" * 32), canvas_result("34" * 32)
    firefox = [golden_record(*run, engine="firefox").record for run in (intel, amd)]
    assert firefox[0] == firefox[1]
    assert firefox[0]["raw"]["variants"][1] == {"name": "gradients-blend"}
    assert firefox[0]["raw"]["variants"][0]["pngSha256"] == "aa" * 32
    # The scene's PNG core is the same bytes as its PNG, so it goes too.
    assert firefox[0]["raw"]["pngCore"][1] == {"name": "gradients-blend", "extraChunks": []}
    assert firefox[0]["raw"]["pngCore"][0]["sha256"] == "aa" * 32
    assert firefox[0]["blobs"] == [{"sha256": "aa" * 32, "mediaType": "image/png"}]
    # Chromium and WebKit draw the same scene alike on both hosts, so their records keep it.
    chromium = [golden_record(*run, engine="chromium").record for run in (intel, amd)]
    assert chromium[0] != chromium[1]
    assert len(chromium[0]["blobs"]) == 3
    for signals in HOST_DEPENDENT_RAW.values():
        assert set(signals) <= set(golden_signal_ids())


def test_runs_on_one_host_compare_the_host_dependent_members_too() -> None:
    # repro-core-r11-2: leaving them out of run-to-run comparisons would hide a scene that differs
    # from one session to the next on the same host.
    intel, amd = canvas_result("12" * 32), canvas_result("34" * 32)
    full = [
        golden_record(*run, engine="firefox", host_dependent=True).record for run in (intel, amd)
    ]
    assert full[0] != full[1]
    assert full[0]["raw"]["variants"][1]["pngSha256"] == "12" * 32
    assert len(full[0]["blobs"]) == 3
    outputs = [
        {"ctx": "window", "signals": [run[0]], "blobs": list(run[1].values())}
        for run in (intel, amd)
    ]
    sets = [golden_set([output], engine="firefox", host_dependent=True) for output in outputs]
    assert sets[0].digests() != sets[1].digests()
    fixtures = [golden_set([output], engine="firefox") for output in outputs]
    assert fixtures[0].digests() == fixtures[1].digests()


def test_a_blob_other_raw_values_still_name_stays() -> None:
    same = "aa" * 32
    result, blobs = canvas_result(same)
    record = golden_record(result, blobs, engine="firefox").record
    assert record["raw"]["variants"][0]["pngSha256"] == same
    assert [blob["sha256"] for blob in record["blobs"]] == [same, same, same]


def test_the_firefox_fixtures_hold_no_host_dependent_pixels() -> None:
    fixtures = REPO_ROOT / "repro" / "fixtures" / "golden" / "firefox-linux-llvmpipe"
    for path in sorted((fixtures / "render.canvas2d").glob("*.json")):
        variants = json.loads(path.read_text(encoding="utf-8"))["record"]["raw"]["variants"]
        scene = next(variant for variant in variants if variant["name"] == "gradients-blend")
        assert "pngSha256" not in scene and "rgbaSha256" not in scene, path
        record = json.loads(path.read_text(encoding="utf-8"))["record"]
        cores = record["raw"].get("pngCore", [])
        core = next((entry for entry in cores if entry["name"] == "gradients-blend"), {})
        assert "sha256" not in core, path


def test_golden_set_tracks_contexts_skips_and_pending() -> None:
    outputs = [
        sdk_output("window", [navigator_result()], [{"id": "env.uach", "reason": "unsupported"}]),
        sdk_output(
            "worker", [navigator_result("worker")], [{"id": "env.screen", "reason": "context"}]
        ),
    ]
    golden = golden_set(outputs)
    assert set(golden.records) == {
        ("env.navigator", "window"),
        ("env.navigator", "worker"),
        ("env.uach", "window"),
    }
    assert golden.records[("env.uach", "window")].record == {"skipped": "unsupported"}
    assert "env.navigator" not in golden.pending
    assert "env.screen" not in golden.pending  # skipped for its context: a collector exists
    assert "render.canvas2d" in golden.pending


def test_records_outside_the_scope_are_ignored() -> None:
    outputs = [sdk_output("window", [navigator_result() | {"id": "env.hardware"}])]
    assert golden_set(outputs).records == {}


def test_fixtures_round_trip_and_detect_edits(tmp_path: Path) -> None:
    golden = golden_set([sdk_output("window", [navigator_result()])])
    written = write_fixtures(tmp_path, golden, {"env": "test"})
    assert [p.relative_to(tmp_path).as_posix() for p in written] == ["env.navigator/window.json"]
    loaded = load_fixtures(tmp_path)
    assert compare(loaded, golden).ok
    meta = json.loads((tmp_path / "meta.json").read_text())
    assert meta["env"] == "test"
    assert "render.canvas2d" in meta["pending"]

    document = json.loads(written[0].read_text())
    document["record"]["raw"]["platform"] = "edited"
    written[0].write_text(json.dumps(document))
    with pytest.raises(GoldenError, match="edited by hand"):
        load_fixtures(tmp_path)


def test_rewriting_fixtures_removes_stale_ones(tmp_path: Path) -> None:
    both = golden_set(
        [
            sdk_output("window", [navigator_result()]),
            sdk_output("worker", [navigator_result("worker")]),
        ]
    )
    write_fixtures(tmp_path, both, {})
    window_only = golden_set([sdk_output("window", [navigator_result()])])
    write_fixtures(tmp_path, window_only, {})
    assert sorted(p.name for p in tmp_path.glob("*/*.json")) == ["window.json"]


def test_compare_classifies_differences(tmp_path: Path) -> None:
    expected = golden_set(
        [
            sdk_output("window", [navigator_result()]),
            sdk_output("worker", [navigator_result("worker")]),
        ]
    )
    observed = golden_set(
        [
            sdk_output(
                "window",
                [navigator_result(platform="Win32")],
                [{"id": "env.uach", "reason": "unsupported"}],
            )
        ]
    )
    result = compare(expected, observed)
    assert not result.ok
    assert list(result.changed) == [("env.navigator", "window")]
    assert result.missing == (("env.navigator", "worker"),)
    assert result.new == (("env.uach", "window"),)
    assert "CHANGED env.navigator [window]" in result.render()


def test_duplicate_records_in_one_context_are_rejected() -> None:
    with pytest.raises(GoldenError, match="twice"):
        golden_set([sdk_output("window", [navigator_result(), navigator_result()])])
