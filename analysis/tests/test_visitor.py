"""Per-visitor uniqueness for the visitor report: N, k, oneIn = (N + 1) / (k + 1)."""

from datetime import UTC, datetime, timedelta

import pytest

from nunchi_analysis.metrics import (
    OTHER_OS,
    Observation,
    os_family,
    population_report,
    select_units,
    visitor_uniqueness,
)

T0 = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)


def browser(index: int, os: str | None, fp: str, **signals: str) -> Observation:
    return Observation(
        session_id=f"s{index}",
        stored_id=f"c{index}",
        observed_at=T0 - timedelta(hours=index),
        os=os,
        measurements={"browserFP": fp, **signals},
    )


POPULATION = [
    browser(0, "windows", "fp-a", tz="Asia/Seoul", gpu="nvidia"),
    browser(1, "windows", "fp-a", tz="Asia/Seoul", gpu="intel"),
    browser(2, "windows", "fp-b", tz="Europe/Berlin", gpu="nvidia"),
    browser(3, "windows", "fp-c", tz="Asia/Seoul", gpu="nvidia"),
    browser(4, "macos", "fp-a", tz="Asia/Seoul", gpu="apple"),
]


def test_one_in_counts_the_cohort_and_the_visitor() -> None:
    units = select_units(POPULATION, to=T0.date()).units
    visitor = {"browserFP": "fp-a", "tz": "Asia/Seoul", "gpu": "intel"}
    result = visitor_uniqueness(
        visitor, units, fingerprint="browserFP", os="windows", signals=["tz", "gpu", "absent"]
    )
    # Windows cohort: 4 browsers, 2 share fp-a -> (4 + 1) / (2 + 1).
    assert (result.os, result.sample_size, result.matches) == ("windows", 4, 2)
    assert result.one_in == pytest.approx(5 / 3)
    # gpu=intel: 1 match -> 5/2; tz=Asia/Seoul: 3 matches -> 5/4. Rarest first.
    assert result.rarest_signals == (("gpu", 2.5), ("tz", 1.25))
    as_dict = result.as_dict()
    assert as_dict["oneIn"] == pytest.approx(5 / 3)
    assert as_dict["rarestSignals"][0] == {"oneIn": 2.5, "signal": "gpu"}


def test_the_visitors_own_browser_is_not_counted() -> None:
    units = select_units(POPULATION, to=T0.date()).units
    visitor = dict(POPULATION[3].measurements)
    own_key = next(unit.key for unit in units if unit.observation.session_id == "s3")
    included = visitor_uniqueness(visitor, units, fingerprint="browserFP", os="windows")
    excluded = visitor_uniqueness(
        visitor, units, fingerprint="browserFP", os="windows", exclude_unit=own_key
    )
    assert (included.sample_size, included.matches) == (4, 1)
    assert (excluded.sample_size, excluded.matches) == (3, 0)
    assert excluded.one_in == 4.0  # unique among 3 others: 1 in (3 + 1)


def test_unique_visitor_in_an_empty_cohort() -> None:
    result = visitor_uniqueness({"browserFP": "x"}, [], fingerprint="browserFP", os="linux")
    assert (result.sample_size, result.matches, result.one_in) == (0, 0, 1.0)


@pytest.mark.parametrize(
    ("label", "family"),
    [("windows", "windows"), ("ipados", "ipados"), ("chromeos", "chromeos"), (None, OTHER_OS),
     ("unknown", OTHER_OS), ("freebsd", OTHER_OS)],
)  # fmt: skip
def test_os_cohorts_use_env_spec_families_and_other(label: str | None, family: str) -> None:
    assert os_family(label) == family


def test_population_reports_group_unlisted_oses_as_other() -> None:
    extra = [browser(9, None, "fp-z"), browser(10, "freebsd", "fp-y")]
    report = population_report(POPULATION + extra, ["browserFP"], to=T0.date()).as_dict()
    assert report["byOs"]["other"]["sampleSize"] == 2
    assert "simpsonOneIn" in report["overall"]["uniqueness"]
    assert "oneIn" not in report["overall"]["uniqueness"]
