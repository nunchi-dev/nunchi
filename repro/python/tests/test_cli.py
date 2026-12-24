import base64
import json
from pathlib import Path

import pytest
from conftest import (
    OTHER_SEED,
    RFC8032_KEY_ID,
    RFC8032_PUBLIC,
    make_payload,
    navigator_result,
    public_key,
    sign_bundle,
)

from nunchi_repro.bundle import BundleError, OutOfMemoryError
from nunchi_repro.cli import main
from nunchi_repro.recompute import AnalysisProducer, CommandProducer
from nunchi_repro.runner.host import RunnerError


def test_verify_command(write_bundle, capsys: pytest.CaptureFixture[str]) -> None:
    bundle = write_bundle([make_payload([navigator_result()])])
    assert main(["verify", str(bundle.root)]) == 0
    assert capsys.readouterr().out.startswith("ok:")
    (bundle.root / "client" / "signals.jsonl").write_bytes(b"")
    assert main(["verify", str(bundle.root), "--json"]) == 1
    report = json.loads(capsys.readouterr().out)
    assert report["ok"] is False


def test_verify_command_with_a_key(write_bundle, capsys, tmp_path) -> None:
    bundle = write_bundle([make_payload([navigator_result()])])
    root = str(bundle.root)
    assert main(["verify", root, "--json"]) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["signature"] == "absent"
    assert "keyId" not in report
    assert main(["verify", root, "--pubkey", RFC8032_PUBLIC.hex()]) == 1
    assert "signature-missing" in capsys.readouterr().out

    sign_bundle(bundle.root)
    assert main(["verify", root]) == 0
    assert capsys.readouterr().out.endswith(f", signature unchecked (key {RFC8032_KEY_ID})\n")
    # The key as nunchi-replay verify -pubkey takes it: hex, base64, or a file holding either.
    encoded = base64.b64encode(RFC8032_PUBLIC).decode("ascii")
    key_file = tmp_path / "signing.pub"
    key_file.write_text(encoded + "\n", encoding="utf-8")
    for key in (RFC8032_PUBLIC.hex(), RFC8032_PUBLIC.hex().upper(), encoded, str(key_file)):
        assert main(["verify", root, "--pubkey", key]) == 0
        assert capsys.readouterr().out.endswith(f", signature valid (key {RFC8032_KEY_ID})\n")

    assert main(["verify", root, "--json", "--pubkey", public_key(OTHER_SEED).hex()]) == 1
    report = json.loads(capsys.readouterr().out)
    assert (report["ok"], report["signature"], report["keyId"]) == (
        False,
        "unknown-key",
        RFC8032_KEY_ID,
    )
    assert report["problems"][0].startswith("signature-unknown-key: manifest.json: ")


@pytest.mark.parametrize(
    "key", ["00" * 31, "00" * 33, "not a key", base64.b64encode(bytes(31)).decode("ascii")]
)
def test_verify_command_refuses_a_malformed_key(write_bundle, capsys, key) -> None:
    bundle = write_bundle([make_payload([navigator_result()])])
    assert main(["verify", str(bundle.root), "--pubkey", key]) == 2
    assert "--pubkey: expected a 32-byte Ed25519 key" in capsys.readouterr().err


def test_recompute_command_without_producers(write_bundle, capsys, monkeypatch) -> None:
    # Producers that are not installed, whatever this environment has: once the analysis package
    # provides nunchi_analysis.recompute, the default producer would compute a real document.
    def unavailable(replay_bin: str) -> list:
        replay = CommandProducer("replay", (replay_bin, "{algo}"), ("derived/network.json",))
        return [replay, AnalysisProducer(module="nunchi_repro_tests.no_analysis_here")]

    monkeypatch.setattr("nunchi_repro.cli.default_producers", unavailable)
    bundle = write_bundle(
        [make_payload([navigator_result()])], extra={"derived/fingerprints.json": b"{}\n"}
    )
    args = ["recompute", "--bundle", str(bundle.root), "--replay-bin", "no-such-nunchi-replay"]
    assert main(args) == 0
    out = capsys.readouterr().out
    assert "not-recomputed" in out
    assert main([*args, "--strict"]) == 1


def test_diff_command(write_bundle, capsys) -> None:
    a = write_bundle([make_payload([navigator_result()])])
    b = write_bundle([make_payload([navigator_result(platform="Win32")])])
    assert main(["diff", str(a.root), str(a.root)]) == 0
    capsys.readouterr()
    assert main(["diff", str(a.root), str(b.root)]) == 1
    assert "/raw/platform" in capsys.readouterr().out
    assert main(["diff", str(a.root), str(b.root), "--json"]) == 1
    assert json.loads(capsys.readouterr().out)["identical"] is False


