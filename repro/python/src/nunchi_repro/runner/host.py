"""Host side of the pinned-browser runner: image build, container start, result handling.

The container gets no network (``--network none``): the driver's loopback server is the only
origin the browser can reach. The package source, the harness page, the SDK build under test and
vendored probe scripts are mounted read-only; results come back through a work directory.
"""

from __future__ import annotations

import hashlib
import json
import os
import platform
import subprocess
import tempfile
import uuid
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

from nunchi_repro.canonical import sha256_hex
from nunchi_repro.envspec import EnvSpec, EnvSpecError

__all__ = [
    "Image",
    "RunnerError",
    "find_image",
    "find_repo_root",
    "run_job",
    "run_local_job",
    "sdk_build",
    "sdk_payload",
]

Runner = Callable[..., subprocess.CompletedProcess[str]]


class RunnerError(RuntimeError):
    """Raised when the image cannot be built or a run fails."""


def find_repo_root(start: Path | None = None) -> Path:
    """The repository root: the nearest ancestor holding ``registry/signals.yaml``."""
    here = (start or Path.cwd()).resolve()
    for candidate in (here, *here.parents):
        if (candidate / "registry" / "signals.yaml").is_file():
            return candidate
    raise RunnerError(f"no Nunchi checkout above {here}")


@dataclass(frozen=True)
class Image:
    """A pinned image directory (``repro/images/<name>/``) and the env specs it serves."""

    name: str
    directory: Path
    envs: tuple[str, ...]
    engine: str
    channel: str | None
    cpus: int | None = None

    @classmethod
    def load(cls, directory: Path) -> Image:
        data = yaml.safe_load((directory / "image.yaml").read_text(encoding="utf-8"))
        cpus = data.get("cpus")
        return cls(
            name=str(data["name"]),
            directory=directory,
            envs=tuple(data.get("envs", ())),
            engine=str(data.get("engine", "chromium")),
            channel=data.get("channel"),
            cpus=int(cpus) if cpus is not None else None,
        )

    def context_digest(self) -> str:
        """SHA-256 over the Docker build inputs: the image's content tag.

        Documentation and ``image.yaml`` (runner settings, not build inputs) are left out.
        """
        digest = hashlib.sha256()
        for item in sorted(self.directory.rglob("*")):
            if item.is_file() and item.suffix != ".md" and item.name != "image.yaml":
                relative = item.relative_to(self.directory).as_posix()
                digest.update(relative.encode("utf-8") + b"\0")
                digest.update(hashlib.sha256(item.read_bytes()).digest())
        return digest.hexdigest()

    @property
    def tag(self) -> str:
        return f"nunchi-repro/{self.name}:{self.context_digest()[:16]}"


def find_image(env: EnvSpec, images_root: Path) -> Image:
    for manifest in sorted(images_root.glob("*/image.yaml")):
        image = Image.load(manifest.parent)
        if env.name in image.envs:
            return image
    raise EnvSpecError(f"no image in {images_root} serves environment {env.name!r}")


