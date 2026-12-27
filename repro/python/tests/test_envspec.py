import pytest
from conftest import REPO_ROOT

from nunchi_repro.envspec import EnvSpec, EnvSpecError, check_network, check_observed

ENV_PATH = REPO_ROOT / "repro" / "envs" / "chromium-linux-swiftshader.yaml"

HONOURED = {
    "language": "en-US",
    "timeZone": "UTC",
    "screen": [1920, 1080, 24],
    "devicePixelRatio": 1,
    "colorScheme": "light",
    "webglRenderer": "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader driver)",
}


def test_reference_environment_maps_to_launch_and_context_options() -> None:
    env = EnvSpec.load(ENV_PATH)
    env.require_runner()
    assert env.name == "chromium-linux-swiftshader"
    args = env.launch_args()
    assert "--use-angle=swiftshader" in args
    assert "--lang=en-US" in args
    options = env.context_options()
    assert options["screen"] == {"width": 1920, "height": 1080}
    assert options["viewport"] == {"width": 1920, "height": 1080}
    assert options["timezone_id"] == "UTC"
    assert options["locale"] == "en-US"
    assert options["color_scheme"] == "light"
    assert env.container_env() == {
        "TZ": "UTC",
        "LANG": "en_US.UTF-8",
        "LC_ALL": "en_US.UTF-8",
        "LANGUAGE": "en_US",
    }


def test_observed_environment_is_checked() -> None:
    env = EnvSpec.load(ENV_PATH)
    assert check_observed(env, HONOURED) == []
    drifted = HONOURED | {"timeZone": "Europe/Berlin", "webglRenderer": "Mesa Intel(R) UHD"}
    problems = check_observed(env, drifted)
    assert len(problems) == 2
    assert any("time zone" in p for p in problems)
    assert any("SwiftShader" in p for p in problems)


def test_unimplemented_runners_and_bad_specs() -> None:
    env = EnvSpec.from_dict(
        {
            "specVersion": 1,
            "name": "pixel-avd",
            "runner": "android-avd",
            "os": {"family": "android", "version": "16", "arch": "x86_64"},
            "browser": {"name": "chrome", "version": "143"},
        }
    )
    with pytest.raises(EnvSpecError, match="not implemented"):
        env.require_runner()
    with pytest.raises(EnvSpecError, match="missing required field"):
        EnvSpec.from_dict({"specVersion": 1})
    with pytest.raises(EnvSpecError, match="unknown runner"):
        EnvSpec.from_dict(env.data | {"runner": "vm"})


def test_resolved_spec_records_the_actual_build() -> None:
    env = EnvSpec.load(ENV_PATH)
    resolved = env.resolved("143.0.7499.4", "nunchi-repro/chromium:0123")
    assert resolved["browser"]["version"] == "143.0.7499.4"
    assert resolved["notes"].endswith("image nunchi-repro/chromium:0123")
    assert env.data["browser"]["version"] == "pinned-by-image"


def test_network_scenarios_map_to_loopback_shaping() -> None:
    env = EnvSpec.load(ENV_PATH)
    assert env.network_job() is None
    slow = EnvSpec.from_dict(env.data | {"network": {"latencyMs": 120}})
    # each round trip passes lo twice
    assert slow.network_job() == {"netem": {"delayMs": 60, "jitterMs": 0, "lossPercent": 0}}
    lossy = EnvSpec.from_dict(
        env.data | {"network": {"latencyMs": 100, "jitterMs": 40, "lossPercent": 2}}
    )
    assert lossy.network_job() == {"netem": {"delayMs": 50, "jitterMs": 20, "lossPercent": 2}}
    vpn = EnvSpec.from_dict(env.data | {"network": {"latencyMs": 80, "mtu": 1420}})
    assert vpn.network_job() == {
        "netem": {"delayMs": 40, "jitterMs": 0, "lossPercent": 0},
        "mtu": 1420,
    }
    proxied = EnvSpec.from_dict(env.data | {"network": {"proxy": "http"}})
    assert proxied.network_job() == {"proxy": "http"}
    proxied.require_runner()
    for bad, message in (
        ({"jitterMs": 5}, "needs network.latencyMs"),
        ({"latencyMs": 10, "jitterMs": 20}, "exceeds"),
    ):
        with pytest.raises(EnvSpecError, match=message):
            EnvSpec.from_dict(env.data | {"network": bad}).network_job()
    with pytest.raises(EnvSpecError, match="proxy"):
        EnvSpec.from_dict(env.data | {"network": {"proxy": "socks5"}}).require_runner()


def test_measured_network_is_checked() -> None:
    env = EnvSpec.load(ENV_PATH)
    assert check_network(env, {}) == []
    slow = EnvSpec.from_dict(env.data | {"network": {"latencyMs": 120}})
    assert check_network(slow, {"fetchMedianMs": 121.5}) == []
    assert check_network(slow, {"fetchMedianMs": 3.2})
    lossy = EnvSpec.from_dict(
        env.data | {"network": {"latencyMs": 100, "jitterMs": 40, "lossPercent": 2}}
    )
    qdisc = "qdisc netem 8001: root refcnt 2 limit 1000 delay 50ms  20ms loss 2%"
    assert check_network(lossy, {"fetchMedianMs": 104, "qdisc": qdisc}) == []
    problems = check_network(lossy, {"fetchMedianMs": 104, "qdisc": "qdisc noqueue 0: root"})
    assert len(problems) == 2
    vpn = EnvSpec.from_dict(env.data | {"network": {"mtu": 1420}})
    assert check_network(vpn, {"serverTcp": {"mss": 1368}}) == []
    assert check_network(vpn, {"serverTcp": {"mss": 65483}})
    proxied = EnvSpec.from_dict(env.data | {"network": {"latencyMs": 150, "proxy": "http"}})
    good = {"fetchMedianMs": 152, "proxyConnections": 9, "serverTcp": {"rttMedianMs": 0.02}}
    assert check_network(proxied, good) == []
    assert any("bypassed" in p for p in check_network(proxied, good | {"proxyConnections": 0}))
    shaped_server = good | {"serverTcp": {"rttMedianMs": 140}}
    assert any("behind network.proxy" in p for p in check_network(proxied, shaped_server))


def test_other_engines_and_the_local_runner() -> None:
    firefox = EnvSpec.load(REPO_ROOT / "repro" / "envs" / "firefox-linux-llvmpipe.yaml")
    firefox.require_runner()
    assert firefox.engine == "firefox"
    assert firefox.launch_args() == []
    assert firefox.display() is not None  # llvmpipe GL needs a headed browser on Xvfb
    prefs = firefox.firefox_user_prefs()
    assert prefs["privacy.baselineFingerprintingProtection.overrides"].startswith("-")
    assert firefox.container_env()["LP_NATIVE_VECTOR_WIDTH"] == "128"
    webkit = EnvSpec.load(REPO_ROOT / "repro" / "envs" / "webkit-linux.yaml")
    assert webkit.engine == "webkit"
    assert webkit.display() is None
    # WebKit masks the renderer ("Apple GPU"), so no GPU marker is required.
    assert check_observed(webkit, HONOURED | {"webglRenderer": "Apple GPU"}) == []
    local = EnvSpec.load(REPO_ROOT / "repro" / "envs" / "chromium-local.yaml")
    local.require_runner()
    assert local.engine == "chromium"
    with pytest.raises(EnvSpecError, match="network"):
        EnvSpec.from_dict(local.data | {"network": {"latencyMs": 50}}).require_runner()
