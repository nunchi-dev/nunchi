"""What one bundle gives: the upload's parts, the record, and the process they are computed in."""

from __future__ import annotations

import errno
import json
import sys
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from synthetic import CHROME_WIN_UA, chrome_windows_session, signal
from worker_support import Bundle, bundle, eventually, schema_problems, session_files, tar_of

from nunchi_analysis.contract import SIGNALS
from nunchi_analysis.layers import BROWSER_FP_COMPONENTS, NETWORK_FP_COMPONENTS
from nunchi_analysis.normalize import get_normalizer
from nunchi_analysis.recompute import recompute
from nunchi_analysis.versioning import LATEST_SUITE, get_suite
from nunchi_analysis.worker import result, sandbox
from nunchi_analysis.worker.bundletar import unpack
from nunchi_analysis.worker.result import Analysis, Record, analyse, reduced_params
from nunchi_analysis.worker.sandbox import Failed, Outcome, Sandbox, Stopped

SID = "s_0123456789"
VISITOR = "v_" + "c" * 32
MIB = 1024 * 1024


def unpacked(tmp_path: Path, item: Bundle) -> Path:
    (tmp_path / "bundle.tar").write_bytes(item.tar)
    folder = tmp_path / "bundle"
    unpack(
        tmp_path / "bundle.tar",
        folder,
        session_id=item.sid,
        manifest_digest=item.manifest,
        max_bytes=64 * MIB,
    )
    return folder


def analysed(tmp_path: Path, client: Any = None, stored_id: str | None = None, **fields: Any):
    item = bundle(SID, session_files(client, stored_id), **fields)
    return analyse(unpacked(tmp_path, item))


def anomalies_of(analysis: Analysis) -> list[dict[str, Any]]:
    return json.loads(analysis.parts[result.ANOMALIES_PART])


def test_the_sealed_parts_are_those_of_recompute(tmp_path: Path) -> None:
    folder = unpacked(tmp_path, bundle(SID))
    analysis = analyse(folder)
    sealed = {name: data for name, data in analysis.parts.items() if name.startswith("derived/")}
    assert sealed == recompute(folder).files()
    assert analysis.suite == LATEST_SUITE and set(sealed) == {
        "derived/adapters.json",
        "derived/anomalies.json",
        "derived/fingerprints.json",
    }


def test_the_record_is_of_the_whole_browser(tmp_path: Path) -> None:
    analysis = analysed(tmp_path, stored_id=VISITOR)
    record = analysis.record
    layers = recompute(tmp_path / "bundle").fingerprints["layers"]
    assert record.fingerprints == {name: layers[name]["value"] for name in layers}
    assert record.algorithms["deviceFP"] == "device-fp-v2"
    assert (record.os, record.full, record.automation) == ("windows", True, False)
    assert record.stored_ids == (VISITOR,)
    assert record.observed_at == "2026-12-10T09:00:01.000Z"
    assert record.retain_until == "2099-01-09T09:00:00.000Z"
    assert set(record.parts["browserFP"]) == set(BROWSER_FP_COMPONENTS)
    assert len(record.parts["networkFP"]) == len(NETWORK_FP_COMPONENTS)
    assert record.rules["ua-vs-platform"] == "pass"
    assert Record.from_dict(json.loads(json.dumps(record.as_dict()))) == record


def test_the_parts_name_every_component_of_every_layer(tmp_path: Path) -> None:
    """A component of a new suite must be given to a signal, or its removal would count wrong."""
    layers = recompute(unpacked(tmp_path, bundle(SID))).fingerprints["layers"]
    assert set(layers) == set(result.FINGERPRINTS)
    for name, layer in layers.items():
        signals = result._SIGNAL_OF.get(name)
        assert set(layer["components"]) == set(signals or result.PARTS_OF[name])
    assert {s for signals in result.PARTS_OF.values() for s in signals} <= set(SIGNALS)


