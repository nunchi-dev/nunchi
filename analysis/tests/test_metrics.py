import dataclasses
import math
import random
from collections import Counter
from decimal import Decimal, localcontext

import pytest

from nunchi_analysis.metrics import (
    UNIQUENESS,
    UNIQUENESS_V2,
    SplitMix64,
    cohort_size_histogram,
    cumulative_uniqueness,
    sample_indices,
    sample_size_curve,
    shannon_entropy,
    share_unique,
    simpson_index,
    single_measurement_removal,
    surprisal,
    unique_count,
    uniqueness,
)
from nunchi_analysis.versioning import UnknownAlgorithmError


def test_uniqueness_of_a_small_population() -> None:
    values = ["a", "a", "b", "c"]
    stats = uniqueness(values)
    assert (stats.sample_size, stats.distinct, stats.unique) == (4, 3, 2)
    assert stats.share_unique == share_unique(values) == 0.5
    # Unbiased Simpson: sum n(n-1) / (N(N-1)) = 2 / 12, not the plug-in sum p^2 = 6 / 16.
    assert stats.simpson == simpson_index(values) == pytest.approx(1 / 6)
    assert stats.simpson_one_in == pytest.approx(6)
    assert stats.entropy_bits == shannon_entropy(values) == pytest.approx(1.5)
    assert stats.normalized_entropy == pytest.approx(0.75)
    assert stats.cohorts == ((1, 2), (2, 1))
    assert cohort_size_histogram(values) == {1: 2, 2: 1}
    assert surprisal(values) == pytest.approx([1, 1, 2, 2])


def test_degenerate_populations() -> None:
    assert uniqueness([]).share_unique is None
    assert uniqueness([]).simpson is None
    single = uniqueness(["x"])
    assert single.share_unique == 1.0 and single.simpson is None and single.simpson_one_in is None
    same = uniqueness(["x"] * 5)
    assert same.simpson == 1.0 and same.unique == 0 and same.entropy_bits == 0.0


def test_none_is_an_ordinary_value() -> None:
    assert uniqueness([None, None, "a"]).unique == 1


# Four units, two measurements: (A, B) = (1, x), (2, x), (1, y), (1, y).
RECORDS = [{"A": 1, "B": "x"}, {"A": 2, "B": "x"}, {"A": 1, "B": "y"}, {"A": 1, "B": "y"}]


def test_single_measurement_removal() -> None:
    smr = single_measurement_removal(RECORDS, ["A", "B"])
    assert unique_count(RECORDS, ["A", "B"]) == 2
    # Without A only B is left (x, x, y, y): both unique units lose uniqueness.
    assert (smr["A"].unique_before, smr["A"].lost, smr["A"].smr) == (2, 2, 1.0)
    # Without B only A is left (1, 2, 1, 1): unit 2 stays unique, unit 1 does not.
    assert (smr["B"].lost, smr["B"].smr) == (1, 0.5)


def test_smr_is_none_without_unique_units() -> None:
    smr = single_measurement_removal([{"A": 1}, {"A": 1}], ["A"])
    assert smr["A"].smr is None


def test_greedy_curve_follows_mozilla_ranking() -> None:
    curve = cumulative_uniqueness(RECORDS, ["B", "A"])
    assert [(s.rank, s.measurement, s.unique, s.newly_unique) for s in curve] == [
        (1, "A", 1, 1),
        (2, "B", 2, 1),
    ]
    assert curve[-1].share_unique == 0.5
    assert cumulative_uniqueness(RECORDS, ["B", "A"], max_steps=1)[0].measurement == "A"
    assert cumulative_uniqueness([], ["A"]) == ()


def test_grouping_counts_uniqueness_within_each_group() -> None:
    records = [{"os": "win", "A": 1}, {"os": "mac", "A": 1}, {"os": "mac", "A": 1}]
    assert unique_count(records, ["A"]) == 0
    assert unique_count(records, ["A"], within=lambda r: r["os"]) == 1
    curve = cumulative_uniqueness(records, ["A"], within=lambda r: r["os"])
    assert curve[0].unique == 1  # already unique as the only Windows record
    assert curve[0].newly_unique == 0


