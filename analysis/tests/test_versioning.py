from dataclasses import replace

import pytest

from nunchi_analysis.adapters.registry import get_adapter
from nunchi_analysis.normalize import GENERIC_NORMALIZER, get_normalizer, normalizer_algos
from nunchi_analysis.versioning import (
    LATEST_SUITE,
    SUITES,
    AlgorithmId,
    Suite,
    UnknownAlgorithmError,
    get_suite,
)


@pytest.mark.parametrize(
    ("text", "name", "version"),
    [
        ("signal-hash-v1", "signal-hash", 1),
        ("norm-env.screen-v12", "norm-env.screen", 12),
        ("norm-env.network-info-v1", "norm-env.network-info", 1),
    ],
)
def test_algorithm_ids_parse(text: str, name: str, version: int) -> None:
    parsed = AlgorithmId.parse(text)
    assert (parsed.name, parsed.version) == (name, version)
    assert str(parsed) == text


@pytest.mark.parametrize("text", ["signal-hash", "Signal-v1", "x-v0", "x-v1.1", "-v1", "x--y-v1"])
def test_malformed_ids_are_rejected(text: str) -> None:
    with pytest.raises(ValueError):
        AlgorithmId.parse(text)


def test_latest_suite_exists_and_resolves() -> None:
    assert LATEST_SUITE in SUITES
    assert get_suite() is SUITES[LATEST_SUITE]
    with pytest.raises(UnknownAlgorithmError):
        get_suite("derive-v999")


def test_every_suite_refers_to_registered_normalizers() -> None:
    registered = set(normalizer_algos())
    for suite in SUITES.values():
        assert suite.default_normalizer in registered
        for signal_id, algo in suite.normalizers.items():
            assert algo in registered, (suite.name, signal_id)
            assert get_normalizer(algo).signal_id == signal_id


def test_the_adapters_of_a_suite_are_pinned() -> None:
    """A new adapter, or a new version of one, needs a new suite."""
    assert {name: suite.adapters for name, suite in SUITES.items()} == {
        "derive-v1": (),
        "derive-v2": (
            "fingerprintjs-v1",
            "thumbmarkjs-v1",
            "clientjs-v1",
            "fingerprint-pro-model-v1",
            "signifyd-model-v1",
            "akamai-bot-manager-model-v1",
            "human-security-model-v1",
            "sift-science-model-v1",
            "fingerprint-pro-matching-v1",
        ),
        "derive-v3": SUITES["derive-v2"].adapters,
        "derive-v4": SUITES["derive-v2"].adapters,
        "derive-v5": SUITES["derive-v2"].adapters,
        "derive-v6": SUITES["derive-v2"].adapters,
        "derive-v7": SUITES["derive-v2"].adapters,
    }
    for suite in SUITES.values():
        assert [get_adapter(adapter).id for adapter in suite.adapters] == list(suite.adapters)
    with pytest.raises(ValueError):
        replace(SUITES["derive-v2"], adapters=("fingerprintjs",))


def test_suites_flatten_to_slots() -> None:
    suite = Suite(
        name="derive-v9",
        signal_hash="signal-hash-v1",
        default_normalizer=GENERIC_NORMALIZER,
        normalizers={"env.screen": "norm-env.screen-v1"},
        layers={"browserFP": "browser-fp-v1"},
        rules="rules-v1",
    )
    slots = suite.algorithms()
    assert slots["norm:env.screen"] == "norm-env.screen-v1"
    assert slots["norm:*"] == GENERIC_NORMALIZER
    assert slots["rules"] == "rules-v1"
    assert suite.normalizer_for("env.intl") == GENERIC_NORMALIZER
    with pytest.raises(ValueError):
        Suite(name="derive-v9", signal_hash="bad", default_normalizer=GENERIC_NORMALIZER)