def test_the_record_holds_no_raw_value(tmp_path: Path) -> None:
    """And nothing of the signals that are about a visit or a visitor."""
    record = analysed(tmp_path, stored_id=VISITOR).record
    for value in (*record.signals.values(), *record.fingerprints.values()):
        assert value is None or (len(value) == 32 and int(value, 16) >= 0)
    for signal_id in record.signals:
        assert SIGNALS[signal_id]["stability"] != "V"
    for signal_id in ("net.ip.intel", "storage.persistence-audit", "storage.push-endpoint"):
        assert signal_id not in result.RECORDED_SIGNALS and signal_id not in record.signals
    text = json.dumps({**record.as_dict(), "stored_ids": ()})
    for raw in (CHROME_WIN_UA, "203.0.113", "Asia/Seoul", VISITOR):
        assert raw not in text
    shown = repr(record)  # what a log or a traceback would hold
    assert VISITOR not in shown and (record.fingerprints["browserFP"] or "") not in shown


def visit(number: int) -> list[dict[str, Any]]:
    """What a browser sends, with the parts that are others at each visit."""
    offer = (
        f"v=0\r\no=- {7668808786588471078 + number} 2 IN IP4 127.0.0.1\r\na=ice-ufrag:V{number}\r\n"
    )
    sent = [
        signal("engine.timers", {"minStepMs": 0.1, "timeOrigin": 1796973467790.1 + number}),
        signal("env.storage", {"quota": 10737418240 + 2157 * number, "usage": 2157 * number}),
        signal("media.sdp", {"offers": [{"name": "datachannel-av", "sdp": offer}]}),
        signal("audio.live.fft", {"firstCallbackMs": 91.5 + number, "sampleRate": 48000}),
        signal("hw.device-list", {"mediaDevices": [{"deviceId": f"made-up-{number}"}]}),
        signal("hw.generic-sensors", {"sensors": [{"sensor": "Gyroscope", "observedHz": number}]}),
        signal("hw.motion-sensors", {"motionSamples": 88 + number, "motion": f"{number:064}"}),
        signal("hw.pointer", {"pointerKinds": {"mouse": 18 + 3 * number}}),
        signal("env.api-surface", {"globalInterfaces": ["Lock", "Window"][:: 1 - 2 * number]}),
        signal("render.webgpu", {"adapters": [{"features": ["a", "b"][:: 1 - 2 * number]}]}),
        signal("css.nojs-probes", {"loads": [{"type": "hit", "bit": number}]}, ctx="css"),
    ]
    return [*chrome_windows_session(drop=[item["id"] for item in sent]), *sent]


SORTED_SINCE_DERIVE_V3 = {
    "engine.timers",
    "env.api-surface",
    "env.storage",
    "hw.device-list",
    "hw.generic-sensors",
    "hw.motion-sensors",
    "media.sdp",
    "render.webgpu",
}
"""What changes at each visit in them is left out since derive-v3 (issue #84)."""


READ = """
audio.codecs audio.live.props audio.mic-track audio.offline.compressor audio.offline.variants
audio.speech-voices css.layout-defaults css.media-queries css.supports css.system-colors
css.system-fonts engine.context-consistency engine.errors engine.es-features engine.lie-detection
engine.math engine.timers engine.wasm env.api-surface env.auth-payment env.device-apis env.hardware
env.intl env.navigator env.permissions env.privacy-traces env.screen env.storage env.uach
ext.adblock ext.automation hw.device-list hw.generic-sensors hw.motion-sensors hw.screen-details
media.eme media.rtc-capabilities media.sdp media.video-codecs media.webcodecs net.http.headers
net.http2.frames net.tcp.syn net.tls.clienthello render.canvas2d render.domrect-svg render.fonts
render.mathml render.text-metrics render.webgl-image render.webgl-params render.webgpu
"""


def test_every_signal_that_is_recorded_was_looked_at() -> None:
    """For each one that a collector or the capture server sends, somebody must have read whether a
    count, a time, a sample or a random value of the visit is among its values. It is listed in
    ``PER_VISIT`` then, unless its normalizer leaves that out, and above otherwise."""
    implemented = {name for name, meta in SIGNALS.items() if meta["status"] == "implemented"}
    assert implemented & set(result.RECORDED_SIGNALS) == set(READ.split())
    assert set(result.PER_VISIT) <= implemented


