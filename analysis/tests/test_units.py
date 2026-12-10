"""Deduplication layer 5: repeated visits never change population statistics."""

from datetime import UTC, date, datetime, timedelta, timezone

import pytest

from nunchi_analysis.metrics import (
    Observation,
    SplitMix64,
    population_report,
    select_units,
    stored_ids_from_audit,
    visitor_uniqueness,
)

T0 = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)
MEASUREMENTS = ("fonts", "gpu", "tz", "screen")


def synthetic_population(size: int, seed: int = 5) -> list[Observation]:
    """One full observation per synthetic browser, spread over the last 20 days."""
    rng = SplitMix64(seed)
    oses = ["windows", "macos", "android", "linux"]
    out = []
    for index in range(size):
        out.append(
            Observation(
                session_id=f"s{index}",
                stored_id=f"c{index}",
                visitor_id=f"v{index}",
                observed_at=T0 - timedelta(hours=rng.below(20 * 24)),
                os=oses[rng.below(4)],
                measurements={
                    "fonts": f"f{rng.below(40)}",
                    "gpu": f"g{rng.below(6)}",
                    "tz": f"z{rng.below(5)}",
                    "screen": f"s{rng.below(8)}",
                },
            )
        )
    return out


def report_dict(observations: list[Observation]) -> dict:
    return population_report(
        observations, MEASUREMENTS, to=T0.date(), curve=True, sample_sizes=[20, 100]
    ).as_dict()


def test_repeated_visits_do_not_change_statistics() -> None:
    population = synthetic_population(300)
    baseline = report_dict(population)
    rng = SplitMix64(9)
    repeats = []
    for original in population[:120]:
        for visit in range(1 + rng.below(5)):
            # Earlier visits of the same browser, some in new sessions, some partial (delta).
            repeats.append(
                Observation(
                    session_id=original.session_id
                    if visit % 2
                    else f"{original.session_id}r{visit}",
                    stored_id=original.stored_id,
                    visitor_id=original.visitor_id,
                    observed_at=original.observed_at - timedelta(days=1 + visit),
                    os=original.os,
                    measurements=original.measurements,
                    full=visit % 3 != 0,
                )
            )
    with_repeats = report_dict(population + repeats)
    for key in ("overall", "byOs", "automation", "sampleSize"):
        assert with_repeats[key] == baseline[key]
    assert (
        with_repeats["selection"]["observationsInWindow"]
        > baseline["selection"]["observationsInWindow"]
    )


def test_a_cookieless_device_never_joins_a_stored_unit() -> None:
    """Review round 2, analysis-metrics-matching-2: a fuzzy visitorId links colliding devices."""
    first = Observation("s1", T0, {"fp": "X"}, stored_id="c1", visitor_id="v1")
    phone = Observation("s5", T0, {"fp": "X"}, visitor_id="v1")  # another device, no cookie
    other = Observation("s3", T0, {"fp": "Y"}, stored_id="c3", visitor_id="v3")
    selection = select_units([first, phone, other], to=T0.date())
    assert [u.key for u in selection.units] == ["stored:c1", "stored:c3", "visitor:v1"]
    report = population_report([first, phone, other], ["fp"], to=T0.date()).as_dict()
    assert report["overall"]["uniqueness"]["unique"] == 1
    mine = visitor_uniqueness(
        {"fp": "X"},
        selection.units,
        fingerprint="fp",
        os=None,
        exclude_unit=selection.key_of(session_id="s5"),
    )
    assert (mine.sample_size, mine.matches, mine.one_in) == (2, 1, 1.5)


def test_a_visitor_who_opts_in_and_contributes_again_is_one_unit() -> None:
    """Review round 3, analysis-metrics-matching-r3-1: the opt-in session belongs to the
    identifier the server issued in it, so the return visit joins it through the stored id."""
    opt_in = Observation(
        "s1", T0 - timedelta(days=4), {"fp": "X"}, stored_id="v_A", visitor_id="v1"
    )
    later = Observation("s2", T0, {"fp": "X"}, stored_id="v_A", visitor_id="v1")
    others = [Observation(f"o{i}", T0, {"fp": f"Y{i}"}, stored_id=f"c{i}") for i in range(8)]
    selection = select_units([opt_in, later, *others], to=T0.date())
    assert [u.key for u in selection.units if u.key.endswith("v_A")] == ["stored:v_A"]
    assert len(selection.units) == 9
    mine = visitor_uniqueness(
        {"fp": "X"},
        selection.units,
        fingerprint="fp",
        os=None,
        exclude_unit=selection.key_of(stored_id="v_A"),
    )
    assert (mine.sample_size, mine.matches, mine.one_in) == (8, 0, 9.0)


