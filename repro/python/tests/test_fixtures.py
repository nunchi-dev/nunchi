"""The committed fixtures stay valid: schemas, integrity and golden digests."""

import json
from pathlib import Path

import pytest
from conftest import REPO_ROOT
from jsonschema import Draft202012Validator, FormatChecker
from referencing import Registry, Resource

from nunchi_repro.bundle import Bundle
from nunchi_repro.golden import golden_signal_ids, load_fixtures

FIXTURES = REPO_ROOT / "repro" / "fixtures"
BUNDLES = sorted(p.parent for p in (FIXTURES / "bundles").glob("*/manifest.json"))


def validator(name: str) -> Draft202012Validator:
    schemas = {
        path.name: json.loads(path.read_text(encoding="utf-8"))
        for path in (REPO_ROOT / "schemas").glob("*.schema.json")
    }
    registry = Registry().with_resources(
        (schema["$id"], Resource.from_contents(schema)) for schema in schemas.values()
    )
    return Draft202012Validator(
        schemas[f"{name}.schema.json"], registry=registry, format_checker=FormatChecker()
    )


def test_there_are_bundle_fixtures() -> None:
    assert BUNDLES


@pytest.mark.parametrize("root", BUNDLES, ids=lambda p: p.name)
def test_bundle_fixtures_are_valid_and_intact(root: Path) -> None:
    bundle = Bundle.open(root)
    validator("evidence-bundle").validate(bundle.manifest)
    assert bundle.manifest["origin"] in {"lab", "synthetic"}  # never visitor data
    report = bundle.verify()
    assert report.ok, report.problems
    payload_validator = validator("collect-payload")
    payloads = bundle.payloads()
    assert [p["payloadId"] for p in payloads] == [
        s["payloadId"] for s in bundle.manifest["segments"]
    ]
    for payload in payloads:
        payload_validator.validate(payload)


def test_golden_fixtures_load_and_stay_in_scope() -> None:
    scope = set(golden_signal_ids())
    for env_dir in sorted((FIXTURES / "golden").iterdir()):
        if not env_dir.is_dir():
            continue
        golden = load_fixtures(env_dir)  # checks every stored digest
        assert golden.records, env_dir
        assert {signal for signal, _ in golden.records} <= scope
        assert (REPO_ROOT / "repro" / "envs" / f"{env_dir.name}.yaml").is_file()
