import json
import subprocess
from pathlib import Path
from typing import Any

import pytest
from conftest import REPO_ROOT, navigator_result

from nunchi_repro.canonical import sha256_hex
from nunchi_repro.envspec import EnvSpec, EnvSpecError
from nunchi_repro.runner.host import (
    Image,
    RunnerError,
    ensure_image,
    find_image,
    find_repo_root,
    run_job,
    run_local_job,
    sdk_build,
    sdk_payload,
)

ENV = EnvSpec.load(REPO_ROOT / "repro" / "envs" / "chromium-linux-swiftshader.yaml")
SUMMARY = {
    "userAgent": "Mozilla/5.0",
    "platform": "Linux x86_64",
    "languages": ["en-US"],
    "timeZone": "UTC",
    "screen": [1920, 1080, 24],
    "devicePixelRatio": 1,
    "hardwareConcurrency": 4,
}


def sdk_output() -> dict[str, Any]:
    window = {
        "ctx": "window",
        "registryVersion": "0.2.0",
        "startedAt": "2026-12-02T09:15:00.100Z",
        "finishedAt": "2026-12-02T09:15:00.200Z",
        "signals": [navigator_result()],
        "skipped": [{"id": "env.uach", "reason": "unsupported"}],
    }
    worker = window | {
        "ctx": "worker",
        "startedAt": "2026-12-02T09:15:00.050Z",
        "finishedAt": "2026-12-02T09:15:00.300Z",
        "signals": [navigator_result("worker")],
    }
    return {"outputs": [window, worker], "envSummary": SUMMARY}


def test_repo_root_and_image_discovery() -> None:
    assert find_repo_root(Path(__file__).parent) == REPO_ROOT
    image = find_image(ENV, REPO_ROOT / "repro" / "images")
    assert image.name == "chromium"
    assert image.channel == "chromium"
    assert image.tag.startswith("nunchi-repro/chromium:")
    assert image.tag == Image.load(image.directory).tag  # content tag is stable


def test_the_pinned_dockerfile_pulls_no_frontend_image() -> None:
    # A "# syntax=" directive makes BuildKit fetch that frontend image on every build, outside
    # the digest pins and the content tag.
    image = find_image(ENV, REPO_ROOT / "repro" / "images")
    for line in (image.directory / "Dockerfile").read_text(encoding="utf-8").splitlines():
        if not line.startswith("#"):
            break  # parser directives can only appear among the leading comment lines
        assert not line.lower().replace(" ", "").startswith("#syntax="), line


def test_context_digest_ignores_docs_but_not_inputs(tmp_path: Path) -> None:
    (tmp_path / "image.yaml").write_text("name: x\nenvs: [e]\n")
    (tmp_path / "Dockerfile").write_text("FROM scratch\n")
    image = Image.load(tmp_path)
    before = image.context_digest()
    (tmp_path / "README.md").write_text("docs")
    (tmp_path / "image.yaml").write_text("name: x\nenvs: [e]\ncpus: 2\n")
    assert image.context_digest() == before
    (tmp_path / "Dockerfile").write_text("FROM scratch\nLABEL x=y\n")
    assert image.context_digest() != before


def test_payload_envelope_merges_contexts() -> None:
    sdk = {"version": "0.0.0", "buildHash": "sha256:0123"}
    payload = sdk_payload(sdk_output(), sdk=sdk, origin="http://127.0.0.1:1234")
    assert payload["mode"] == "full"
    assert [s["ctx"] for s in payload["signals"]] == ["window", "worker"]
    # repro-core-r8-1: a skip outside the window names its context.
    skipped = [
        {"id": "env.uach", "reason": "unsupported"},
        {"ctx": "worker", "id": "env.uach", "reason": "unsupported"},
    ]
    assert payload["skipped"] == skipped
    assert payload["envDigest"] == sha256_hex(SUMMARY)
    assert payload["startedAt"] == "2026-12-02T09:15:00.050Z"
    assert payload["finishedAt"] == "2026-12-02T09:15:00.300Z"
    delta = sdk_payload(sdk_output(), sdk=sdk, origin="o", mode="delta", signals=["env.uach"])
    assert delta["signals"] == []
    assert delta["skipped"] == skipped
    heartbeat = sdk_payload(sdk_output(), sdk=sdk, origin="o", mode="heartbeat")
    assert heartbeat["signals"] == []
    assert "skipped" not in heartbeat


def test_sdk_build_hashes_the_dist(tmp_path: Path) -> None:
    dist = tmp_path / "dist"
    with pytest.raises(RunnerError, match="no SDK build"):
        sdk_build(dist, REPO_ROOT / "packages" / "sdk" / "package.json")
    dist.mkdir()
    (dist / "index.js").write_text("export {};")
    build = sdk_build(dist, REPO_ROOT / "packages" / "sdk" / "package.json")
    assert build["version"] == "0.0.0"
    assert build["buildHash"].startswith("sha256:")


