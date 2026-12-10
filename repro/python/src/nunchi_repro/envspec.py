"""Environment specs (``repro/envs/*.yaml``, schema ``schemas/env-spec.schema.json``).

The JSON Schema is normative and enforced by ``pnpm registry:validate``; this module checks the
fields the runner relies on and translates a spec into browser launch and context settings.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

__all__ = ["EnvSpec", "EnvSpecError", "check_network", "check_observed"]

RUNNERS = frozenset({"docker-playwright", "android-avd", "ios-sim", "real-device"})
IMPLEMENTED_RUNNERS = frozenset({"docker-playwright"})
# Renderer substrings that identify each software GPU backend in WebGL's unmasked renderer.
GPU_RENDERER_MARKERS = {"swiftshader": "SwiftShader", "llvmpipe": "llvmpipe"}


class EnvSpecError(ValueError):
    """Raised for specs the runner cannot use, or environments that drifted from their spec."""


@dataclass(frozen=True)
class EnvSpec:
    data: dict[str, Any]
    path: Path | None = None

    @classmethod
    def load(cls, path: str | Path) -> EnvSpec:
        source = Path(path)
        data = yaml.safe_load(source.read_text(encoding="utf-8"))
        return cls.from_dict(data, source)

    @classmethod
    def from_dict(cls, data: Any, path: Path | None = None) -> EnvSpec:
        if not isinstance(data, dict):
            raise EnvSpecError("an environment spec must be a mapping")
        for key in ("specVersion", "name", "runner", "os", "browser"):
            if key not in data:
                raise EnvSpecError(f"missing required field {key!r}")
        if data["specVersion"] != 1:
            raise EnvSpecError(f"unsupported specVersion {data['specVersion']!r}")
        if data["runner"] not in RUNNERS:
            raise EnvSpecError(f"unknown runner {data['runner']!r}")
        screen = data.get("screen")
        if screen is not None:
            for key in ("width", "height", "devicePixelRatio"):
                if key not in screen:
                    raise EnvSpecError(f"screen.{key} is required when screen is set")
        return cls(data=data, path=path)

    @property
    def name(self) -> str:
        return str(self.data["name"])

    @property
    def runner(self) -> str:
        return str(self.data["runner"])

    @property
    def browser(self) -> str:
        return str(self.data["browser"]["name"])

    def require_runner(self) -> None:
        if self.runner not in IMPLEMENTED_RUNNERS:
            raise EnvSpecError(
                f"{self.name}: runner {self.runner!r} is not implemented yet "
                f"(implemented: {', '.join(sorted(IMPLEMENTED_RUNNERS))})"
            )

    def launch_args(self) -> list[str]:
        """Chromium flags that pin rendering. Other engines get their own mapping later."""
        if self.browser not in {"chromium", "chrome"}:
            raise EnvSpecError(f"{self.name}: no launch mapping for browser {self.browser!r}")
        # Only flags that pin rendering: font rasterisation and colour management. Flags that
        # switch web platform features on or off would change the environment under test.
        args = ["--font-render-hinting=none", "--disable-lcd-text", "--force-color-profile=srgb"]
        locale = self.data.get("locale")
        if locale:
            args.append(f"--lang={locale}")
        backend = self.data.get("gpuBackend")
        if backend == "swiftshader":
            args += ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
        elif backend == "llvmpipe":
            args += ["--use-gl=angle", "--use-angle=gl"]
        return args

    def context_options(self) -> dict[str, Any]:
        """Playwright ``new_context`` options derived from the spec."""
        options: dict[str, Any] = {}
        screen = self.data.get("screen")
        if screen:
            insets = screen.get("availInsets", {})
            width = int(screen["width"])
            height = int(screen["height"])
            options["screen"] = {"width": width, "height": height}
            options["viewport"] = {
                "width": width - insets.get("left", 0) - insets.get("right", 0),
                "height": height - insets.get("top", 0) - insets.get("bottom", 0),
            }
            options["device_scale_factor"] = float(screen["devicePixelRatio"])
        if self.data.get("locale"):
            options["locale"] = self.data["locale"]
        if self.data.get("timezone"):
            options["timezone_id"] = self.data["timezone"]
        theme = self.data.get("theme") or {}
        if theme.get("colorScheme"):
            options["color_scheme"] = theme["colorScheme"]
        options["reduced_motion"] = "no-preference"
        options["forced_colors"] = "none"
        return options

    def netem_delay_ms(self) -> float | None:
        """One-way loopback delay that adds ``network.latencyMs`` of round-trip time.

        The runner's browser talks to the driver's loopback server, so the delay is applied to
        ``lo``, where every packet passes once in each direction: half the latency per packet.
        Proxies need a separate container and the capture server, which the single-container
        runner does not provide yet.
        """
        network = self.data.get("network") or {}
        if network.get("proxy"):
            raise EnvSpecError(
                f"{self.name}: network.proxy needs a proxy container and the capture server "
                "(docs/proposals/W6-contract.md, follow-ups); the single-container runner "
                "supports network.latencyMs only"
            )
        latency = network.get("latencyMs")
        return float(latency) / 2 if latency else None

    def container_env(self) -> dict[str, str]:
        """Process environment inside the image: time zone and locale at the OS level too."""
        env = {}
        if self.data.get("timezone"):
            env["TZ"] = self.data["timezone"]
        locale = self.data.get("locale")
        if locale:
            posix = locale.replace("-", "_") + ".UTF-8"
            env.update({"LANG": posix, "LC_ALL": posix, "LANGUAGE": locale.replace("-", "_")})
        return env

    def resolved(self, browser_version: str, image: str | None) -> dict[str, Any]:
        """The spec as recorded in a bundle manifest: actual browser build and image filled in."""
        data = dict(self.data)
        data["browser"] = dict(data["browser"]) | {"version": browser_version}
        if image:
            note = f"image {image}"
            data["notes"] = f"{data['notes']} {note}" if data.get("notes") else note
        return data


def check_observed(spec: EnvSpec, observed: Mapping[str, Any]) -> list[str]:
    """Differences between the spec and what the browser reported (empty when honoured)."""
    problems = []
    data = spec.data
    if data.get("timezone") and observed.get("timeZone") != data["timezone"]:
        problems.append(f"time zone {observed.get('timeZone')!r}, spec {data['timezone']!r}")
    if data.get("locale") and observed.get("language") != data["locale"]:
        problems.append(f"language {observed.get('language')!r}, spec {data['locale']!r}")
    screen = data.get("screen")
    if screen:
        expected = [screen["width"], screen["height"]]
        if list(observed.get("screen", [])[:2]) != expected:
            problems.append(f"screen {observed.get('screen')!r}, spec {expected!r}")
        if "colorDepth" in screen and observed.get("screen", [None] * 3)[2] != screen["colorDepth"]:
            problems.append(f"colour depth {observed.get('screen')!r}, spec {screen['colorDepth']}")
        if observed.get("devicePixelRatio") != screen["devicePixelRatio"]:
            problems.append(
                f"devicePixelRatio {observed.get('devicePixelRatio')!r}, "
                f"spec {screen['devicePixelRatio']!r}"
            )
    theme = data.get("theme") or {}
    if theme.get("colorScheme") and observed.get("colorScheme") != theme["colorScheme"]:
        problems.append(
            f"colour scheme {observed.get('colorScheme')!r}, spec {theme['colorScheme']!r}"
        )
    marker = GPU_RENDERER_MARKERS.get(data.get("gpuBackend", ""))
    if marker and marker not in str(observed.get("webglRenderer")):
        problems.append(f"WebGL renderer {observed.get('webglRenderer')!r} is not {marker}")
    return problems


def check_network(spec: EnvSpec, measured: Mapping[str, Any]) -> list[str]:
    """Checks that a declared latency shows up in the loopback round trip the harness measured."""
    latency = (spec.data.get("network") or {}).get("latencyMs")
    if not latency:
        return []
    observed = measured.get("fetchMedianMs")
    if observed is None or observed < 0.8 * float(latency):
        return [f"loopback round trip {observed!r} ms, spec network.latencyMs {latency}"]
    return []
