"""Shared fixtures for the adapter tests: golden vectors recorded in pinned browsers."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from nunchi_analysis.adapters.evidence import RawEvidence

GOLDEN = Path(__file__).parent / "fixtures" / "golden"
ENGINES = sorted(p.name for p in GOLDEN.iterdir() if (p / "payload.json").exists())


def load_golden(engine: str) -> tuple[RawEvidence, dict[str, Any]]:
    directory = GOLDEN / engine
    expected = json.loads((directory / "expected.json").read_text(encoding="utf-8"))
    return RawEvidence.from_directory(directory), expected


@pytest.fixture(params=ENGINES)
def golden(request: pytest.FixtureRequest) -> tuple[str, RawEvidence, dict[str, Any]]:
    evidence, expected = load_golden(request.param)
    return request.param, evidence, expected


@pytest.fixture
def chromium() -> tuple[RawEvidence, dict[str, Any]]:
    return load_golden("chromium")
