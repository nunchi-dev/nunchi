"""Which resolver asked for the DNS probe (``net.dns.resolver``, N8), for rule R11.

W4's authoritative servers record every query for a page's probe name and the HTTPS fetch that
follows (``observations``, which the bundle writer orders by observation time). The name travels
in plaintext, so the visitor's resolver, and anyone who sees the query on its way, can ask for it
again, with any EDNS Client Subnet, until the page nonce closes: DNS observations are not
authenticated (W4 contract, *Exposure*). Each record carries ``instance``, the server that
recorded it, and ``seq``, its arrival order from 1 among the queries and fetches of its probe
name at that instance. ``resolver_of`` concludes only what that allows:

1. **Probes.** Records belong to the probe of their name: the query name, or the fetch's host,
   lower-cased (resolvers vary the letter case) and without a trailing dot or a port. A session
   that loaded several pages has one probe per page.
2. **Arrivals.** At every instance the ``seq`` of a probe's records must run from 1 without a gap
   or a repeat. A gap is an arrival that was not recorded (a budget, the cap on resolver networks,
   a full queue) and may have been a query from another network; a repeat is a probe numbered
   again. Either way the queries are not known: ``incomplete``. So is a query or fetch record
   without its instance, number, name or resolver address.
3. **First queries.** A query that arrived first at its instance came before any fetch there:
   the browser fetches only once its resolver has answered, and anyone else can ask only after
   seeing the name, so first queries weigh most. Every probe needs one (``no-first-query``), and
   the earliest in record order gives the resolver's address.
4. **Operators.** A query comes from the network of its source address: the /24 of IPv4, the /48
   of IPv6, as W4's cap counts them. Networks that ``resolverNetworks`` gives the same ASN belong
   to one operator, since public resolvers ask from several egress networks; a network whose ASN
   is not known stands alone. Queries of the session from more than one operator leave the
   resolver unknown: ``several-resolvers``.
5. **Country.** The resolver's country is the one ``resolverNetworks`` gives every network the
   queries came from; a network without a country, or a second country, leaves it unknown.

The EDNS Client Subnet is not read: no rule of ``rules-v1`` uses it. Only the first queries'
value could be the visitor's; a later one is not verified.
"""

from __future__ import annotations

import ipaddress
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Final

__all__ = ["Resolver", "resolver_of"]

_PORT: Final = re.compile(r":[0-9]{1,5}$")
_COUNTRY: Final = re.compile(r"^[A-Za-z]{2}$")
_MAX_ASN: Final = 2**32 - 1


@dataclass(frozen=True, slots=True)
class Resolver:
    """What the DNS probe tells about the visitor's resolver.

    ``status`` is ``known`` (one operator asked), ``ambiguous`` (``reason`` says why) or
    ``absent`` (no query was recorded). ``first`` is the index in ``observations`` of the earliest
    first query and ``address`` its source address; ``networks`` lists the networks the queries
    came from in record order. ``country`` is set when ``resolverNetworks`` gives every one of
    them the same country, from its entries at the indexes ``intel``.
    """

    status: str
    reason: str | None = None
    first: int | None = None
    address: str | None = None
    networks: tuple[str, ...] = ()
    country: str | None = None
    intel: tuple[int, ...] = ()


@dataclass(frozen=True, slots=True)
class _Arrival:
    index: int
    kind: str
    probe: str
    instance: str
    seq: int
    network: str | None
    address: str | None


