"""The resolver of the DNS probe (rules.resolver): W4's records are not authenticated, so the
judgment weighs the first arrivals and draws no conclusion from queries of several resolvers."""

from __future__ import annotations

from typing import Any

import pytest
from synthetic import PROBE, dns_fetch, dns_query, dns_refused, resolver_network

from nunchi_analysis.rules.resolver import Resolver, resolver_of

KR = resolver_network("198.51.100.0/24", "198.51.100.53", "KR")
SECOND_PAGE = "n-synthetic-second-p3c8w.r.lab.example"


def test_a_query_before_the_fetch_names_the_resolver() -> None:
    found = resolver_of([dns_query(1), dns_fetch(2)], [KR])
    assert found == Resolver("known", None, 0, "198.51.100.53", ("198.51.100.0/24",), "KR", (0,))


def test_a_query_about_a_service_is_none_of_the_probe() -> None:
    """W4 records a browser's question about the port of a URL without a number."""
    service = {
        **dns_query(1, "192.0.2.77"),
        "type": "service-query",
        "qname": f"_8443._https.{PROBE}",
    }
    del service["seq"]
    observed = [dns_query(1), service, dns_query(2), dns_fetch(3)]
    assert resolver_of(observed, [KR]) == Resolver(
        "known", None, 0, "198.51.100.53", ("198.51.100.0/24",), "KR", (0,)
    )
    assert resolver_of([service], [KR]).status == "absent"


def test_without_queries_there_is_no_resolver() -> None:
    assert resolver_of([]) == Resolver("absent")
    assert resolver_of([dns_fetch(1)], [KR]).status == "absent"
    assert resolver_of(["query", None, {"type": "stun"}]).status == "absent"


def test_queries_from_several_networks_are_ambiguous() -> None:
    """W4: queries after the visitor's own can come from anyone who saw the plaintext name."""
    observer = dns_query(3, "192.0.2.77")
    found = resolver_of([dns_query(1), dns_fetch(2), observer], [KR])
    assert (found.status, found.reason) == ("ambiguous", "several-resolvers")
    assert (found.first, found.address) == (0, "198.51.100.53")
    assert found.networks == ("198.51.100.0/24", "192.0.2.0/24")
    assert found.country is None
    racing = resolver_of([dns_query(1, "192.0.2.77"), dns_query(2), dns_fetch(3)])
    assert racing.reason == "several-resolvers"


def test_networks_of_one_asn_are_one_operator() -> None:
    """Public resolvers ask from several egress networks; W5 counts one ASN as one operator."""
    observed = [dns_query(1), dns_query(2, "198.51.101.9"), dns_fetch(3)]
    egress = resolver_network("198.51.101.0/24", "198.51.101.9", "KR")
    found = resolver_of(observed, [KR, egress])
    assert (found.status, found.country, found.intel) == ("known", "KR", (0, 1))
    assert resolver_of(observed, [KR]).reason == "several-resolvers"  # one ASN unknown
    other_asn = resolver_network("198.51.101.0/24", "198.51.101.9", "KR", asn=64502)
    assert resolver_of(observed, [KR, other_asn]).reason == "several-resolvers"
    abroad = resolver_network("198.51.101.0/24", "198.51.101.9", "JP")
    two_countries = resolver_of(observed, [KR, abroad])
    assert (two_countries.status, two_countries.country, two_countries.intel) == ("known", None, ())


@pytest.mark.parametrize("asn", [None, 0, True, "64501", 2**32, -1])
def test_an_unusable_asn_leaves_the_network_on_its_own(asn: Any) -> None:
    egress = resolver_network("198.51.101.0/24", "198.51.101.9", "KR", asn=asn)
    observed = [dns_query(1), dns_query(2, "198.51.101.9")]
    assert resolver_of(observed, [KR, egress]).reason == "several-resolvers"


@pytest.mark.parametrize("country", [None, "", "KOR", "K1", 410, ["KR"]])
def test_an_unusable_country_leaves_the_country_unknown(country: Any) -> None:
    entry = resolver_network("198.51.100.0/24", "198.51.100.53", country)
    found = resolver_of([dns_query(1)], [entry])
    assert (found.status, found.country) == ("known", None)