NOTHING_HASHED = {
    name
    for name, algo in get_suite().normalizers.items()
    if get_normalizer(algo).hashed == frozenset()
}


def test_a_signal_of_which_nothing_is_hashed_is_not_recorded() -> None:
    """That it came is all that would be compared, and that is of the visit: the first visitors
    after a probe is turned on would each seem to be the only one of their kind."""
    assert {"net.dns.resolver", "net.http3.quic", "media.ice"} <= NOTHING_HASHED
    assert not NOTHING_HASHED & set(result.RECORDED_SIGNALS)


def test_what_is_of_one_visit_is_not_recorded(tmp_path: Path) -> None:
    """Or each would seem to be the only one of its kind (analysis-worker-dataset-1)."""
    records, hashes = [], []
    for number in range(2):
        folder = tmp_path / str(number)
        folder.mkdir()
        records.append(analysed(folder, visit(number)).record)
        found = recompute(folder / "bundle").fingerprints["signals"]
        sent = (set(result.PER_VISIT) - NOTHING_HASHED) | SORTED_SINCE_DERIVE_V3
        contexts = {name: "css" if name.startswith("css.") else "window" for name in sent}
        hashes.append({name: found[name][ctx]["hash"] for name, ctx in contexts.items()})
    for name in set(result.PER_VISIT) - NOTHING_HASHED:
        assert hashes[0][name] != hashes[1][name]  # no normalizer leaves it out, or it may stay
    for name in SORTED_SINCE_DERIVE_V3:
        assert hashes[0][name] == hashes[1][name], name  # the normalizer leaves it out
        assert name in result.RECORDED_SIGNALS and name not in result.PER_VISIT
    for name in result.PER_VISIT:
        assert SIGNALS[name]["stability"] != "V"  # else it need not be listed
        assert name not in result.RECORDED_SIGNALS
    assert records[0].signals == records[1].signals and len(records[0].signals) > 10
    assert not set(result.PER_VISIT) & set(records[0].signals)
    assert set(records[0].signals) >= SORTED_SINCE_DERIVE_V3


def test_a_failed_collector_is_told_from_a_missing_one(tmp_path: Path) -> None:
    record = analysed(tmp_path, chrome_windows_session(drop=["env.intl"])).record
    assert record.signals["render.webgpu"] is None  # it timed out
    assert "env.intl" not in record.signals


@pytest.mark.parametrize(
    ("modes", "full"),
    [(["full"], True), (["delta"], False), (["heartbeat"], False), (["full", "delta"], True)],
)
def test_only_a_full_payload_makes_a_whole_browser(
    tmp_path: Path, modes: list[str], full: bool
) -> None:
    segments = [
        {
            "mode": mode,
            "payloadId": f"0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0{index}",
            "receivedAt": f"2026-12-10T09:00:0{index}.000Z",
        }
        for index, mode in enumerate(modes)
    ]
    record = analysed(tmp_path, segments=segments).record
    assert record.full is full
    assert record.observed_at == segments[-1]["receivedAt"]


def test_a_bundle_without_a_payload_has_no_browser(tmp_path: Path) -> None:
    files = session_files()
    del files["client/signals.jsonl"]
    analysis = analyse(unpacked(tmp_path, bundle(SID, files, segments=[])))
    assert analysis.record.fingerprints["browserFP"] is None
    assert not analysis.record.full
    assert analysis.record.observed_at == "2026-12-10T09:00:00.000Z"


