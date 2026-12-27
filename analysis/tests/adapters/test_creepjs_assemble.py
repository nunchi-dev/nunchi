"""The CreepJS port builds ``creep`` and its FP ID as CreepJS does (stage 2 of
docs/adapters/creepjs.md).

Two kinds of vectors, both recorded from the pinned ``docs/creep.js``
(``golden/creepjs/README.md``):

- reference runs: CreepJS's page in each engine of the golden-vector image, with ``fp``, ``creep``,
  the verdicts it keeps in module variables, and the FP ID it showed;
- variants: those ``fp`` with one change each (a lie, a missing section, a lowered surface, Brave),
  run through CreepJS's own ``creep`` literal in Node.
"""

from __future__ import annotations

import copy
import json
from functools import cache
from pathlib import Path
from typing import Any

import pytest

from nunchi_analysis.adapters.creepjs import (
    BRAVE_BLOCKED_WEBGL_PARAMETERS,
    FORCE_RENEW,
    LOWER_ENTROPY_FLAGS,
    Verdicts,
    assemble,
    fp_id,
)
from nunchi_analysis.adapters.jsvalue import UNDEFINED, json_stringify

FIXTURES = Path(__file__).parent / "fixtures" / "golden-creepjs"
ENGINES = ("chromium", "firefox", "webkit")


@cache
def _read(engine: str, name: str) -> Any:
    return json.loads((FIXTURES / engine / name).read_text("utf-8"))


def _verdicts(state: dict[str, Any]) -> Verdicts:
    return Verdicts(state["lowerEntropy"], state["braveFingerprintingBlocking"])


@pytest.mark.parametrize("engine", ENGINES)
def test_reference_run_reproduces_creep_and_fp_id(engine: str) -> None:
    fp, state = _read(engine, "fingerprint.json"), _read(engine, "state.json")
    creep = assemble(fp, _verdicts(state))
    assert json_stringify(creep) == json_stringify(_read(engine, "creep.json"))
    assert fp_id(creep) == state["fpId"] == state["creepHash"]


@pytest.mark.parametrize("engine", ENGINES)
def test_reference_run_meta_names_the_pinned_source(engine: str) -> None:
    meta = _read(engine, "meta.json")
    assert meta["engine"] == engine
    assert meta["creepjs"]["commit"] == "10aa6724cd33a1015db1574211890518cd04f0cc"
    assert meta["creepjs"]["license"] == "MIT"


def _apply(fp: Any, changes: list[list[Any]]) -> Any:
    fp = copy.deepcopy(fp)
    for change in changes:
        parent = fp
        for key in change[1][:-1]:
            parent = parent[key]
        if change[0] == "set":
            parent[change[1][-1]] = change[2]
        else:
            parent.pop(change[1][-1], None)
    return fp


VARIANTS = json.loads((FIXTURES / "variants.json").read_text("utf-8"))


def test_variants_cover_every_engine_and_branch() -> None:
    names = {v["name"] for v in VARIANTS["variants"]}
    assert {v["engine"] for v in VARIANTS["variants"]} == set(ENGINES)
    assert {f"lowered {flag}" for flag in LOWER_ENTROPY_FLAGS} <= names
    assert {"brave", "canvas lied", "text metrics lied", "locale distrusted"} <= names
    assert (
        VARIANTS["creepjs"]["sha256"]
        == _read("chromium", "meta.json")["creepjs"]["files"]["creep.js"]
    )


@pytest.mark.parametrize(
    "variant",
    VARIANTS["variants"],
    ids=[f"{v['engine']}-{v['name'].replace(' ', '-')}" for v in VARIANTS["variants"]],
)
def test_variant_matches_creepjs(variant: dict[str, Any]) -> None:
    fp = _apply(_read(variant["engine"], "fingerprint.json"), variant["changes"])
    creep = assemble(fp, _verdicts(variant))
    assert list(json.loads(json_stringify(creep) or "null")) == variant["members"]
    assert fp_id(creep) == variant["fpId"]


def test_plain_variant_is_the_reference_run() -> None:
    for variant in VARIANTS["variants"]:
        if variant["name"] == "plain":
            assert variant["fpId"] == _read(variant["engine"], "state.json")["fpId"]


def test_empty_fp_keeps_only_force_renew() -> None:
    creep = assemble({})
    assert json_stringify(creep) == f'{{"forceRenew":{FORCE_RENEW}}}'


def test_reading_a_member_of_a_missing_section_raises_as_javascript_throws() -> None:
    with pytest.raises(TypeError, match="reading 'fonts'"):
        assemble({"css": {"computedStyle": {}}})


def test_media_queries_that_cannot_be_read_are_undefined() -> None:
    creep = assemble({"cssMedia": {}})
    assert set(creep["cssMedia"]) >= {"reducedMotion", "screenQuery"}
    assert all(value is UNDEFINED for value in creep["cssMedia"].values())


def test_unknown_lower_entropy_flag_is_refused() -> None:
    with pytest.raises(ValueError, match="unknown LowerEntropy"):
        Verdicts({"MATH": True})


def test_brave_blocked_parameters_match_the_source() -> None:
    assert len(BRAVE_BLOCKED_WEBGL_PARAMETERS) == 42
    assert "UNMASKED_RENDERER_WEBGL" in BRAVE_BLOCKED_WEBGL_PARAMETERS


def test_fp_id_of_undefined_hashes_the_word() -> None:
    # `${JSON.stringify(undefined)}` is "undefined"
    assert fp_id(UNDEFINED) == "eb045d78d273107348b0300c01d29b7552d622abbc6faf81b3ec55359aa9950c"


def test_firefox_noise_changes_the_fp_id_and_no_verdict() -> None:
    """Firefox as a visitor has it, with its fingerprinting protection on, randomizes canvas
    output per session: the FP ID changes from run to run, and CreepJS decides as it does with
    the protection off (no lie, no lowered surface; review of #137, L1)."""
    observed = json.loads((FIXTURES / "firefox-defaults.json").read_text("utf-8"))
    assert observed["browserPrefs"] == {}
    assert not observed["sameFpId"]
    reference = _read("firefox", "fingerprint.json")
    flags = _read("firefox", "state.json")["lowerEntropy"]
    for run in observed["runs"]:
        assert run["lowerEntropy"] == flags
        for name, verdicts in run["sections"].items():
            section = reference.get(name)
            expected = (
                {key: section.get(key) for key in verdicts} if isinstance(section, dict) else None
            )
            assert verdicts == expected, name
