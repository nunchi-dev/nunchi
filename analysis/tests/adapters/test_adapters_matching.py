"""Fidelity-C model of Fingerprint Pro matching, checked against WWW 2026 Table 3 and §4."""

from __future__ import annotations

import dataclasses
from typing import Any

import pytest
from adapter_inputs import complete, with_raw

from nunchi_analysis.adapters.base import Missing
from nunchi_analysis.adapters.evidence import RawEvidence, SignalRecord
from nunchi_analysis.adapters.jsvalue import UNDEFINED
from nunchi_analysis.adapters.matching import (
    ATTRIBUTE_CLASSES,
    AttributeClass,
    FingerprintProMatching,
    MatchingSession,
    Observation,
    decide,
    observe,
)
from nunchi_analysis.adapters.report import report_entry

Chromium = tuple[RawEvidence, dict[str, Any]]

BASE = Observation(
    attributes={name: f"{name}-v1" for name in ATTRIBUTE_CLASSES},
    ip="198.51.100.23",
)
SAME_SUBNET_IP = "198.51.100.99"
OTHER_SUBNET_IP = "198.51.101.23"

# Table 3, one column per condition: same IP, new IP outside the /24, private mode.
EXPECTED = {
    AttributeClass.IGNORED: ((True, set()), (True, set()), (True, set())),
    AttributeClass.STRICT_OUTSIDE_SUBNET: ((True, set()), (False, set()), (True, set())),
    AttributeClass.STRICT_UNLESS_PRIVATE: ((False, set()), (False, set()), (True, set())),
    AttributeClass.ALWAYS_NEW: ((False, set()), (False, set()), (False, set())),
    AttributeClass.TAMPERING: ((False, {"tampering"}),) * 3,
    AttributeClass.BOT: ((False, {"bot"}),) * 3,
}


def _changed(
    attribute: str, *, ip: str, private: bool = False, cookie: str | None = None
) -> Observation:
    attributes = dict(BASE.attributes, **{attribute: f"{attribute}-v2"})
    return Observation(attributes=attributes, ip=ip, cookie=cookie, private_mode=private)


@pytest.mark.parametrize("attribute", sorted(ATTRIBUTE_CLASSES))
def test_single_attribute_changes_follow_table_3(attribute: str) -> None:
    same_ip, new_ip, private = EXPECTED[ATTRIBUTE_CLASSES[attribute]]
    for (same, flags), current in (
        (same_ip, _changed(attribute, ip=BASE.ip)),
        (new_ip, _changed(attribute, ip=OTHER_SUBNET_IP)),
        (private, _changed(attribute, ip=BASE.ip, private=True)),
    ):
        decision = decide(BASE, current)
        assert (decision.same_visitor, set(decision.flags)) == (same, flags), decision.reason


def test_same_subnet_behaves_like_same_ip() -> None:
    for attribute, cls in ATTRIBUTE_CLASSES.items():
        if cls is AttributeClass.STRICT_OUTSIDE_SUBNET:
            assert decide(BASE, _changed(attribute, ip=SAME_SUBNET_IP)).same_visitor


def test_cookie_overrides_every_change_but_keeps_the_tampering_flag() -> None:
    previous = Observation(BASE.attributes, BASE.ip, cookie="vid-1")
    for attribute in ATTRIBUTE_CLASSES:
        decision = decide(previous, _changed(attribute, ip=OTHER_SUBNET_IP, cookie="vid-1"))
        assert decision.same_visitor and decision.reason == "cookie"
        expected = (
            {"tampering"} if ATTRIBUTE_CLASSES[attribute] is AttributeClass.TAMPERING else set()
        )
        if ATTRIBUTE_CLASSES[attribute] is AttributeClass.BOT:
            expected = {"bot"}
        assert set(decision.flags) == expected


