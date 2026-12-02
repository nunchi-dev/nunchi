"""The adapter registry and the generated signal -> adapter reverse index."""

from __future__ import annotations

import pytest

from nunchi_analysis.adapters import ADAPTERS, Fidelity, get_adapter, reverse_index
from nunchi_analysis.adapters.__main__ import main
from nunchi_analysis.adapters.registry import REQUIRES_PATH, render_requires
from nunchi_analysis.contract import SIGNAL_IDS, SIGNALS
from nunchi_analysis.contract.signals_gen import ADAPTERS_BY_SIGNAL


def test_adapter_ids_are_unique_and_graded() -> None:
    ids = [a.id for a in ADAPTERS]
    assert len(ids) == len(set(ids))
    grades = {a.id: a.fidelity for a in ADAPTERS}
    assert grades["fingerprintjs-v1"] is Fidelity.EXACT
    assert grades["fingerprint-pro-model-v1"] is Fidelity.MEASUREMENT_SET
    assert grades["fingerprint-pro-matching-v1"] is Fidelity.MATCHING_POLICY


def test_required_signals_exist_in_the_registry() -> None:
    for adapter in ADAPTERS:
        unknown = {r.signal for r in adapter.requires} - set(SIGNALS)
        assert not unknown, (adapter.id, unknown)
        assert adapter.requires, adapter.id


def test_reverse_index_is_derived_from_requires() -> None:
    index = reverse_index()
    for adapter in ADAPTERS:
        for requirement in adapter.requires:
            assert adapter.id in index[requirement.signal]
    assert sum(len(ids) for ids in index.values()) == sum(
        len({r.signal for r in a.requires}) for a in ADAPTERS
    )
    assert "net.tls.clienthello" not in index, "network fingerprints belong to the capture server"


def test_checked_in_requires_json_is_current() -> None:
    expected = render_requires()
    actual = REQUIRES_PATH.read_text(encoding="utf-8")
    assert actual == expected, "run: uv run python -m nunchi_analysis.adapters requires --write"


def test_generated_constants_carry_the_reverse_index() -> None:
    # scripts/codegen.mjs copies requires.json's usedBy into the TypeScript, Go and Python
    # constants; the registry CI job checks all three, this test the Python one on analysis PRs.
    generated = {signal: list(ids) for signal, ids in ADAPTERS_BY_SIGNAL.items()}
    assert generated == reverse_index(), "run: pnpm codegen"
    assert list(ADAPTERS_BY_SIGNAL) == [s for s in SIGNAL_IDS if s in ADAPTERS_BY_SIGNAL]


def test_get_adapter_and_cli(capsys: pytest.CaptureFixture[str]) -> None:
    assert get_adapter("clientjs-v1").target.version == "0.2.1"
    with pytest.raises(KeyError):
        get_adapter("fingerprint-pro-visitor-id")
    assert main(["requires"]) == 0
    assert capsys.readouterr().out == render_requires()
