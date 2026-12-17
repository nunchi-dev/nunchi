"""The match-v0 vectors the Go server checks (server/internal/match) are what the analysis does."""

from __future__ import annotations

from match_vectors import VECTORS, generate


def test_the_match_vectors_are_current() -> None:
    assert VECTORS.read_text(encoding="utf-8") == generate(), (
        "run `python analysis/tests/match_vectors.py` to write the vectors again"
    )