def _address(value: Any) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    """The IP address of ``host:port``, ``[host]:port`` or a bare address."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if text.startswith("["):
        end = text.find("]")
        rest = text[end + 1 :] if end >= 0 else ""
        if end < 0 or (rest and _PORT.fullmatch(rest) is None):
            return None
        text = text[1:end]
    elif text.count(":") == 1:
        text = text.split(":", 1)[0]
    try:
        address = ipaddress.ip_address(text.split("%", 1)[0])
    except ValueError:
        return None
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        return address.ipv4_mapped
    return address


def _network(address: ipaddress.IPv4Address | ipaddress.IPv6Address) -> str:
    bits = 24 if address.version == 4 else 48
    return str(ipaddress.ip_network(f"{address}/{bits}", strict=False))


def _probe(value: Any, *, host: bool) -> str | None:
    if not isinstance(value, str):
        return None
    name = value.strip().lower()
    if host:
        name = _PORT.sub("", name)
    name = name.rstrip(".")
    return name or None


def _seq(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 1 else None


def _arrivals(observations: Sequence[Any]) -> list[_Arrival] | None:
    """The query and fetch records, or ``None`` when one lacks what ordering it needs."""
    out: list[_Arrival] = []
    for index, record in enumerate(observations):
        if not isinstance(record, Mapping) or record.get("type") not in ("query", "fetch"):
            continue
        kind = record["type"]
        instance, seq = record.get("instance"), _seq(record.get("seq"))
        probe = _probe(record.get("qname" if kind == "query" else "host"), host=kind == "fetch")
        if not isinstance(instance, str) or not instance or seq is None or probe is None:
            return None
        network = address = None
        if kind == "query":
            parsed = _address(record.get("resolver"))
            if parsed is None:
                return None
            network, address = _network(parsed), str(parsed)
        out.append(_Arrival(index, kind, probe, instance, seq, network, address))
    return out


def _intel(entries: Any) -> dict[str, list[tuple[int, Mapping[str, Any]]]]:
    """``resolverNetworks`` entries by network."""
    out: dict[str, list[tuple[int, Mapping[str, Any]]]] = {}
    if not isinstance(entries, Sequence) or isinstance(entries, (str, bytes)):
        return out
    for index, entry in enumerate(entries):
        if not isinstance(entry, Mapping) or not isinstance(entry.get("network"), str):
            continue
        try:
            network = ipaddress.ip_network(entry["network"], strict=False)
        except ValueError:
            continue
        out.setdefault(str(network), []).append((index, entry))
    return out


def _agreed(entries: list[tuple[int, Mapping[str, Any]]], name: str) -> Any:
    """The value every entry gives ``name``, valid for that field, or ``None``."""
    values = set()
    for _, entry in entries:
        value = entry.get(name)
        if name == "asn":
            valid = isinstance(value, int) and not isinstance(value, bool) and 0 < value <= _MAX_ASN
        else:
            valid = isinstance(value, str) and _COUNTRY.fullmatch(value) is not None
            value = value.upper() if valid else value
        if not valid:
            return None
        values.add(value)
    return values.pop() if len(values) == 1 else None


def resolver_of(observations: Sequence[Any], resolver_networks: Any = None) -> Resolver:
    """Judge the resolver from N8's ``observations`` and its ``resolverNetworks`` (module
    docstring). Records it cannot use make the answer ``ambiguous``, never a wrong one."""
    arrivals = _arrivals(observations)
    if arrivals is None:
        return Resolver("ambiguous", "incomplete")
    queries = [arrival for arrival in arrivals if arrival.kind == "query"]
    if not queries:
        return Resolver("absent")
    networks = tuple(dict.fromkeys(query.network for query in queries if query.network))
    by_instance: dict[tuple[str, str], dict[int, _Arrival]] = {}
    for arrival in arrivals:
        numbers = by_instance.setdefault((arrival.probe, arrival.instance), {})
        if arrival.seq in numbers:
            return Resolver("ambiguous", "incomplete", networks=networks)
        numbers[arrival.seq] = arrival
    firsts: dict[str, list[_Arrival]] = {}
    for (probe, _), numbers in by_instance.items():
        if sorted(numbers) != list(range(1, len(numbers) + 1)):
            return Resolver("ambiguous", "incomplete", networks=networks)
        firsts.setdefault(probe, [])
        if numbers[1].kind == "query":
            firsts[probe].append(numbers[1])
    if not all(firsts.values()):
        return Resolver("ambiguous", "no-first-query", networks=networks)
    first = min((query for found in firsts.values() for query in found), key=lambda q: q.index)
    intel = _intel(resolver_networks)
    operators = {
        ("asn", asn) if (asn := _agreed(intel.get(net, []), "asn")) else ("network", net)
        for net in networks
    }
    if len(operators) > 1:
        return Resolver("ambiguous", "several-resolvers", first.index, first.address, networks)
    countries = {_agreed(intel.get(net, []), "country") for net in networks}
    country = countries.pop() if len(countries) == 1 else None
    cited = tuple(intel[net][0][0] for net in networks if net in intel) if country else ()
    return Resolver("known", None, first.index, first.address, networks, country, cited)