def ensure_image(image: Image, *, docker: str = "docker", runner: Runner = subprocess.run) -> str:
    """Builds the image unless a build of the same context exists; returns its image ID."""
    inspect = [docker, "image", "inspect", "--format", "{{.Id}}", image.tag]
    found = runner(
        inspect, capture_output=True, text=True, encoding="utf-8", errors="replace", check=False
    )
    if found.returncode == 0:
        return found.stdout.strip()
    build = runner(
        [docker, "build", "--tag", image.tag, str(image.directory)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if build.returncode != 0:
        raise RunnerError(f"docker build failed:\n{build.stderr[-4000:]}")
    found = runner(
        inspect, capture_output=True, text=True, encoding="utf-8", errors="replace", check=False
    )
    if found.returncode != 0:
        raise RunnerError(f"image {image.tag} missing after build")
    return found.stdout.strip()


def sdk_build(dist: Path, package_json: Path) -> dict[str, str]:
    """The SDK build under test: package version and a content hash of its ``dist/``."""
    if not (dist / "index.js").is_file():
        raise RunnerError(f"{dist} holds no SDK build; run `pnpm --filter @nunchi/sdk build` first")
    digest = hashlib.sha256()
    for item in sorted(dist.rglob("*")):
        if item.is_file():
            digest.update(item.relative_to(dist).as_posix().encode("utf-8") + b"\0")
            digest.update(hashlib.sha256(item.read_bytes()).digest())
    version = json.loads(package_json.read_text(encoding="utf-8"))["version"]
    return {"version": str(version), "buildHash": f"sha256:{digest.hexdigest()[:16]}"}


def _mount(source: Path, target: str, *, readonly: bool = True) -> list[str]:
    spec = f"type=bind,source={source.resolve()},target={target}"
    return ["--mount", spec + (",readonly" if readonly else "")]


def run_job(
    env: EnvSpec,
    image: Image,
    image_ref: str,
    *,
    repo_root: Path,
    probes: Sequence[Mapping[str, Any]],
    runs: int,
    sdk_dist: Path,
    vendor: Path | None = None,
    docker: str = "docker",
    runner: Runner = subprocess.run,
    timeout_s: int = 900,
) -> dict[str, Any]:
    """Runs the probes ``runs`` times in fresh browsers inside the pinned image."""
    env.require_runner()
    if env.runner != "docker-playwright":
        raise EnvSpecError(f"{env.name}: runner {env.runner!r} does not use a container image")
    if image.engine != env.engine:
        raise EnvSpecError(
            f"{env.name}: browser {env.browser!r} needs engine {env.engine!r}, "
            f"but image {image.name} runs {image.engine!r}"
        )
    job = _job(env, probes, runs, channel=image.channel)
    job |= {"harness": "/opt/nunchi/harness", "sdk": "/opt/nunchi/sdk"}
    if vendor:
        job["vendor"] = "/opt/nunchi/vendor"
    with tempfile.TemporaryDirectory(prefix="nunchi-run-") as work:
        work_dir = Path(work)
        (work_dir / "job.json").write_text(json.dumps(job), encoding="utf-8")
        command = [docker, "run", "--rm", "--init", "--network", "none", "--shm-size", "1g"]
        cpus = (env.data.get("hardware") or {}).get("cpus") or image.cpus
        if cpus:
            # Chromium derives navigator.hardwareConcurrency from the CPU affinity mask, so a
            # fixed CPU set makes it identical on every host with at least that many CPUs. The env
            # spec's hardware.cpus wins over the image default.
            command += ["--cpuset-cpus", f"0-{int(cpus) - 1}"]
        network = job.get("network") or {}
        if network.get("netem") or network.get("mtu"):
            # tc/netem and the MTU of the container's own loopback: no access to any other
            # network, which --network none keeps out.
            command += ["--cap-add", "NET_ADMIN"]
        command += _mount(repo_root / "repro" / "python" / "src", "/opt/nunchi/py")
        command += _mount(repo_root / "repro" / "harness", "/opt/nunchi/harness")
        command += _mount(sdk_dist, "/opt/nunchi/sdk")
        if vendor:
            command += _mount(vendor, "/opt/nunchi/vendor")
        command += _mount(work_dir, "/work", readonly=False)
        command += ["--env", "PYTHONPATH=/opt/nunchi/py", "--env", "PYTHONDONTWRITEBYTECODE=1"]
        for key, value in sorted(env.container_env().items()):
            command += ["--env", f"{key}={value}"]
        command += [image_ref, "python3", "-m", "nunchi_repro.runner.driver"]
        command += ["--job", "/work/job.json", "--out", "/work/result.json"]
        completed = runner(
            command,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
            timeout=timeout_s,
        )
        result_path = work_dir / "result.json"
        if not result_path.is_file():
            raise RunnerError(
                f"runner produced no result (exit {completed.returncode}):\n"
                f"{completed.stderr[-4000:]}"
            )
        result = json.loads(result_path.read_text(encoding="utf-8"))
    if "error" in result:
        raise RunnerError(f"driver failed:\n{result['error']}")
    return result


HOST_OS = {"Linux": "linux", "Darwin": "macos", "Windows": "windows"}
HOST_ARCH = {"x86_64": "x86_64", "AMD64": "x86_64", "arm64": "arm64", "aarch64": "arm64"}


def _job(
    env: EnvSpec,
    probes: Sequence[Mapping[str, Any]],
    runs: int,
    *,
    channel: str | None,
) -> dict[str, Any]:
    """The driver job both runners share; paths are filled in by the caller."""
    job: dict[str, Any] = {
        "engine": env.engine,
        "channel": channel,
        "launchArgs": env.launch_args(),
        "contextOptions": env.context_options(),
        "runs": runs,
        "probes": list(probes),
        "vendor": None,
        "timeoutMs": 120000,
        "network": env.network_job(),
    }
    prefs = env.firefox_user_prefs()
    if prefs:
        job["firefoxUserPrefs"] = prefs
    display = env.display()
    if display:
        job["display"] = display
    return job


def run_local_job(
    env: EnvSpec,
    *,
    repo_root: Path,
    probes: Sequence[Mapping[str, Any]],
    runs: int,
    sdk_dist: Path,
    vendor: Path | None = None,
    python: str = "python3",
    runner: Runner = subprocess.run,
    timeout_s: int = 900,
    host: tuple[str, str] | None = None,
) -> dict[str, Any]:
    """Runs the probes with the host's own Playwright and browsers (runner local-playwright).

    No container: the browser build, fonts and GPU stack are whatever the host has installed, so
    a run documents the host rather than a pinned image, and only CPU affinity (Linux) and the
    browser context settings are pinned. The loopback server takes an ephemeral port and the
    route gate still blocks every other origin, but the browser shares the host's network
    namespace, so network scenarios are refused.
    """
    env.require_runner()
    if env.runner != "local-playwright":
        raise EnvSpecError(f"{env.name}: runner {env.runner!r} is not local-playwright")
    system, machine = host or (platform.system(), platform.machine())
    family = HOST_OS.get(system, system.lower())
    arch = HOST_ARCH.get(machine, machine)
    declared = env.data["os"]
    if (declared["family"], declared["arch"]) != (family, arch):
        raise EnvSpecError(
            f"{env.name}: declares {declared['family']}/{declared['arch']}, "
            f"but this host is {family}/{arch}"
        )
    # browser "chrome" is the host's installed Google Chrome; otherwise Playwright's own build.
    job = _job(env, probes, runs, channel="chrome" if env.browser == "chrome" else None)
    job |= {
        "harness": str((repo_root / "repro" / "harness").resolve()),
        "sdk": str(sdk_dist.resolve()),
        "vendor": str(vendor.resolve()) if vendor else None,
        "port": 0,
        "cpus": (env.data.get("hardware") or {}).get("cpus"),
    }
    process_env = dict(os.environ) | env.container_env()
    process_env |= {
        "PYTHONPATH": str((repo_root / "repro" / "python" / "src").resolve()),
        "PYTHONDONTWRITEBYTECODE": "1",
    }
    with tempfile.TemporaryDirectory(prefix="nunchi-run-") as work:
        work_dir = Path(work)
        (work_dir / "job.json").write_text(json.dumps(job), encoding="utf-8")
        command = [python, "-m", "nunchi_repro.runner.driver"]
        command += ["--job", str(work_dir / "job.json"), "--out", str(work_dir / "result.json")]
        completed = runner(
            command,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
            timeout=timeout_s,
            env=process_env,
            cwd=work_dir,
        )
        result_path = work_dir / "result.json"
        if not result_path.is_file():
            raise RunnerError(
                f"runner produced no result (exit {completed.returncode}):\n"
                f"{completed.stderr[-4000:]}"
            )
        result = json.loads(result_path.read_text(encoding="utf-8"))
    if "error" in result:
        raise RunnerError(f"driver failed:\n{result['error']}")
    return result


def sdk_payload(
    sdk_output: Mapping[str, Any],
    *,
    sdk: Mapping[str, str],
    origin: str,
    consent_level: str = "T1",
    mode: str = "full",
    sid: str | None = None,
    payload_id: str | None = None,
    nonce: str | None = None,
    signals: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Wraps the SDK output of one page run in a collect payload envelope.

    ``signals`` restricts the payload to some signal ids (a ``delta`` payload); ``heartbeat``
    payloads carry no signals.
    """
    outputs = sdk_output["outputs"]
    if not outputs:
        raise RunnerError("the SDK run produced no outputs")
    results = [result for output in outputs for result in output["signals"]]
    skipped: list[dict[str, Any]] = []
    for output in outputs:
        for item in output["skipped"]:
            # A skip outside the window names its context, or a worker's would say that the window
            # skipped a signal it collected (docs/specs/collect-payload.md, "Signal results").
            entry = item if output["ctx"] == "window" else {"ctx": output["ctx"]} | item
            if entry not in skipped:
                skipped.append(entry)
    if mode == "heartbeat":
        results, skipped = [], []
    elif signals is not None:
        wanted = set(signals)
        results = [result for result in results if result["id"] in wanted]
        skipped = [item for item in skipped if item["id"] in wanted]
    payload: dict[str, Any] = {
        "payloadVersion": 1,
        "sid": sid or f"lab_{uuid.uuid4().hex[:16]}",
        "nonce": nonce or f"n_{uuid.uuid4().hex[:16]}",
        "payloadId": payload_id or str(uuid.uuid4()),
        "attempt": 1,
        "mode": mode,
        "envDigest": sha256_hex(sdk_output["envSummary"]),
        "sdk": dict(sdk),
        "registryVersion": outputs[0]["registryVersion"],
        "consentLevel": consent_level,
        "startedAt": min(output["startedAt"] for output in outputs),
        "finishedAt": max(output["finishedAt"] for output in outputs),
        "page": {"origin": origin, "path": "/index.html"},
        "signals": results,
    }
    if skipped:
        payload["skipped"] = skipped
    # Blobs travel with the payload that references them (inline, ref = sha256), once each.
    referenced = {ref for result in results for ref in result.get("blobRefs", ())}
    blobs: dict[str, dict[str, Any]] = {}
    for output in outputs:
        for blob in output.get("blobs", ()):
            if blob["ref"] in referenced:
                blobs.setdefault(blob["ref"], dict(blob))
    missing = sorted(referenced - blobs.keys())
    if missing:
        raise RunnerError(f"the SDK run returned no blob for blobRefs {missing}")
    if blobs:
        payload["blobs"] = list(blobs.values())
    return payload