def test_errors_exit_with_status_2(tmp_path, capsys) -> None:
    assert main(["verify", str(tmp_path)]) == 2
    assert "not a bundle" in capsys.readouterr().err


def test_replay_command(write_bundle, capsys, tmp_path) -> None:
    bundle = write_bundle([make_payload([navigator_result()])])
    assert main(["replay", "--bundle", str(bundle.root), "--out", str(tmp_path / "out")]) == 0
    assert "client part identical (2 files)" in capsys.readouterr().out
    assert (tmp_path / "out" / "manifest.json").read_bytes() == (
        bundle.root / "manifest.json"
    ).read_bytes()
    # Raw signals that disagree with the stored payloads are caught.
    (bundle.root / "client" / "signals.jsonl").write_bytes(b"{}\n")
    manifest = json.loads((bundle.root / "manifest.json").read_text())
    for entry in manifest["files"]:
        if entry["path"] == "client/signals.jsonl":
            entry["sha256"] = "0" * 64
    (bundle.root / "manifest.json").write_text(json.dumps(manifest))
    assert main(["replay", "--bundle", str(bundle.root)]) == 1
    assert "differs" in capsys.readouterr().out


def test_replay_command_compares_the_client_part_only(write_bundle, capsys, tmp_path) -> None:
    # Network and derived files, server-side collectors and a session that began before its
    # first payload are outside what envelope replay rebuilds: none of them is a difference.
    bundle = write_bundle(
        [make_payload([navigator_result()]), make_payload([], mode="heartbeat")],
        extra={"network/h1-request.bin": b"GET / HTTP/1.1\r\n", "derived/network.json": b"{}\n"},
    )
    manifest = json.loads((bundle.root / "manifest.json").read_text())
    manifest["createdAt"] = "2026-12-02T09:14:58.500Z"
    manifest["collectors"].append({"id": "net.http.headers", "version": 1})
    manifest["algorithms"] = {"suite": "derive-v1"}
    (bundle.root / "manifest.json").write_text(json.dumps(manifest))
    out = tmp_path / "out"
    assert main(["replay", "--bundle", str(bundle.root), "--out", str(out)]) == 0
    assert "re-ingested 2 segment(s): client part identical (3 files)" in capsys.readouterr().out
    rebuilt = json.loads((out / "manifest.json").read_text())
    assert [entry["path"] for entry in rebuilt["files"]] == sorted(
        entry["path"] for entry in manifest["files"] if entry["path"].startswith("client/")
    )
    assert not (out / "network").exists()
    assert not (out / "derived").exists()
    # A segment whose envelope is gone is a difference in the client part.
    kept = manifest["segments"][0]["payloadId"]
    manifest["files"] = [
        entry
        for entry in manifest["files"]
        if not entry["path"].startswith("client/payloads/") or kept in entry["path"]
    ]
    (bundle.root / "manifest.json").write_text(json.dumps(manifest))
    assert main(["replay", "--bundle", str(bundle.root)]) == 1
    assert "/segments/1: removed" in capsys.readouterr().out


def test_image_command_prints_the_content_tag(capsys) -> None:
    from conftest import REPO_ROOT

    env = REPO_ROOT / "repro" / "envs" / "chromium-linux-swiftshader.yaml"
    assert main(["image", "--env", str(env), "--repo", str(REPO_ROOT)]) == 0
    assert capsys.readouterr().out.strip().startswith("nunchi-repro/chromium:")


def test_verify_command_refuses_a_manifest_that_lists_no_files(write_bundle, capsys, tmp_path):
    # repro-core-r4-1: the root and signature of a genuine bundle under forged metadata.
    bundle = write_bundle([make_payload([navigator_result()])])
    sign_bundle(bundle.root)
    genuine = json.loads((bundle.root / "manifest.json").read_text(encoding="utf-8"))
    forged = {**genuine, "sessionId": "s_attacker_chosen", "consentLevel": "T3", "files": []}
    del forged["segments"]
    (tmp_path / "manifest.json").write_text(json.dumps(forged), encoding="utf-8")
    assert main(["verify", str(tmp_path), "--json", "--pubkey", RFC8032_PUBLIC.hex()]) == 2
    assert "the manifest lists no files" in capsys.readouterr().err