def test_a_session_that_held_two_identifiers_links_them() -> None:
    """The cookie was replaced during the session: it started with one identifier and the opt-in
    request came without it, so the server issued another (W3 records both)."""
    state = {"fp": "X"}
    earlier = Observation("s0", T0 - timedelta(days=5), state, stored_id="v_A")
    opt_in = Observation(
        "s1", T0 - timedelta(days=4), state, stored_id="v_A", other_stored_ids=["v_B"]
    )
    later = Observation("s2", T0, state, stored_id="v_B")
    selection = select_units([earlier, opt_in, later], to=T0.date())
    assert [(u.key, u.observations_in_window) for u in selection.units] == [("stored:v_A", 3)]
    apart = select_units([earlier, later], to=T0.date())  # nothing shows they are one browser
    assert [u.key for u in apart.units] == ["stored:v_A", "stored:v_B"]
    with pytest.raises(TypeError):
        Observation("s3", T0, {}, other_stored_ids="v_B")


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ({"firstPartyId": "v_B", "otherFirstPartyIds": ["v_A"]}, ("v_B", ("v_A",))),
        ({"firstPartyId": "v_B"}, ("v_B", ())),
        (
            {"firstPartyId": "v_B", "otherFirstPartyIds": ["v_A", "v_B", "v_A", "", 7, None]},
            ("v_B", ("v_A",)),
        ),
        ({"otherFirstPartyIds": ["v_A"]}, (None, ("v_A",))),
        ({"firstPartyId": None, "otherFirstPartyIds": "v_A"}, (None, ())),
        ({"firstPartyId": ""}, (None, ())),
        ({}, (None, ())),
        (None, (None, ())),
        ("v_B", (None, ())),
    ],
)
def test_stored_ids_come_from_the_persistence_audit_record(raw: object, expected: tuple) -> None:
    """Contract: ``firstPartyId`` is the identifier the browser holds when the session ends,
    ``otherFirstPartyIds`` the others the session saw."""
    assert stored_ids_from_audit(raw) == expected


def test_the_audit_record_of_a_replaced_cookie_links_both_units() -> None:
    stored, others = stored_ids_from_audit({"firstPartyId": "v_B", "otherFirstPartyIds": ["v_A"]})
    state = {"fp": "X"}
    earlier = Observation("s0", T0 - timedelta(days=5), state, stored_id="v_A")
    opt_in = Observation(
        "s1", T0 - timedelta(days=4), state, stored_id=stored, other_stored_ids=others
    )
    later = Observation("s2", T0, state, stored_id="v_B")
    selection = select_units([earlier, opt_in, later], to=T0.date())
    assert [u.key for u in selection.units] == ["stored:v_A"]


def test_a_merged_unit_is_found_from_either_identifier() -> None:
    """Review round 4, analysis-metrics-matching-r4-2: the unit is named after the smaller
    identifier, and its representative may not carry the one the visitor holds now."""
    full = Observation("s0", T0 - timedelta(days=3), {"fp": "X"}, stored_id="v_A")
    replaced = Observation(
        "s1", T0 - timedelta(days=2), {}, stored_id="v_A", other_stored_ids=["v_B"], full=False
    )
    others = [Observation(f"o{i}", T0, {"fp": f"Y{i}"}, stored_id=f"c{i}") for i in range(8)]
    outside = Observation("old", T0 - timedelta(days=90), {"fp": "Z"}, stored_id="v_old")
    selection = select_units([full, replaced, *others, outside], to=T0.date())
    assert selection.key_of(stored_id="v_B") == selection.key_of(stored_id="v_A") == "stored:v_A"
    assert selection.key_of(session_id="s1") == "stored:v_A"
    assert selection.key_of(stored_id="v_none", session_id="s0") == "stored:v_A"
    assert selection.key_of(stored_id="v_old") == "stored:v_old"  # known, though out of window
    assert selection.key_of(stored_id="v_none") is None
    assert selection.key_of(session_id="nope") is None and selection.key_of() is None
    mine = visitor_uniqueness(
        {"fp": "X"},
        selection.units,
        fingerprint="fp",
        os=None,
        exclude_unit=selection.key_of(stored_id="v_B"),
    )
    assert (mine.sample_size, mine.matches, mine.one_in) == (8, 0, 9.0)