def test_metrics_agree_with_brute_force_on_random_populations() -> None:
    rng = SplitMix64(7)
    names = ["m0", "m1", "m2", "m3", "m4"]
    records = [{name: rng.below(3 + i) for i, name in enumerate(names)} for _ in range(300)]

    def brute_unique(subset: list[str]) -> set[int]:
        keys = [tuple(r[m] for m in subset) for r in records]
        return {i for i, key in enumerate(keys) if keys.count(key) == 1}

    full = brute_unique(names)
    smr = single_measurement_removal(records, names)
    for name in names:
        rest = brute_unique([m for m in names if m != name])
        assert smr[name].lost == len(full - rest)
    curve = cumulative_uniqueness(records, names)
    chosen: list[str] = []
    for step in curve:
        chosen.append(step.measurement)
        assert step.unique == len(brute_unique(chosen))
        others = [m for m in names if m not in chosen[:-1]]
        best = max(len(brute_unique([*chosen[:-1], m])) for m in others)
        assert step.unique == best


def test_splitmix64_reference_vectors() -> None:
    rng = SplitMix64(0)
    assert [rng.next() for _ in range(3)] == [
        0xE220A8397B1DCDAF,
        0x6E789E6AA1B965F4,
        0x06C45D188009454F,
    ]


def test_sample_indices_are_distinct_and_reproducible() -> None:
    first = sample_indices(1000, 50, SplitMix64(1))
    assert len(set(first)) == 50 and all(0 <= i < 1000 for i in first)
    assert sample_indices(1000, 50, SplitMix64(1)) == first
    assert sorted(sample_indices(10, 10, SplitMix64(2))) == list(range(10))
    with pytest.raises(ValueError):
        sample_indices(5, 6, SplitMix64(0))


def test_sample_size_curve_is_deterministic_and_shows_small_sample_bias() -> None:
    rng = SplitMix64(11)
    population = [rng.below(400) for _ in range(2000)]
    curve = sample_size_curve(population, [50, 500, 2000], replicates=40, seed=3)
    assert curve == sample_size_curve(population, [2000, 500, 50], replicates=40, seed=3)
    assert [p.size for p in curve] == [50, 500, 2000]
    assert curve[-1].replicates == 1
    shares = [p.share_unique_mean for p in curve]
    assert shares[0] > shares[1] > shares[2]  # uniqueness falls as the sample grows
    for point in curve:
        assert point.share_unique_low <= point.share_unique_mean <= point.share_unique_high
    assert sample_size_curve(population, [500], replicates=40, seed=4) != curve[1:2]
    with pytest.raises(ValueError):
        sample_size_curve(population, [2001])


def test_version_1_of_the_entropy_stays_as_it_was() -> None:
    values = [f"v{i % 7}" for i in range(100)]
    first, second = uniqueness(values, UNIQUENESS), uniqueness(values)
    sizes = sorted(Counter(values).values())
    assert first.entropy_bits == -sum((n / 100) * math.log2(n / 100) for n in sizes)
    assert first.normalized_entropy == first.entropy_bits / math.log2(100)
    assert (first.as_dict()["algo"], second.as_dict()["algo"]) == (UNIQUENESS, UNIQUENESS_V2)
    assert first == dataclasses.replace(
        second,
        entropy_bits=first.entropy_bits,
        normalized_entropy=first.normalized_entropy,
        algo=UNIQUENESS,
    )
    with pytest.raises(UnknownAlgorithmError):
        uniqueness(values, "uniqueness-v3")


def test_version_2_of_the_entropy_is_the_nearest_double() -> None:
    """Review analysis-metrics-matching-r10-1: version 1 adds floats with ``sum()``, which gives
    another last digit on Python 3.11 than later, and takes the host's logarithms. Expected:
    the same H as log2(N) - sum(n log2 n) / N, to 60 digits."""
    cases = {(1, 2, 3): 1.4591479170272448, (1,) * 8: 3.0, (5,): 0.0, (): 0.0, (1, 1): 1.0}
    for sizes, bits in cases.items():
        values = [index for index, size in enumerate(sizes) for _ in range(size)]
        assert shannon_entropy(values) == bits
    rng = random.Random(10)
    for _ in range(50):
        sizes = [rng.randint(1, 400) for _ in range(rng.randint(2, 60))]
        values = [index for index, size in enumerate(sizes) for _ in range(size)]
        stats = uniqueness(values)
        with localcontext(prec=60):
            total = sum(sizes)
            log2 = [Decimal(n).ln() / Decimal(2).ln() for n in (total, *sizes)]
            bits = log2[0] - sum(n * log for n, log in zip(sizes, log2[1:], strict=True)) / total
        assert stats.entropy_bits == float(bits)
        assert stats.normalized_entropy == float(bits / log2[0])


def test_entropy_is_order_independent() -> None:
    values = [f"v{i % 7}" for i in range(100)]
    assert shannon_entropy(values) == shannon_entropy(list(reversed(values)))
    assert math.isclose(uniqueness(values).entropy_bits, shannon_entropy(values))