def test_conflicting_entries_of_one_network_say_nothing() -> None:
    other = resolver_network("198.51.100.0/24", "198.51.100.53", "JP", asn=64999)
    found = resolver_of([dns_query(1)], [KR, other])
    assert (found.status, found.country) == ("known", None)
    observed = [dns_query(1), dns_query(2, "198.51.101.9")]
    egress = resolver_network("198.51.101.0/24", "198.51.101.9", "KR")
    assert resolver_of(observed, [KR, other, egress]).reason == "several-resolvers"


@pytest.mark.parametrize(
    "entries",
    [
        None,
        "198.51.100.0/24",
        {"network": "198.51.100.0/24", "country": "KR"},
        [{"network": "198.51.100.0/23", "asn": 64501, "country": "KR"}],
        [{"network": "not a network", "country": "KR"}, None, 7],
    ],
)
def test_ip_data_of_no_query_network_is_not_used(entries: Any) -> None:
    found = resolver_of([dns_query(1)], entries)
    assert (found.status, found.country) == ("known", None)


def test_ip_data_may_name_the_network_by_an_address_in_it() -> None:
    entry = resolver_network("198.51.100.53/24", "198.51.100.53", "KR")
    assert resolver_of([dns_query(1)], [entry]).country == "KR"


@pytest.mark.parametrize(
    "observed",
    [
        [dns_query(1), dns_query(3)],  # arrival 2 was not recorded
        [dns_query(2), dns_fetch(3)],  # the first arrival was not recorded
        [dns_query(1), dns_fetch(1)],  # numbered twice
        [dns_query(1), {**dns_fetch(2), "seq": None}],
        [dns_query(1), {**dns_query(2), "seq": True}],
        [dns_query(1), {**dns_query(2), "seq": 0}],
        [dns_query(1), {**dns_query(2), "seq": "2"}],
        [dns_query(1), {**dns_query(2), "qname": None}],
        [dns_query(1), {**dns_fetch(2), "host": "."}],
        [dns_query(1), {**dns_query(2), "resolver": "resolver.example:53"}],
        [dns_query(1), {**dns_query(2), "resolver": "[2001:db8::53]x"}],
    ],
)
def test_arrivals_that_were_not_recorded_leave_the_queries_unknown(observed: list[Any]) -> None:
    found = resolver_of(observed, [KR])
    assert (found.status, found.reason, found.country) == ("ambiguous", "incomplete", None)


def test_a_refused_query_leaves_the_resolver_unknown() -> None:
    """W4 writes a refused record when its store does not record a query of the nonce: over a
    budget, from a ninth network, or on a store failure. Whoever saw the name first can bring
    that about from one operator, so every recorded query may be an observer's. The record's
    seq is its own series' number 1, which repeats none of the probe's."""
    observed = [dns_query(1), dns_fetch(2), dns_refused()]
    found = resolver_of(observed, [KR])
    assert found == Resolver("ambiguous", "refused", networks=("198.51.100.0/24",))
    assert resolver_of([dns_refused()], [KR]) == Resolver("ambiguous", "refused")
    other_page = [dns_query(1), dns_fetch(2), dns_refused(probe=SECOND_PAGE)]
    assert resolver_of(other_page, [KR]).reason == "refused"  # one verdict for every page


def test_dropped_dns_observations_leave_the_resolver_unknown() -> None:
    """Past the session's budgets the store keeps no later DNS observation, not even a refused
    record, so the recorded queries may not be all of them (network/dropped.json)."""
    observed = [dns_query(1), dns_fetch(2)]
    found = resolver_of(observed, [KR], dropped=1)
    assert found == Resolver("ambiguous", "dropped", networks=("198.51.100.0/24",))
    assert resolver_of([], [KR], dropped=1) == Resolver("ambiguous", "dropped")
    assert resolver_of(observed, [KR], dropped=0).status == "known"


def test_a_query_after_the_fetch_is_no_first_query() -> None:
    found = resolver_of([dns_fetch(1), dns_query(2)], [KR])
    assert (found.status, found.reason) == ("ambiguous", "no-first-query")
    assert found.networks == ("198.51.100.0/24",)