def test_a_same_state_revisit_does_not_change_the_sample_size_curve() -> None:
    """Review round 2, analysis-metrics-matching-r2-1: the representative's session moved."""
    population = [
        Observation(
            f"s{i:03d}",
            T0 - timedelta(days=3),
            {"a": f"a{i % 120}", "b": f"b{i * 7 % 5}"},
            stored_id=f"c{i:03d}",
            os="windows",
        )
        for i in range(300)
    ]
    original = population[7]
    revisit = Observation(
        "s_ffffffffffffffff",
        T0 - timedelta(hours=1),
        original.measurements,
        stored_id=original.stored_id,
        os=original.os,
    )

    def curve(observations: list[Observation]) -> list:
        report = population_report(
            observations, ["a", "b"], to=T0.date(), sample_sizes=[50], replicates=20
        )
        return report.as_dict()["overall"]["sampleSizeCurve"]

    assert curve([*population, revisit]) == curve(population)


def test_renaming_a_unit_does_not_change_the_sample_size_curve() -> None:
    """Review analysis-metrics-matching-6: subsamples were drawn in unit-key order."""
    population = [
        Observation(
            f"s{i:03d}",
            T0 - timedelta(hours=i),
            {"a": f"a{i % 120}", "b": f"b{i * 7 % 5}"},
            visitor_id=f"v{i:03d}",
            os="windows",
        )
        for i in range(300)
    ]
    earlier = Observation("s150", T0 - timedelta(days=45), {}, visitor_id="a0", full=False)

    def curve(observations: list[Observation]) -> list:
        report = population_report(
            observations, ["a", "b"], to=T0.date(), sample_sizes=[50], replicates=20
        )
        return report.as_dict()["overall"]["sampleSizeCurve"]

    renamed = select_units([*population, earlier], to=T0.date())
    assert "visitor:a0" in {unit.key for unit in renamed.units}  # the earlier visit renamed one
    assert curve([*population, earlier]) == curve(population)


def test_identical_duplicates_of_the_latest_observation_change_nothing() -> None:
    population = synthetic_population(200)
    doubled = population + list(population)
    assert report_dict(doubled)["overall"] == report_dict(population)["overall"]


def test_the_latest_full_observation_represents_the_unit() -> None:
    old = Observation("s1", T0 - timedelta(days=3), {"tz": "old"}, stored_id="c1")
    new = Observation("s2", T0 - timedelta(days=1), {"tz": "new"}, stored_id="c1")
    partial = Observation("s3", T0, {"tz": "partial"}, stored_id="c1", full=False)
    selection = select_units([old, partial, new], to=T0.date())
    assert len(selection.units) == 1
    unit = selection.units[0]
    assert unit.key == "stored:c1"
    assert unit.observation.measurements["tz"] == "new"
    assert unit.observations_in_window == 3


def test_stored_identifiers_are_never_merged_through_a_visitor_id() -> None:
    """Review analysis-metrics-matching-2: a fuzzy visitorId links colliding devices."""
    first = Observation("s1", T0, {"fp": "X"}, stored_id="c1", visitor_id="v1")
    second = Observation("s2", T0, {"fp": "X"}, stored_id="c2", visitor_id="v1")
    third = Observation("s3", T0, {"fp": "Y"}, stored_id="c3", visitor_id="v3")
    selection = select_units([first, second, third], to=T0.date())
    assert [u.key for u in selection.units] == ["stored:c1", "stored:c2", "stored:c3"]
    report = population_report([first, second, third], ["fp"], to=T0.date()).as_dict()
    uniqueness = report["overall"]["uniqueness"]
    assert uniqueness["sampleSize"] == 3 and uniqueness["unique"] == 1


