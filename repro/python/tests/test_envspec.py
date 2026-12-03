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


def test_network_latency_maps_to_a_loopback_delay() -> None:
    env = EnvSpec.load(ENV_PATH)
    assert env.netem_delay_ms() is None
    slow = EnvSpec.from_dict(env.data | {"network": {"latencyMs": 120}})
    assert slow.netem_delay_ms() == 60  # each round trip passes lo twice
    assert check_network(slow, {"fetchMedianMs": 121.5}) == []
    assert check_network(slow, {"fetchMedianMs": 3.2})
    assert check_network(env, {}) == []
    proxied = EnvSpec.from_dict(env.data | {"network": {"proxy": "http://proxy:3128"}})
    with pytest.raises(EnvSpecError, match="proxy"):
        proxied.netem_delay_ms()