def test_the_anomalies_are_the_evidence_of_the_verdicts(tmp_path: Path) -> None:
    client = chrome_windows_session({"env.navigator": {"webdriver": True}})
    ice = {"candidates": [{"type": "srflx", "address": "198.51.100.77"}]}
    analysis = analysed(tmp_path, [*client, signal("media.ice", ice)])
    items = anomalies_of(analysis)
    assert schema_problems({"items": items, "next": None}, "report-stats", "anomalyPage") == []
    found = {item["finding"]: item for item in items}
    automation = found["automation-detected"]
    assert automation["kind"] == "bot" and automation["browser"] == "Chrome 143"
    assert automation["sessionId"] == SID and automation["os"] == "windows"
    assert analysis.record.automation
    proxy = found["srflx-differs"]
    assert proxy["params"]["srflx"] == ["198.51.100.0/24"]
    assert proxy["params"]["httpIp"].endswith(".0/24")
    verdicts = json.loads(analysis.parts["derived/anomalies.json"])["verdicts"]
    assert len(items) == sum(len(verdict["evidence"]) for verdict in verdicts.values())


def test_a_session_without_anomalies_has_an_empty_list(tmp_path: Path) -> None:
    files = session_files(client=[])
    del files["network/signals.jsonl"], files["derived/network.json"]
    assert anomalies_of(analyse(unpacked(tmp_path, bundle(SID, files)))) == []


def test_addresses_are_reduced_to_networks() -> None:
    params = {
        "httpIp": "203.0.113.9",
        "six": "2001:db8:abcd:12::1",
        "mapped": "::ffff:203.0.113.9",
        "zone": "fe80::1%eth0",
        "srflx": ["203.0.113.9", "198.51.100.1", "203.0.113.200"],
        "words": ["b", "a"],
        "version": "143.0",
        "number": 7,
        "numbers": [2, 1],
        "nothing": None,
    }
    assert reduced_params(params) == {
        "httpIp": "203.0.113.0/24",
        "six": "2001:db8:abcd::/48",
        "mapped": "203.0.113.0/24",
        "zone": "fe80::/48",
        "srflx": ["198.51.100.0/24", "203.0.113.0/24"],
        "words": ["b", "a"],
        "version": "143.0",
        "number": 7,
        "numbers": [2, 1],
        "nothing": None,
    }


# ── The child process ───────────────────────────────────────────────────────────────────────────


@pytest.fixture
def box() -> Iterator[Sandbox]:
    one = Sandbox()
    yield one
    one.close()


def run(box: Sandbox, tmp_path: Path, item: Bundle, timeout: float = 60.0) -> Outcome:
    folder = tmp_path / f"job-{time.monotonic_ns()}"
    folder.mkdir()
    archive = folder / "bundle.tar"
    archive.write_bytes(item.tar)
    return box.analyse(
        archive,
        folder,
        session_id=SID,
        manifest=item.manifest,
        max_bytes=64 * MIB,
        timeout=timeout,
    )


def test_the_child_gives_what_the_analysis_gives(box: Sandbox, tmp_path: Path) -> None:
    item = bundle(SID)
    expected = analyse(unpacked(tmp_path, item))
    for _ in range(2):
        outcome = run(box, tmp_path, item)
        assert outcome.read() == expected.parts
        assert (outcome.record, outcome.suite) == (expected.record, expected.suite)
    assert not list(tmp_path.glob("job-*/bundle.tar"))  # the tar's room is given back


def test_a_bundle_that_takes_too_long_is_given_up(box: Sandbox, tmp_path: Path) -> None:
    big = chrome_windows_session({"env.api-surface": {"windowKeys": ["k"] * 400_000}})
    run(box, tmp_path, bundle(SID))
    child = box._process.pid
    with pytest.raises(Failed) as caught:
        run(box, tmp_path, bundle(SID, session_files(big)), timeout=0.05)
    assert caught.value.reason == "timeout" and caught.value.transient
    assert run(box, tmp_path, bundle(SID)).suite == LATEST_SUITE
    assert box._process.pid != child


