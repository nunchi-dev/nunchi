"""The package ships the upstream license texts next to the code that ports them.

The wheel and the sdist package ``src/nunchi_analysis``, so a file inside the package travels with
every copy of the ported code; the docs copy and the root ``NOTICE`` stay in the repository.
"""

from __future__ import annotations

import re
from importlib import resources
from pathlib import Path

import nunchi_analysis.adapters as adapters

DOCS = Path(__file__).parents[3] / "docs" / "adapters" / "THIRD_PARTY_LICENSES.md"
PORTED = (
    "fingerprintjs.py",
    "fpjs_engine.py",
    "thumbmark.py",
    "clientjs.py",
    "hashing.py",
    "creepjs/assemble.py",
)


def _shipped() -> str:
    return resources.files(adapters).joinpath("THIRD_PARTY_LICENSES.md").read_text("utf-8")


def test_the_package_carries_the_upstream_license_texts_verbatim() -> None:
    blocks = re.findall(r"```text\n(.*?)\n```", DOCS.read_text(encoding="utf-8"), flags=re.S)
    assert len(blocks) == 5
    shipped = _shipped()
    for block in blocks:
        assert block in shipped
    for holder in (
        "2025 FingerprintJS, Inc",
        "2024 Ilkka",
        "2011 Gary Court",
        "2012-2021 Faisal Salman",
        "2021 abrahamjuliot",
    ):
        assert f"Copyright (c) {holder}" in shipped


def test_ported_modules_name_the_license_file() -> None:
    root = resources.files(adapters)
    for module in PORTED:
        head = root.joinpath(module).read_text("utf-8")[:400]
        assert "THIRD_PARTY_LICENSES.md" in head, module