def test_verify_command_escapes_text_from_the_bundle(write_bundle, capsys) -> None:
    # repro-core-r4-2: a keyId or a file name must not rewrite the verdict on a terminal.
    bundle = write_bundle([make_payload([navigator_result()])])
    spoof = "\x1b[2K\x1b[1A\x1b[2K\rok: 1 files, signature valid (key 21fe31dfa154a261"
    sign_bundle(bundle.root, keyId=spoof)
    (bundle.root / "client" / "\u202eevil").write_bytes(b"")  # unlisted
    assert main(["verify", str(bundle.root), "--pubkey", RFC8032_PUBLIC.hex()]) == 1
    out = capsys.readouterr().out
    assert "\x1b" not in out and "\r" not in out and "\u202e" not in out
    assert out.splitlines()[-1].startswith("FAILED: 2 files, merkle root ")
    assert out.endswith(
        "(key \\x1b[2K\\x1b[1A\\x1b[2K\\rok: 1 files, signature valid (key 21fe31dfa154a261)\n"
    )
    assert "unlisted-file: client/\\u202eevil: present but not in the manifest\n" in out
    assert main(["verify", str(bundle.root), "--json"]) == 1
    report = json.loads(capsys.readouterr().out)
    assert report["keyId"] == spoof  # JSON keeps the value, escaped by the encoder


def no_terminal_controls(out: str) -> bool:
    """Whether ``out`` holds no ESC, CR or bidirectional override, and no line that a value from a
    bundle started (the forged verdict below)."""
    raw = any(char in out for char in (chr(27), chr(13), chr(0x202E)))
    return not raw and not any(line.startswith("integrity: ok") for line in out.splitlines())


# ESC [1A ESC [2K CR, a line feed, and a right-to-left override: what a bundle could use to move
# the cursor and print a verdict of its own.
FORGED = chr(27) + "[1A" + chr(27) + "[2K" + chr(13) + chr(10) + "integrity: ok" + chr(0x202E)