class FakeDocker:
    """Records docker invocations; `run` writes the result file into the mounted work dir."""

    def __init__(self, result: dict[str, Any], *, image_exists: bool = True) -> None:
        self.result = result
        self.image_exists = image_exists
        self.commands: list[list[str]] = []

    def __call__(self, command: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        self.commands.append(command)
        if command[1:3] == ["image", "inspect"]:
            code = 0 if self.image_exists else 1
            return subprocess.CompletedProcess(command, code, "sha256:feed\n", "")
        if command[1] == "build":
            self.image_exists = True
            return subprocess.CompletedProcess(command, 0, "", "")
        mount = next(c for c in command if c.endswith("target=/work"))
        work = Path(mount.split("source=", 1)[1].split(",", 1)[0])
        job = json.loads((work / "job.json").read_text())
        assert job["runs"] == 3
        (work / "result.json").write_text(json.dumps(self.result))
        return subprocess.CompletedProcess(command, 0, "", "")


def test_ensure_image_builds_only_when_missing() -> None:
    image = find_image(ENV, REPO_ROOT / "repro" / "images")
    docker = FakeDocker({}, image_exists=False)
    assert ensure_image(image, runner=docker) == "sha256:feed"
    assert [c[1] for c in docker.commands] == ["image", "build", "image"]
    docker.commands.clear()
    ensure_image(image, runner=docker)
    assert [c[1] for c in docker.commands] == ["image"]


def test_run_job_isolates_the_container(tmp_path: Path) -> None:
    image = find_image(ENV, REPO_ROOT / "repro" / "images")
    (tmp_path / "index.js").write_text("export {};")
    docker = FakeDocker({"runtime": {}, "origin": "http://127.0.0.1:1", "runs": []})
    result = run_job(
        ENV,
        image,
        image.tag,
        repo_root=REPO_ROOT,
        probes=[{"kind": "sdk", "name": "sdk"}],
        runs=3,
        sdk_dist=tmp_path,
        runner=docker,
    )
    assert result["runs"] == []
    (command,) = docker.commands
    assert command[command.index("--network") + 1] == "none"
    assert command[command.index("--cpuset-cpus") + 1] == "0-3"
    mounts = [c for c in command if c.startswith("type=bind")]
    assert all(m.endswith(",readonly") for m in mounts if "target=/work" not in m)
    assert "TZ=UTC" in command


def test_run_job_surfaces_driver_errors(tmp_path: Path) -> None:
    image = find_image(ENV, REPO_ROOT / "repro" / "images")
    docker = FakeDocker({"error": "Traceback: boom"})
    with pytest.raises(RunnerError, match="boom"):
        run_job(
            ENV,
            image,
            image.tag,
            repo_root=REPO_ROOT,
            probes=[],
            runs=3,
            sdk_dist=tmp_path,
            runner=docker,
        )


def test_tool_output_is_decoded_as_utf8() -> None:
    # Windows consoles default to a legacy code page (cp949, cp1252); docker build prints UTF-8.
    seen: list[dict[str, Any]] = []

    def runner(command: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen.append(kwargs)
        return subprocess.CompletedProcess(command, 0, "sha256:feed\n", "")

    ensure_image(find_image(ENV, REPO_ROOT / "repro" / "images"), runner=runner)
    assert seen[0]["encoding"] == "utf-8"
    assert seen[0]["errors"] == "replace"


def test_network_shaping_needs_net_admin_on_loopback_only(tmp_path: Path) -> None:
    image = find_image(ENV, REPO_ROOT / "repro" / "images")
    (tmp_path / "index.js").write_text("export {};")
    docker = FakeDocker({"runtime": {}, "origin": "http://127.0.0.1:1", "runs": []})

    def command_for(network: dict[str, Any] | None) -> list[str]:
        env = EnvSpec.from_dict(ENV.data | {"network": network}) if network else ENV
        docker.commands.clear()
        run_job(
            env,
            image,
            image.tag,
            repo_root=REPO_ROOT,
            probes=[],
            runs=3,
            sdk_dist=tmp_path,
            runner=docker,
        )
        (command,) = docker.commands
        assert command[command.index("--network") + 1] == "none"
        return command

    for shaped in ({"latencyMs": 80}, {"lossPercent": 1}, {"mtu": 1420}):
        command = command_for(shaped)
        assert command[command.index("--cap-add") + 1] == "NET_ADMIN"
    # A proxy alone runs inside the driver and changes nothing in the namespace.
    assert "--cap-add" not in command_for({"proxy": "http"})
    assert "--cap-add" not in command_for(None)


def test_job_carries_the_network_scenario(tmp_path: Path) -> None:
    image = find_image(ENV, REPO_ROOT / "repro" / "images")
    seen: list[dict[str, Any]] = []

    class Recording(FakeDocker):
        def __call__(self, command: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
            mount = next(c for c in command if c.endswith("target=/work"))
            work = Path(mount.split("source=", 1)[1].split(",", 1)[0])
            seen.append(json.loads((work / "job.json").read_text()))
            return super().__call__(command, **kwargs)

    env = EnvSpec.from_dict(ENV.data | {"network": {"latencyMs": 150, "proxy": "http"}})
    run_job(
        env,
        image,
        image.tag,
        repo_root=REPO_ROOT,
        probes=[],
        runs=3,
        sdk_dist=tmp_path,
        runner=Recording({"runtime": {}, "origin": "http://127.0.0.1:1", "runs": []}),
    )
    (job,) = seen
    assert job["engine"] == "chromium"
    assert job["network"] == {
        "netem": {"delayMs": 75, "jitterMs": 0, "lossPercent": 0},
        "proxy": "http",
    }


def test_run_job_refuses_an_image_for_another_engine(tmp_path: Path) -> None:
    firefox = EnvSpec.load(REPO_ROOT / "repro" / "envs" / "firefox-linux-llvmpipe.yaml")
    assert find_image(firefox, REPO_ROOT / "repro" / "images").name == "firefox"
    chromium = find_image(ENV, REPO_ROOT / "repro" / "images")
    with pytest.raises(EnvSpecError, match="engine"):
        run_job(
            firefox,
            chromium,
            chromium.tag,
            repo_root=REPO_ROOT,
            probes=[],
            runs=3,
            sdk_dist=tmp_path,
            runner=FakeDocker({}),
        )


LOCAL = EnvSpec.load(REPO_ROOT / "repro" / "envs" / "chromium-local.yaml")


def test_run_local_job_runs_the_driver_on_the_host(tmp_path: Path) -> None:
    seen: list[tuple[list[str], dict[str, Any], dict[str, Any]]] = []

    def runner(command: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        job_path = Path(command[command.index("--job") + 1])
        seen.append((command, kwargs, json.loads(job_path.read_text())))
        Path(command[command.index("--out") + 1]).write_text(json.dumps({"runs": []}))
        return subprocess.CompletedProcess(command, 0, "", "")

    result = run_local_job(
        LOCAL,
        repo_root=REPO_ROOT,
        probes=[],
        runs=2,
        sdk_dist=tmp_path,
        python="/opt/py/bin/python3",
        runner=runner,
        host=("Linux", "x86_64"),
    )
    assert result == {"runs": []}
    ((command, kwargs, job),) = seen
    assert command[:3] == ["/opt/py/bin/python3", "-m", "nunchi_repro.runner.driver"]
    assert job["port"] == 0  # the host's own network: an ephemeral port
    assert job["cpus"] == 2
    assert job["channel"] is None and job["network"] is None
    assert kwargs["env"]["TZ"] == "UTC"
    assert kwargs["env"]["PYTHONPATH"].endswith("src")


def test_run_local_job_refuses_another_host_or_runner(tmp_path: Path) -> None:
    def never(command: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        raise AssertionError("must not run")

    with pytest.raises(EnvSpecError, match="this host is macos/arm64"):
        run_local_job(
            LOCAL,
            repo_root=REPO_ROOT,
            probes=[],
            runs=2,
            sdk_dist=tmp_path,
            runner=never,
            host=("Darwin", "arm64"),
        )
    with pytest.raises(EnvSpecError, match="local-playwright"):
        run_local_job(
            ENV,
            repo_root=REPO_ROOT,
            probes=[],
            runs=2,
            sdk_dist=tmp_path,
            runner=never,
            host=("Linux", "x86_64"),
        )


def test_env_hardware_cpus_win_over_the_image_default(tmp_path: Path) -> None:
    image = find_image(ENV, REPO_ROOT / "repro" / "images")
    docker = FakeDocker({"runtime": {}, "origin": "http://127.0.0.1:1", "runs": []})
    two = EnvSpec.from_dict(ENV.data | {"hardware": {"cpus": 2}})
    run_job(
        two,
        image,
        image.tag,
        repo_root=REPO_ROOT,
        probes=[],
        runs=3,
        sdk_dist=tmp_path,
        runner=docker,
    )
    (command,) = docker.commands
    assert command[command.index("--cpuset-cpus") + 1] == "0-1"
