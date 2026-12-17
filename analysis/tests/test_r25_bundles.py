"""Rule R25 on bundles that the capture server sealed (tests/bundles, written by the Go test
TestCSSProbeBundleFixtures in server/internal/ingest): the server decodes the CSS probe loads
into ``cssBits`` of derived/network.json, and the rule reads it as the server writes it."""

from __future__ import annotations

from pathlib import Path

import pytest

from nunchi_analysis.evidence import load_bundle
from nunchi_analysis.rules import evaluate

BUNDLES = Path(__file__).resolve().parent / "bundles"


@pytest.mark.parametrize(
    ("bundle", "status", "finding"),
    [
        # The page loads the CSS probe of a light colour scheme, and its JavaScript says light...
        ("r25-light", "pass", "consistent"),
        # ...or dark.
        ("r25-dark", "hit", "css-js-mismatch"),
    ],
)
def test_r25_reads_the_css_bits_the_server_writes(bundle: str, status: str, finding: str) -> None:
    evidence = load_bundle(BUNDLES / bundle)
    bits = evidence.network.get("cssBits")
    assert isinstance(bits, dict)
    assert (bits["catalog"], bits["version"], bits["preload"]) == ("nunchi-css", 1, False)
    result = {result.rule.ref: result for result in evaluate(evidence)}["R25"]
    assert (result.status, result.finding) == (status, finding)
    assert result.params["compared"] == ["prefers-color-scheme"]
    if status == "hit":
        assert result.params["mismatched"] == ["prefers-color-scheme"]
