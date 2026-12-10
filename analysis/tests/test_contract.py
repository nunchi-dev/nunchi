import base64
import hashlib
import hmac
import json
from datetime import datetime
from pathlib import Path
from urllib.parse import urljoin

import pytest

import nunchi_analysis
from nunchi_analysis.contract import (
    PROBE_PATH_PATTERN,
    REGISTRY_VERSION,
    SIGNAL_IDS,
    SIGNALS,
    BundleManifest,
    CollectionPlan,
    CollectPayload,
    ContractError,
    PlanRequest,
    SignalResult,
    Skipped,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
EXAMPLES = REPO_ROOT / "schemas" / "examples"


def load_example(name: str) -> dict:
    return json.loads((EXAMPLES / name).read_text(encoding="utf-8"))


def test_package_exposes_registry_version() -> None:
    assert nunchi_analysis.REGISTRY_VERSION == REGISTRY_VERSION


def test_registry_covers_the_80_catalog_items() -> None:
    assert len(SIGNAL_IDS) == 80
    assert len(set(SIGNAL_IDS)) == 80
    refs = {meta["catalog_ref"] for meta in SIGNALS.values()}
    assert len(refs) == 80


def test_collect_payload_example_parses() -> None:
    payload = CollectPayload.from_dict(load_example("collect-payload.example.json"))
    assert payload.registry_version == REGISTRY_VERSION
    by_id = {s.id: s for s in payload.signals}
    assert by_id["env.navigator"].raw["platform"] == "Linux x86_64"
    assert by_id["audio.offline.compressor"].stable_across_runs is True
    assert by_id["render.webgpu"].timed_out is True
    assert by_id["render.webgpu"].err is not None


def test_bundle_manifest_example_parses() -> None:
    manifest = BundleManifest.from_dict(load_example("evidence-bundle.manifest.example.json"))
    assert manifest.origin == "lab"
    assert ("net.tls.clienthello", 1) in manifest.collectors
    assert {f.role for f in manifest.files} == {
        "client-raw",
        "client-blob",
        "network-raw",
        "derived-cache",
    }


def test_payload_example_carries_dedup_fields() -> None:
    payload = CollectPayload.from_dict(load_example("collect-payload.example.json"))
    assert payload.mode == "delta"
    assert payload.dedup_key == (payload.sid, payload.payload_id)
    plan = CollectionPlan.from_dict(load_example("collection-plan.example.json"))
    assert payload.plan_id == plan.plan_id
    collected = {s.id for s in payload.signals}
    assert collected <= set(plan.collect)


def test_env_digest_is_sha256_of_canonical_json() -> None:
    raw = load_example("plan-request.example.json")
    canonical = json.dumps(raw["env"], sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    expected = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    request = PlanRequest.from_dict(raw)
    assert request.env_digest == expected
    assert request.env.screen == (1280, 800, 24)
    payload = CollectPayload.from_dict(load_example("collect-payload.example.json"))
    assert payload.env_digest == expected


def test_manifest_example_records_segments_and_occurrences() -> None:
    manifest = BundleManifest.from_dict(load_example("evidence-bundle.manifest.example.json"))
    assert [s.mode for s in manifest.segments] == ["delta"]
    occurrences = {f.path: f.occurrences for f in manifest.files}
    assert occurrences["network/tls-clienthello.bin"] == 3
    assert occurrences["client/signals.jsonl"] == 1


def test_heartbeat_payloads_cannot_carry_signals() -> None:
    raw = load_example("collect-payload.example.json") | {"mode": "heartbeat"}
    with pytest.raises(ContractError, match="heartbeat"):
        CollectPayload.from_dict(raw)


def test_plans_reject_unknown_ids_and_inconsistent_modes() -> None:
    raw = load_example("collection-plan.example.json")
    with pytest.raises(ContractError, match="unknown signal ids"):
        CollectionPlan.from_dict(raw | {"collect": ["made.up"]})
    with pytest.raises(ContractError, match="must not list signals"):
        CollectionPlan.from_dict(raw | {"mode": "heartbeat"})
    with pytest.raises(ContractError, match="must list the signals"):
        CollectionPlan.from_dict(raw | {"mode": "full", "collect": []})


def test_visitor_bundles_need_a_retention_date() -> None:
    raw = load_example("evidence-bundle.manifest.example.json") | {"origin": "visitor"}
    raw.pop("retainUntil")
    with pytest.raises(ContractError, match="retainUntil"):
        BundleManifest.from_dict(raw)


def test_duplicate_segments_are_rejected() -> None:
    raw = load_example("evidence-bundle.manifest.example.json")
    raw["segments"] = raw["segments"] * 2
    with pytest.raises(ContractError, match="more than one segment"):
        BundleManifest.from_dict(raw)


def test_generated_meta_applies_fixture_and_refresh_rules() -> None:
    for signal_id, meta in SIGNALS.items():
        if meta["repro"] == "emulator":
            assert meta["golden_fixture"], signal_id
        if meta["repro"] == "statistical":
            assert not meta["golden_fixture"], signal_id
        assert meta["refresh_every_session"] == (meta["refresh_ttl_days"] is None), signal_id


def test_unknown_signal_ids_are_rejected() -> None:
    with pytest.raises(ContractError, match="unknown signal id"):
        SignalResult.from_dict({"id": "made.up", "v": 1, "ctx": "window", "ok": True, "ms": 1})


def test_booleans_are_not_accepted_as_numbers() -> None:
    with pytest.raises(ContractError, match="boolean"):
        SignalResult.from_dict(
            {"id": "env.navigator", "v": True, "ctx": "window", "ok": True, "ms": 1}
        )


def test_plan_example_carries_probe_parameters_for_the_page_nonce() -> None:
    plan = CollectionPlan.from_dict(load_example("collection-plan.example.json"))
    request = PlanRequest.from_dict(load_example("plan-request.example.json"))
    assert plan.probes is not None
    assert {"media.ice", "net.dns.resolver"} <= set(plan.collect)
    turn = plan.probes.ice_servers[1]
    assert turn.username is not None
    expiry, nonce = turn.username.split(":")
    issued = datetime.fromisoformat(plan.issued_at.replace("Z", "+00:00"))
    assert int(expiry) == int(issued.timestamp()) + 600
    assert nonce == request.nonce
    # The example credential was computed with this fake secret (TURN REST API, HMAC-SHA1).
    mac = hmac.new(b"example-turn-secret-do-not-use", turn.username.encode(), hashlib.sha1)
    assert turn.credential == base64.b64encode(mac.digest()).decode()
    assert plan.probes.resolver_probe_url is not None
    assert request.nonce.replace("_", "-") in plan.probes.resolver_probe_url
    with pytest.raises(ContractError):
        CollectionPlan.from_dict(
            load_example("collection-plan.example.json")
            | {"probes": {"iceServers": [{"urls": ["https://not.ice"]}]}}
        )


def test_skips_name_their_execution_context() -> None:
    payload = CollectPayload.from_dict(load_example("collect-payload.example.json"))
    assert Skipped(id="render.webgpu", reason="unsupported", ctx="worker") in payload.skipped
    assert Skipped(id="hw.geolocation", reason="consent") in payload.skipped


def test_skips_never_make_a_payload_unreadable() -> None:
    """Review finding contracts-sdk-r4-1: main's evidence loader reads payloads through this view
    and ignores malformed skips (analysis-core-4)."""
    example = load_example("collect-payload.example.json")
    entries = [
        {"id": 7, "reason": "consent"},
        {"reason": "plan"},
        {"id": "env.hardware"},
        {"id": "env.intl", "reason": ""},
        {"id": "env.intl", "reason": "plan", "ctx": 1},
        "text",
        None,
        {"id": "env.screen", "reason": "a-later-reason", "ctx": "a-later-context"},
    ]
    payload = CollectPayload.from_dict(example | {"skipped": entries})
    assert payload.skipped == (
        Skipped(id="env.screen", reason="a-later-reason", ctx="a-later-context"),
    )
    for skipped in ("not an array", {"id": "env.screen"}, 7, None):
        assert CollectPayload.from_dict(example | {"skipped": skipped}).skipped == ()


# The same cases as packages/sdk/test/payload.test.ts (resolveCssProbeStylesheet).
PROBE_PATHS_REJECTED = [
    "/cp/n_3b7e19c25d4f8a60/1/s.css",  # root-relative: would drop the API's path prefix
    "https://other.example/cp/n_3b7e19c25d4f8a60/1/s.css",
    "//other.example/s.css",
    "javascript:alert(1)",
    "../cp/n_3b7e19c25d4f8a60/1/s.css",
    "cp/../../s.css",
    "./s.css",
    "cp//s.css",
    "cp/s.css?x=1",
    "cp/s.css#x",
    "cp\\s.css",
    " cp/s.css",
    "",
]


def test_css_probe_stylesheet_is_a_path_relative_to_the_plan_request() -> None:
    schema = json.loads(
        (REPO_ROOT / "schemas" / "collection-plan.schema.json").read_text(encoding="utf-8")
    )
    stylesheet = schema["properties"]["probes"]["properties"]["cssProbeStylesheetUrl"]
    assert stylesheet["pattern"] == PROBE_PATH_PATTERN
    raw = load_example("collection-plan.example.json")
    plan = CollectionPlan.from_dict(raw)
    assert plan.probes is not None
    value = plan.probes.css_probe_stylesheet_url
    assert value == "cp/n_3b7e19c25d4f8a60-hw5tdx2kcm4pr7nb/1/s.css"
    # Resolved against the plan request URL it keeps the API's host and path prefix.
    assert urljoin("https://demo.example/api/plan", value) == f"https://demo.example/api/{value}"
    assert urljoin("https://collect.example/plan", value) == f"https://collect.example/{value}"
    for rejected in [*PROBE_PATHS_REJECTED, "cp/" + "a" * 512]:
        with pytest.raises(ContractError):
            CollectionPlan.from_dict(raw | {"probes": {"cssProbeStylesheetUrl": rejected}})
