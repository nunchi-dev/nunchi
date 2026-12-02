"""Deduplication layer 5: repeated visits never change population statistics."""

from datetime import UTC, datetime, timedelta

import pytest

from nunchi_analysis.metrics import Observation, SplitMix64, population_report, select_units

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
        observations, MEASUREMENTS, as_of=T0, curve=True, sample_sizes=[20, 100]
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


def test_identical_duplicates_of_the_latest_observation_change_nothing() -> None:
    population = synthetic_population(200)
    doubled = population + list(population)
    assert report_dict(doubled)["overall"] == report_dict(population)["overall"]


def test_the_latest_full_observation_represents_the_unit() -> None:
    old = Observation("s1", T0 - timedelta(days=3), {"tz": "old"}, stored_id="c1")
    new = Observation("s2", T0 - timedelta(days=1), {"tz": "new"}, stored_id="c1")
    partial = Observation("s3", T0, {"tz": "partial"}, stored_id="c1", full=False)
    selection = select_units([old, partial, new], as_of=T0)
    assert len(selection.units) == 1
    unit = selection.units[0]
    assert unit.key == "stored:c1"
    assert unit.observation.measurements["tz"] == "new"
    assert unit.observations_in_window == 3


def test_cookie_resets_are_linked_through_the_visitor_id() -> None:
    before = Observation("s1", T0 - timedelta(days=2), {"tz": "a"}, stored_id="c1", visitor_id="v1")
    after = Observation("s2", T0, {"tz": "a"}, stored_id="c2", visitor_id="v1")
    anonymous = Observation("s3", T0, {"tz": "a"})
    selection = select_units([before, after, anonymous], as_of=T0)
    assert [u.key for u in selection.units] == ["session:s3", "visitor:v1"]


def test_sessions_link_observations_without_identifiers() -> None:
    first = Observation("s1", T0 - timedelta(hours=1), {"tz": "a"})
    second = Observation("s1", T0, {"tz": "b"}, payload_id="p2")
    selection = select_units([first, second], as_of=T0)
    assert len(selection.units) == 1
    assert selection.units[0].observation.measurements["tz"] == "b"


def test_window_bounds_and_units_without_full_observations() -> None:
    inside = Observation("s1", T0 - timedelta(days=30) + timedelta(seconds=1), {"tz": "a"})
    edge = Observation("s2", T0 - timedelta(days=30), {"tz": "a"})
    heartbeat_only = Observation("s3", T0, {}, full=False)
    selection = select_units([inside, edge, heartbeat_only], as_of=T0)
    assert [u.key for u in selection.units] == ["session:s1"]
    assert selection.observations_outside_window == 1
    assert selection.units_without_full_observation == 1
    window = selection.as_dict()["window"]
    assert window == {
        "days": 30,
        "end": "2026-12-01T12:00:00.000Z",
        "start": "2026-11-01T12:00:00.000Z",
    }


def test_automation_is_reported_separately() -> None:
    population = synthetic_population(100)
    bots = [
        Observation(f"b{i}", T0, {"fonts": "f0", "gpu": "software"}, os="linux", automation=True)
        for i in range(10)
    ]
    report = population_report(population + bots, MEASUREMENTS, as_of=T0).as_dict()
    baseline = population_report(population, MEASUREMENTS, as_of=T0).as_dict()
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


def test_overall_uniqueness_is_the_weighted_average_of_os_groups() -> None:
    report = report_dict(synthetic_population(400))
    unique_by_os = sum(group["uniqueness"]["unique"] for group in report["byOs"].values())
    assert report["overall"]["uniqueness"]["unique"] == unique_by_os


def test_naive_datetimes_are_rejected() -> None:
    with pytest.raises(ValueError):
        Observation("s1", datetime(2026, 12, 1), {})
    with pytest.raises(ValueError):
        select_units([], as_of=datetime(2026, 12, 1))