def test_observation_from_evidence_and_sessions(chromium: Chromium) -> None:
    evidence = complete(chromium[0])
    first, missing = observe(evidence)
    assert missing == ()
    assert first.ip == "198.51.100.23" and first.cookie == "lab-visitor-0001"
    adapter_result = FingerprintProMatching().compute(evidence)
    assert adapter_result.value is not None and adapter_result.value.startswith("model-")

    session = MatchingSession()
    visitor, _ = session.visit(Observation(first.attributes, first.ip))
    # A UA patch update and a new address in the same /24: same visitor.
    patched = with_raw(
        evidence, "env.navigator", userAgent=first.attributes["uaVersion"].replace("159", "160")
    )
    patched = with_raw(patched, "net.ip.intel", ip=SAME_SUBNET_IP)
    second, _ = observe(patched)
    assert session.visit(Observation(second.attributes, second.ip))[0] == visitor
    # A different colour depth: a new visitor.
    deeper = with_raw(evidence, "env.screen", colorDepth=30)
    third, _ = observe(deeper)
    assert session.visit(Observation(third.attributes, third.ip))[0] != visitor


def test_unsupported_attributes_are_observed_but_policy_inputs_stay_gaps(
    chromium: Chromium,
) -> None:
    evidence = complete(chromium[0])
    no_webgl = evidence.replace(skip={"render.webgl-params": "unsupported"})
    observation, missing = observe(no_webgl)
    assert missing == ()
    webgl = {name for name in observation.attributes if name.startswith("webgl")}
    assert webgl and all(observation.attributes[name] is UNDEFINED for name in webgl)
    result = FingerprintProMatching().compute(no_webgl)
    assert result.value is not None
    assert result.value != FingerprintProMatching().compute(evidence).value
    # Private-mode detection drives the matching policy itself: never read as a value.
    no_privacy = evidence.replace(skip={"env.privacy-traces": "unsupported"})
    gap = FingerprintProMatching().compute(no_privacy)
    assert gap.value is None
    assert {(m.signal, m.reason) for m in gap.missing} == {
        ("env.privacy-traces", "skipped:unsupported")
    }


@pytest.mark.parametrize("raw", [{"firstPartyId": None}, {}], ids=["null", "absent"])
def test_without_a_first_party_id_cookie_there_is_no_value(
    chromium: Chromium, raw: dict[str, Any]
) -> None:
    # Only visitors who opt into the research contribution get a first-party ID cookie.
    evidence = complete(chromium[0]).replace(raw={"storage.persistence-audit": raw})
    result = FingerprintProMatching().compute(evidence)
    assert result.value is None
    assert result.missing == (
        Missing("storage.persistence-audit", "not-issued", "firstPartyId", "cookie"),
    )
    assert report_entry(result)["missing"] == [
        {
            "signal": "storage.persistence-audit",
            "reason": "unavailable",
            "detail": "not-issued",
            "field": "firstPartyId",
            "component": "cookie",
        }
    ]


def test_an_unknown_private_mode_is_neither_a_gap_nor_lenient(chromium: Chromium) -> None:
    # The SDK sends privateMode null until a detector decides (W1, env.privacy-traces).
    evidence = with_raw(complete(chromium[0]), "env.privacy-traces", privateMode=None)
    observation, missing = observe(evidence)
    assert missing == () and observation.private_mode is None
    result = FingerprintProMatching().compute(evidence)
    assert result.value is not None and result.components["privateMode"] is None
    # A normal-mode attribute change is a new visitor unless private mode was detected.
    changed = dict(observation.attributes, acceptHeader=["text/html"])
    unknown = Observation(changed, observation.ip, private_mode=None)
    assert not decide(observation, unknown).same_visitor
    detected = Observation(changed, observation.ip, private_mode=True)
    assert decide(observation, detected).reason == "private-mode-lenient"