def test_a_child_that_dies_is_replaced(box: Sandbox, tmp_path: Path) -> None:
    big = chrome_windows_session({"env.api-surface": {"windowKeys": ["k"] * 400_000}})
    item = bundle(SID, session_files(big))
    box.start()

    def kill() -> None:
        eventually(lambda: list(tmp_path.glob("job-*/bundle")), every=0.001)  # it is at work
        box._process.kill()

    threading.Thread(target=kill).start()
    with pytest.raises(Failed) as caught:
        run(box, tmp_path, item)
    assert caught.value.reason == "crash" and caught.value.transient
    assert run(box, tmp_path, bundle(SID)).suite == LATEST_SUITE
    box._process.kill()
    box._process.join()
    assert run(box, tmp_path, bundle(SID)).suite == LATEST_SUITE


def test_a_child_does_not_live_for_ever(
    box: Sandbox, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(sandbox, "BUNDLES_PER_CHILD", 2)
    children = []
    for _ in range(3):
        box.start()
        children.append(box._process.pid)
        run(box, tmp_path, bundle(SID))
    assert children[0] == children[1] != children[2]


@pytest.mark.parametrize(
    ("files", "fields", "reason"),
    [
        ({"client/payloads/x.json": b"{}"}, {}, "bundle bad-path"),
        ({"client/signals.jsonl": b"not json\n"}, {}, "error BundleFormatError"),
        ({"client/signals.jsonl": b'{"id":"env.intl"}\n'}, {}, "error BundleFormatError"),
        (None, {"createdAt": "yesterday", "segments": []}, "error ValueError"),
    ],
)
def test_a_malformed_bundle_is_refused_for_good(
    box: Sandbox, tmp_path: Path, files: Any, fields: Any, reason: str
) -> None:
    with pytest.raises(Failed) as caught:
        run(box, tmp_path, bundle(SID, files, **fields))
    assert caught.value.reason == reason and not caught.value.transient


def test_what_failed_is_told_without_its_text(box: Sandbox, tmp_path: Path) -> None:
    """A message may quote a raw value."""
    files = {"client/signals.jsonl": b'{"secret-value":1,"secret-value":2}\n'}
    with pytest.raises(Failed) as caught:
        run(box, tmp_path, bundle(SID, files))
    assert "secret" not in str(caught.value)


@pytest.mark.parametrize(
    ("error", "reason"),
    [
        (OSError(errno.ENOSPC, "No space left on device", "a path"), "disk"),
        (OSError(errno.EIO, "Input/output error"), "disk"),
        (OSError(errno.ENAMETOOLONG, "File name too long", "a path"), "error OSError"),
        (FileNotFoundError(errno.ENOENT, "No such file", "a path"), "error FileNotFoundError"),
        (MemoryError(), "memory"),
        (ValueError("a raw value"), "error ValueError"),
    ],
)
def test_what_went_wrong_in_the_child_is_told_apart(error: Exception, reason: str) -> None:
    """What the disk does is no bundle's fault."""
    assert sandbox._failure(error) == reason


def test_a_tar_that_is_none_is_refused(box: Sandbox, tmp_path: Path) -> None:
    item = Bundle(SID, "0" * 64, "", tar_of([("manifest.json", b"{}")]))
    with pytest.raises(Failed) as caught:
        run(box, tmp_path, item)
    assert caught.value.reason == "bundle manifest-digest"


def test_an_analysis_ends_when_the_worker_stops(tmp_path: Path) -> None:
    box = Sandbox(stopping=lambda: True)
    with pytest.raises(Stopped):
        run(box, tmp_path, bundle(SID))
    assert box._process is None


@pytest.mark.skipif(sys.platform != "linux", reason="RLIMIT_AS is Linux's")
def test_a_bundle_that_takes_too_much_memory_is_given_up(tmp_path: Path) -> None:
    many = [{"a": 0}] * 1_000_000
    item = bundle(SID, session_files([*chrome_windows_session(), signal("css.supports", many)]))
    box = Sandbox(memory=400 * MIB)
    try:
        with pytest.raises(Failed) as caught:
            run(box, tmp_path, item, timeout=120)
        assert caught.value.reason in ("memory", "crash") and caught.value.transient
        assert run(box, tmp_path, bundle(SID)).suite == LATEST_SUITE
    finally:
        box.close()
