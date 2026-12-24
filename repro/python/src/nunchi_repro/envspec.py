"""Environment specs (``repro/envs/*.yaml``, schema ``schemas/env-spec.schema.json``).

The JSON Schema is normative and enforced by ``pnpm registry:validate``; this module checks the
fields the runner relies on and translates a spec into browser launch and context settings.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

__all__ = ["EnvSpec", "EnvSpecError", "check_network", "check_observed"]

RUNNERS = frozenset(
    {"docker-playwright", "local-playwright", "android-avd", "ios-sim", "real-device"}
)
IMPLEMENTED_RUNNERS = frozenset({"docker-playwright", "local-playwright"})
# Playwright engine for each browser name the runners can drive.
ENGINES = {"chromium": "chromium", "chrome": "chromium", "firefox": "firefox", "webkit": "webkit"}
# Renderer substrings that identify each software GPU backend in WebGL's unmasked renderer.
# WebKit reports a fixed masked renderer ("Apple GPU") whatever renders, so it is not checked.
GPU_RENDERER_MARKERS = {"swiftshader": "SwiftShader", "llvmpipe": "llvmpipe"}
# network.proxy values the runner implements: an HTTP forward proxy inside the run's own network
# namespace, between the browser and the loopback server.
PROXY_KINDS = frozenset({"http"})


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

    @property
    def engine(self) -> str:
        """The Playwright engine that drives this browser."""
        try:
            return ENGINES[self.browser]
        except KeyError:
            raise EnvSpecError(
                f"{self.name}: no Playwright engine drives browser {self.browser!r}"
            ) from None

    def require_runner(self) -> None:
        if self.runner not in IMPLEMENTED_RUNNERS:
            raise EnvSpecError(
                f"{self.name}: runner {self.runner!r} is not implemented yet "
                f"(implemented: {', '.join(sorted(IMPLEMENTED_RUNNERS))})"
            )
        self.engine  # noqa: B018 - raises for browsers that no engine drives
        network = self.network
        proxy = network.get("proxy")
        if proxy and proxy not in PROXY_KINDS:
            raise EnvSpecError(
                f"{self.name}: network.proxy {proxy!r} is not implemented "
                f"(implemented: {', '.join(sorted(PROXY_KINDS))})"
            )
        if self.runner == "local-playwright" and network:
            raise EnvSpecError(
                f"{self.name}: runner local-playwright shapes no network; network scenarios need "
                "the container of runner docker-playwright"
            )

    @property
    def network(self) -> dict[str, Any]:
        return dict(self.data.get("network") or {})

    def launch_args(self) -> list[str]:
        """Browser command-line flags that pin rendering (Chromium only; others take none)."""
        if self.engine != "chromium":
            return []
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

    def firefox_user_prefs(self) -> dict[str, Any]:
        """Firefox preferences that pin rendering (Firefox only)."""
        if self.engine != "firefox":
            return {}
        return {
            # Colour management off for untagged content, as Chromium's --force-color-profile=srgb:
            # outputs do not depend on a display profile.
            "gfx.color_management.mode": 0,
            # Firefox's baseline fingerprinting protection, on by default, writes a random
            # per-session key into every PNG a canvas exports (a private "deBG" chunk; the pixels
            # stay the same), so no two sessions export the same PNG bytes. Only that target is
            # turned off; the rest of the protection stays at Firefox's defaults.
            "privacy.baselineFingerprintingProtection.overrides": "-EfficientCanvasRandomization",
        }

    def display(self) -> dict[str, int] | None:
        """A virtual X display the browser needs, or ``None`` for headless mode.

        Headless Firefox creates no GL context, so WebGL would be missing. With
        ``gpuBackend: llvmpipe`` the runner starts Xvfb with the spec's screen and runs Firefox
        headed on it, where Mesa's llvmpipe renders WebGL.
        """
        if self.engine != "firefox" or self.data.get("gpuBackend") != "llvmpipe":
            return None
        screen = self.data.get("screen") or {}
        return {
            "width": int(screen.get("width", 1920)),
            "height": int(screen.get("height", 1080)),
            "depth": int(screen.get("colorDepth", 24)),
        }

    def network_job(self) -> dict[str, Any] | None:
        """Network shaping for the driver, or ``None`` when the spec declares none.

        The browser talks to the driver's loopback server, so the shaping applies to ``lo``, where
        every packet passes once: half of ``latencyMs`` (and of ``jitterMs``) per packet, and
        ``lossPercent`` per packet. With ``proxy`` the browser reaches the server through a forward
        proxy in the same namespace and only the browser-proxy leg is shaped, as for a proxy far
        from the client and close to the server; ``mtu`` sets the loopback MTU, as a VPN tunnel's
        overhead lowers it.
        """
        network = self.network
        latency = float(network.get("latencyMs") or 0)
        jitter = float(network.get("jitterMs") or 0)
        loss = float(network.get("lossPercent") or 0)
        mtu = network.get("mtu")
        proxy = network.get("proxy")
        if not (latency or jitter or loss or mtu or proxy):
            return None
        if jitter and not latency:
            raise EnvSpecError(f"{self.name}: network.jitterMs needs network.latencyMs")
        if jitter > latency:
            raise EnvSpecError(f"{self.name}: network.jitterMs exceeds network.latencyMs")
        job: dict[str, Any] = {}
        if latency or loss:
            job["netem"] = {"delayMs": latency / 2, "jitterMs": jitter / 2, "lossPercent": loss}
        if mtu:
            job["mtu"] = int(mtu)
        if proxy:
            job["proxy"] = str(proxy)
        return job

    def container_env(self) -> dict[str, str]:
        """Process environment inside the image: time zone and locale at the OS level too."""
        env = {}
        if self.data.get("timezone"):
            env["TZ"] = self.data["timezone"]
        locale = self.data.get("locale")
        if locale:
            posix = locale.replace("-", "_") + ".UTF-8"
            env.update({"LANG": posix, "LC_ALL": posix, "LANGUAGE": locale.replace("-", "_")})
        if self.data.get("gpuBackend") == "llvmpipe":
            # Mesa's software rasteriser with 128-bit vectors: the code it generates does not
            # follow the host CPU's vector extensions (AVX2, AVX-512), so pixels match across hosts.
            env.update({"GALLIUM_DRIVER": "llvmpipe", "LP_NATIVE_VECTOR_WIDTH": "128"})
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
    if marker and spec.engine != "webkit" and marker not in str(observed.get("webglRenderer")):
        problems.append(f"WebGL renderer {observed.get('webglRenderer')!r} is not {marker}")
    return problems


_NETEM_JITTER = re.compile(r"delay ([0-9.]+)(us|ms|s)\s+([0-9.]+)(us|ms|s)")


def _ms(value: str, unit: str) -> float:
    return float(value) * {"us": 0.001, "ms": 1.0, "s": 1000.0}[unit]


def check_network(spec: EnvSpec, measured: Mapping[str, Any]) -> list[str]:
    """Checks that the declared network shows up in what the run measured.

    ``measured`` is a run's ``network`` record: the median loopback fetch time the page saw
    (``fetchMedianMs``), the qdisc in force on ``lo`` (``qdisc``), what the loopback server saw of
    the TCP connections it served (``serverTcp``: round-trip time, segment size and
    retransmissions) and, with a proxy, how many connections the proxy relayed
    (``proxyConnections``). Latency, MTU and the proxy are checked against what was measured;
    jitter and loss only against the qdisc, since a few short fetches cannot measure them.
    """
    network = spec.network
    problems = []
    latency = network.get("latencyMs")
    observed = measured.get("fetchMedianMs")
    if latency and (observed is None or observed < 0.8 * float(latency)):
        problems.append(f"loopback round trip {observed!r} ms, spec network.latencyMs {latency}")
    qdisc = str(measured.get("qdisc") or "")
    loss = network.get("lossPercent")
    if loss and f"loss {float(loss):g}%" not in qdisc:
        problems.append(f"qdisc {qdisc!r} does not drop {loss}% of packets")
    jitter = network.get("jitterMs")
    if jitter:
        shown = _NETEM_JITTER.search(qdisc)
        if shown is None or abs(_ms(shown[3], shown[4]) - float(jitter) / 2) > 0.01:
            problems.append(f"qdisc {qdisc!r} does not vary the delay by {jitter} ms")
    tcp = measured.get("serverTcp") or {}
    mtu = network.get("mtu")
    if mtu:
        mss = tcp.get("mss")
        if mss is None or mss > int(mtu) - 40:
            problems.append(f"server TCP segment size {mss!r}, spec network.mtu {mtu}")
    if network.get("proxy"):
        if not measured.get("proxyConnections"):
            problems.append("the browser bypassed network.proxy: the proxy relayed no connection")
        rtt = tcp.get("rttMedianMs")
        if latency and (rtt is None or rtt >= 0.5 * float(latency)):
            # The server's TCP peer is the proxy, next to it: its round trip stays short while
            # the page's round trip carries the latency.
            problems.append(f"server TCP round trip {rtt!r} ms behind network.proxy")
    return problems