def test_visitor_ids_place_observations_without_a_stored_identifier() -> None:
    owned = Observation("s1", T0 - timedelta(days=2), {"tz": "a"}, stored_id="c1", visitor_id="v1")
    cookieless = Observation("s2", T0, {"tz": "b"}, visitor_id="v1")
    selection = select_units([owned, cookieless], to=T0.date())
    assert [u.key for u in selection.units] == ["stored:c1", "visitor:v1"]
    shared = Observation("s3", T0, {"tz": "a"}, stored_id="c3", visitor_id="v1")
    ambiguous = select_units([owned, cookieless, shared], to=T0.date())
    assert [u.key for u in ambiguous.units] == ["stored:c1", "stored:c3", "visitor:v1"]
    alone = [Observation("s4", T0, {}, visitor_id="v9"), Observation("s5", T0, {}, visitor_id="v9")]
    assert [u.key for u in select_units(alone, to=T0.date()).units] == ["visitor:v9"]
    anonymous = Observation("s6", T0, {"tz": "a"})
    assert [u.key for u in select_units([anonymous], to=T0.date()).units] == ["session:s6"]


def test_sessions_link_observations_without_identifiers() -> None:
    first = Observation("s1", T0 - timedelta(hours=1), {"tz": "a"})
    second = Observation("s1", T0, {"tz": "b"}, payload_id="p2")
    selection = select_units([first, second], to=T0.date())
    assert len(selection.units) == 1
    assert selection.units[0].observation.measurements["tz"] == "b"


def test_window_bounds_and_units_without_full_observations() -> None:
    first_instant = datetime(2026, 11, 2, tzinfo=UTC)  # 00:00Z of the window's first day
    inside = Observation("s1", first_instant, {"tz": "a"})
    before = Observation("s2", first_instant - timedelta(microseconds=1), {"tz": "a"})
    heartbeat_only = Observation("s3", T0, {}, full=False)
    next_day = Observation("s4", datetime(2026, 12, 2, tzinfo=UTC), {"tz": "a"})
    selection = select_units([inside, before, heartbeat_only, next_day], to=date(2026, 12, 1))
    assert [u.key for u in selection.units] == ["session:s1"]
    assert selection.observations_outside_window == 2
    assert selection.units_without_full_observation == 1
    window = selection.as_dict()["window"]
    assert window == {"days": 30, "from": "2026-11-02", "to": "2026-12-01"}


def test_the_window_is_counted_in_utc_days() -> None:
    late_evening_in_new_york = datetime(2026, 12, 1, 23, 30, tzinfo=timezone(timedelta(hours=-5)))
    observation = Observation("s1", late_evening_in_new_york, {"tz": "a"})  # 04:30Z on Dec 2
    assert select_units([observation], to=date(2026, 12, 1)).units == ()
    default = select_units([observation])
    assert (default.window_to, len(default.units)) == (date(2026, 12, 2), 1)
    assert select_units([], window_days=7).as_dict()["window"] == {
        "days": 7,
        "from": "1969-12-26",
        "to": "1970-01-01",
    }


def test_automation_is_reported_separately() -> None:
    population = synthetic_population(100)
    bots = [
        Observation(f"b{i}", T0, {"fonts": "f0", "gpu": "software"}, os="linux", automation=True)
        for i in range(10)
    ]
    report = population_report(population + bots, MEASUREMENTS, to=T0.date()).as_dict()
    baseline = population_report(population, MEASUREMENTS, to=T0.date()).as_dict()
    assert report["overall"] == baseline["overall"]
    assert report["automation"]["sampleSize"] == 10
    assert report["automation"]["uniqueness"]["sampleSize"] == 10


def test_reports_state_unit_window_and_sample_size() -> None:
    report = report_dict(synthetic_population(150))
    assert report["unit"] == "browser-instance"
    assert report["sampleSize"] == 150
    assert report["selection"]["window"]["days"] == 30
    assert sum(group["sampleSize"] for group in report["byOs"].values()) == 150
    assert report["overall"]["uniqueness"]["sampleSize"] == 150
    assert set(report["overall"]["smr"]) == set(MEASUREMENTS)
    assert report["algorithms"]["units"] == "units-browser-instance-v1"
    assert report["algorithms"]["uniqueness"] == "uniqueness-v2"
    assert report["overall"]["uniqueness"]["algo"] == "uniqueness-v2"


def test_overall_uniqueness_is_the_weighted_average_of_os_groups() -> None:
    report = report_dict(synthetic_population(400))
    unique_by_os = sum(group["uniqueness"]["unique"] for group in report["byOs"].values())
    assert report["overall"]["uniqueness"]["unique"] == unique_by_os


def test_naive_datetimes_and_datetime_windows_are_rejected() -> None:
    with pytest.raises(ValueError):
        Observation("s1", datetime(2026, 12, 1), {})
    with pytest.raises(TypeError):
        select_units([], to=T0)