def test_the_store_numbers_a_nonce_for_every_instance_together() -> None:
    """W4 #22 (91694f0): the evidence store numbers a nonce's queries and fetches in the order it
    took them, for every instance together and across restarts. W4's lab run stored two queries
    as 1 and 2 and the fetch as 3."""
    lab = [dns_query(1), dns_query(2, "198.51.100.54", instance="ns2"), dns_fetch(3)]
    found = resolver_of(lab, [KR])
    assert (found.status, found.first, found.address) == ("known", 0, "198.51.100.53")
    assert found.country == "KR"
    ns2_first = [dns_query(1, "198.51.100.54", instance="ns2"), dns_fetch(2), dns_query(3)]
    assert resolver_of(ns2_first, [KR]).address == "198.51.100.54"
    per_instance = [dns_query(1, instance="ns2"), dns_fetch(1), dns_query(2)]  # before 91694f0
    assert resolver_of(per_instance, [KR]).reason == "incomplete"
    fetched_first = [dns_fetch(1), dns_query(2, instance="ns2"), dns_query(3)]
    assert resolver_of(fetched_first, [KR]).reason == "no-first-query"
    unnamed = [dns_query(1), {**dns_query(2), "instance": ""}, dns_fetch(3)]
    assert resolver_of(unnamed, [KR]).status == "known"  # the number alone orders a record


def test_a_name_with_more_labels_shares_the_numbers_of_its_nonce() -> None:
    """A query for the probe name with a label in front takes a number of the same nonce, so the
    probe's own records show a gap."""
    longer = {**dns_query(2, "192.0.2.77"), "qname": "x." + PROBE}
    found = resolver_of([dns_query(1), longer, dns_fetch(3)], [KR])
    assert (found.status, found.reason) == ("ambiguous", "incomplete")


def test_each_page_of_a_session_is_its_own_probe() -> None:
    second_page = [
        dns_query(1, probe=SECOND_PAGE),
        dns_fetch(2, probe=SECOND_PAGE),
    ]
    found = resolver_of([dns_query(1), dns_fetch(2), *second_page], [KR])
    assert (found.status, found.country) == ("known", "KR")
    moved = [dns_query(1, "192.0.2.77", probe=SECOND_PAGE)]
    assert resolver_of([dns_query(1), *moved], [KR]).reason == "several-resolvers"
    unanswered = [dns_fetch(1, probe=SECOND_PAGE), dns_query(2, probe=SECOND_PAGE)]
    assert resolver_of([dns_query(1), *unanswered], [KR]).reason == "no-first-query"


def test_names_match_whatever_their_letter_case_dot_or_port() -> None:
    fetch = {**dns_fetch(2), "host": PROBE.upper() + ".:443"}
    query = {**dns_query(3), "qname": PROBE}
    assert resolver_of([dns_query(1), fetch, query], [KR]).status == "known"


def test_ipv6_and_mapped_resolvers_count_by_their_network() -> None:
    v6 = resolver_of([dns_query(1, "2001:db8:1:2::53"), dns_query(2, "2001:db8:1:ff::9")])
    assert (v6.status, v6.address, v6.networks) == (
        "known",
        "2001:db8:1:2::53",
        ("2001:db8:1::/48",),
    )
    mapped = {**dns_query(1), "resolver": "[::ffff:198.51.100.53]:53"}
    assert resolver_of([mapped], [KR]).country == "KR"
    bare = {**dns_query(1), "resolver": "198.51.100.53"}
    assert resolver_of([bare], [KR]).address == "198.51.100.53"
    scoped = resolver_of([{**dns_query(1), "resolver": "[fe80::53%eth0]:53"}])
    assert scoped.networks == ("fe80::/48",)


def test_ecs_values_do_not_change_the_judgment() -> None:
    """No rule of rules-v1 reads the EDNS Client Subnet, and later queries' values are not
    verified: a query from the same network with another subnet changes nothing."""
    observed = [dns_query(1, ecs="203.0.113.0/24"), dns_fetch(2), dns_query(3, ecs="192.0.2.0/24")]
    assert resolver_of(observed, [KR]) == Resolver(
        "known", None, 0, "198.51.100.53", ("198.51.100.0/24",), "KR", (0,)
    )