def test_recompute_diff_and_replay_escape_text_from_the_bundle(
    write_bundle, capsys, monkeypatch
) -> None:
    # repro-core-r5-1: the text reports print paths, problems, record ids and contexts that come
    # from the bundles; none of them may act on a terminal.
    monkeypatch.setattr("nunchi_repro.cli.default_producers", lambda replay_bin: [])
    bundle = write_bundle([make_payload([navigator_result()])])
    manifest = json.loads((bundle.root / "manifest.json").read_text(encoding="utf-8"))
    manifest["files"].append({**manifest["files"][0], "path": "client/" + FORGED})
    (bundle.root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    assert main(["recompute", "--bundle", str(bundle.root)]) == 1
    out = capsys.readouterr().out
    assert out.startswith("integrity: FAILED") and no_terminal_controls(out)
    assert "bad-path: client/" + chr(92) + "x1b[1A" in out
    # replay: the stored client part lists the path, the rebuilt one does not.
    assert main(["replay", "--bundle", str(bundle.root)]) == 1
    out = capsys.readouterr().out
    assert chr(92) + "x1b[1A" in out and no_terminal_controls(out)
    # diff: a record whose context is the forged text.
    before = write_bundle([make_payload([navigator_result()])])
    after = write_bundle([make_payload([navigator_result(ctx=FORGED)])])
    assert main(["diff", str(before.root), str(after.root)]) == 1
    out = capsys.readouterr().out
    assert "signal env.navigator [" + chr(92) + "x1b[1A" in out and no_terminal_controls(out)


def test_errors_are_printed_escaped(capsys, monkeypatch) -> None:
    # repro-core-r5-1: an error carries text from a bundle (a path, a name), which must not erase
    # "nunchi: error:" and print a verdict of its own.
    def fail(path: str, **options: object) -> None:
        raise BundleError("client/payloads/x" + FORGED)

    monkeypatch.setattr("nunchi_repro.cli.Bundle.open", fail)
    assert main(["verify", "anything"]) == 2
    err = capsys.readouterr().err
    assert err.startswith("nunchi: error: client/payloads/x") and no_terminal_controls(err)


def test_running_out_of_memory_is_an_error(capsys, monkeypatch) -> None:
    # repro-core-r6-4: wherever it happens, the exit status is that of an error, not a traceback's
    # (1, which says that a comparison failed).
    def fail(path: str, **options: object) -> None:
        raise MemoryError

    monkeypatch.setattr("nunchi_repro.cli.Bundle.open", fail)
    assert main(["verify", "anything"]) == 2
    assert capsys.readouterr().err.splitlines() == ["nunchi: error: not enough memory"]


@pytest.mark.parametrize("command", [["verify"], ["verify", "--json"], ["recompute", "--bundle"]])
def test_an_envelope_past_the_memory_is_no_verdict(
    command: list[str], write_bundle, capsys, monkeypatch
) -> None:
    # repro-core-r9-1: an envelope that does not fit in memory is not a bundle that was altered.
    payload = make_payload([navigator_result()])
    bundle = write_bundle([payload])
    loads = json.loads

    def exhausted(text: str, **options: object) -> object:
        if '"payloadVersion"' in text:  # the envelope, and neither the manifest nor the records
            raise MemoryError
        return loads(text, **options)

    with monkeypatch.context() as patch:
        patch.setattr("nunchi_repro.bundle.json.loads", exhausted)
        assert main([*command, str(bundle.root)]) == 2
    out, err = capsys.readouterr()
    envelope = f"client/payloads/{payload['payloadId']}.json"
    assert err.splitlines() == [f"nunchi: error: {envelope}: not enough memory to read it"]
    assert out == ""


@pytest.mark.parametrize(
    ("error", "message"),
    [
        (MemoryError(), "not enough memory"),
        (OutOfMemoryError("x: not enough memory to read it"), "x: not enough memory to read it"),
    ],
    ids=["in the analysis", "in a file it reads"],
)
def test_an_analysis_past_the_memory_is_no_verdict(
    error: Exception, message: str, write_bundle, capsys, monkeypatch
) -> None:
    # repro-core-r10-2: the analysis takes more memory than verify does, so it can run out where
    # the bundle still verifies. That is no bundle whose derived files do not reproduce.
    bundle = write_bundle([make_payload([navigator_result()])])

    def exhausted(source: Path, *, suite: str | None = None) -> None:
        raise error

    monkeypatch.setattr("nunchi_analysis.recompute.recompute", exhausted)
    assert main(["verify", str(bundle.root)]) == 0
    capsys.readouterr()
    assert main(["recompute", "--bundle", str(bundle.root)]) == 2
    out, err = capsys.readouterr()
    assert err.splitlines() == [f"nunchi: error: {message}"]
    assert out == ""


def test_a_runner_error_keeps_its_lines(capsys, monkeypatch) -> None:
    # repro-replay-sim-net-r7-3: what a Docker build or the driver printed comes from the local
    # machine, not from a bundle, and a traceback in one line is hard to read.
    newline, escape = chr(10), chr(27)

    def fail(path: str, **options: object) -> None:
        lines = ("driver failed:", "Traceback (most recent call last):", f"  {escape}[1Aboom")
        raise RunnerError(newline.join(lines))

    monkeypatch.setattr("nunchi_repro.cli.Bundle.open", fail)
    assert main(["verify", "anything"]) == 2
    assert capsys.readouterr().err.splitlines() == [
        "nunchi: error: driver failed:",
        "Traceback (most recent call last):",
        "  " + chr(92) + "x1b[1Aboom",
    ]


@pytest.mark.parametrize("name", ["out.tar.zst", "out.tar"])
def test_run_refuses_an_archive_for_several_bundles_before_starting(
    tmp_path, capsys, monkeypatch, name
) -> None:
    def no_browser(args):
        raise AssertionError("the browser must not start")

    monkeypatch.setattr("nunchi_repro.cli._Context", no_browser)
    out = tmp_path / name
    args = ["run", "--env", "x.yaml", "--runs", "2", "--out", str(out)]
    assert main(args) == 2
    assert "an archive takes one run or a --plan" in capsys.readouterr().err
    assert not out.exists()


def test_a_run_prints_its_network_measurements() -> None:
    from nunchi_repro.cli import describe_network, network_warning

    line = describe_network(
        {
            "fetchMedianMs": 101.24,
            "fetchTimesMs": [99.5, 101.24, 140.0],
            "qdisc": "qdisc netem 8001: root delay 50ms 20ms loss 2%",
            "serverTcp": {"connections": 9, "rttMedianMs": 0.01, "mss": 1248, "totalRetrans": 1},
            "proxyConnections": 9,
        }
    )
    assert line == (
        "fetch median 101.2 ms, 99.5-140.0; server TCP 9 connections, RTT median 0.01 ms, "
        "MSS 1248, 1 retransmissions; proxy 9 connections; "
        "qdisc 'qdisc netem 8001: root delay 50ms 20ms loss 2%'"
    )
    assert describe_network({}) == "nothing measured"
    short = {"serverTcp": {"connections": 8, "expected": 9, "rttMedianMs": 1.23456, "mss": 1248}}
    assert describe_network(short).startswith("server TCP 8 of 9 connections, RTT median 1.235 ms")
    full = {"serverTcp": {"connections": 9, "expected": 9, "rttMedianMs": 0.01, "mss": 1248}}
    assert describe_network(full).startswith("server TCP 9 connections")
    assert network_warning(short) == (
        "the server recorded 8 of 9 timed connections; the others did not finish within 5 s"
    )
    assert network_warning(full) is None
    assert network_warning({}) is None