def test_the_first_party_id_comes_from_the_server_record(chromium: Chromium) -> None:
    # W3 writes a server record with firstPartyId when the request carries the nunchi_vid
    # cookie; the SDK's own window record of the audit has no id.
    audit = "storage.persistence-audit"
    full = complete(chromium[0])
    server = full.signals[audit]
    window = SignalRecord(id=audit, ok=True, raw={"firstPartyId": None})
    both = dataclasses.replace(
        full,
        signals={**full.signals, audit: window},
        contexts={audit: {"window": window, "server": server}},
    )
    observation, missing = observe(both)
    assert missing == () and observation.cookie == "lab-visitor-0001"
    assert FingerprintProMatching().compute(both).value is not None
    no_cookie = dataclasses.replace(both, contexts={audit: {"window": window}})
    assert FingerprintProMatching().compute(no_cookie).missing == (
        Missing(audit, "not-issued", "firstPartyId", "cookie"),
    )
    # No record at all is the default state too; a skipped audit keeps its own reason.
    dropped = FingerprintProMatching().compute(full.replace(drop=[audit]))
    assert [m.reason for m in dropped.missing] == ["not-issued"]
    skipped = FingerprintProMatching().compute(full.replace(skip={audit: "consent"}))
    assert [(m.reason, m.field) for m in skipped.missing] == [("skipped:consent", None)]


IOS_17_4 = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like "
    "Gecko) Version/17.4 Mobile/15E148 Safari/604.1"
)


def test_an_ios_update_is_not_a_user_agent_change(chromium: Chromium) -> None:
    # iOS writes the OS version with underscores; 17_4 -> 17_4_1 is an update, not tampering.
    evidence = complete(chromium[0])
    before, _ = observe(with_raw(evidence, "env.navigator", userAgent=IOS_17_4))
    updated = IOS_17_4.replace("17_4", "17_4_1").replace("Version/17.4", "Version/17.4.1")
    after, _ = observe(with_raw(evidence, "env.navigator", userAgent=updated))
    assert before.attributes["browserFamily"] == after.attributes["browserFamily"]
    decision = decide(
        Observation(before.attributes, before.ip), Observation(after.attributes, after.ip)
    )
    assert decision.same_visitor and not decision.flags
    assert (decision.reason, decision.changed) == ("attributes-match", ())  # uaVersion is ignored


def test_a_version_number_is_ascii_digits(chromium: Chromium) -> None:
    # r13-4: which other digits \d takes depends on Python's Unicode version, and derive-v2 seals
    # this attribute.
    evidence = with_raw(chromium[0], "env.navigator", userAgent=f"Chrome/143.0 {chr(0x663)}")
    observation, _ = observe(evidence)
    assert observation.attributes["browserFamily"] == f"Chrome/# {chr(0x663)}"


def test_a_client_supplied_first_party_id_is_ignored(chromium: Chromium) -> None:
    # nunchi_vid is HttpOnly and only the server records it; the SDK's audit has no such field.
    audit = "storage.persistence-audit"
    full = complete(chromium[0])
    forged = SignalRecord(id=audit, ok=True, raw={"firstPartyId": "v_" + "0" * 32})
    client_only = dataclasses.replace(
        full, signals={**full.signals, audit: forged}, contexts={audit: {"window": forged}}
    )
    result = FingerprintProMatching().compute(client_only)
    assert result.value is None and result.components["cookie"] is None
    assert result.missing == (Missing(audit, "not-issued", "firstPartyId", "cookie"),)
    with_server = dataclasses.replace(
        client_only, contexts={audit: {"window": forged, "server": full.signals[audit]}}
    )
    assert observe(with_server)[0].cookie == "lab-visitor-0001"
    failed = SignalRecord(id=audit, ok=False, raw=None, ctx="server", err_name="TimeoutError")
    failing = dataclasses.replace(full, signals={**full.signals, audit: failed}, contexts={})
    assert [m.reason for m in FingerprintProMatching().compute(failing).missing] == [
        "failed:TimeoutError"
    ]


def test_missing_server_inputs_are_reported(chromium: Chromium) -> None:
    evidence = complete(chromium[0]).replace(drop=["net.ip.intel", "storage.persistence-audit"])
    result = FingerprintProMatching().compute(evidence)
    assert result.value is None
    assert {m.signal for m in result.missing} == {"net.ip.intel", "storage.persistence-audit"}
