#!/bin/sh
# Reads the bundles of the last visits from the server's admin listener, as the analysis worker does
# (it runs in the server's network namespace), prints what the probes recorded and exits 0 when
# every probe is in each. Arguments: session ids (default: those of the last visits).
set -eu

if [ $# -eq 0 ]; then
  # shellcheck disable=SC2046 # one id a line
  set -- $(cat /lab/server/sid.txt)
fi
if [ $# -gt 1 ]; then
  failed=0
  for sid in "$@"; do sh "$0" "$sid" || failed=1; done
  exit "$failed"
fi
sid="$1"
dir="$(mktemp -d)"
cd "$dir"
wget -qO bundle.tar "http://127.0.0.1:9443/admin/v1/bundles/$sid"
tar xf bundle.tar
echo "session $sid: $(find . -type f ! -name bundle.tar | wc -l) files"

echo "--- network/dns.jsonl: the resolver's queries, and the page's fetch"
jq -c '.data | {type, seq, transport, resolver, qname, qtype, ecs: [.edns.options[]?.ecs | select(.) | "\(.address)/\(.sourcePrefix)"], client, proto, tls} | with_entries(select(.value != null and .value != []))' network/dns.jsonl
echo "--- network/stun.jsonl: the address of the visitor at each probe address"
jq -sc 'group_by(.data.server)[] | {server: .[0].data.server, mapped: (map(.data.client) | unique), records: length, methods: (map(.data.method) | unique)}' network/stun.jsonl
echo "--- network/css-probes.jsonl"
jq -sc 'group_by(.data.type)[] | {type: .[0].data.type, records: length, protocols: (map(.data.proto) | unique)}' network/css-probes.jsonl
echo "--- network/connections.jsonl"
jq -c '{connId, transport, listener, remote, files}' network/connections.jsonl
echo "--- net.http3.quic in network/signals.jsonl"
jq -c 'select(.id == "net.http3.quic") | .raw.connections[].meta | {version, complete, sni, alpn, datagramSizes, transportParameters: [.transportParameters[]? | .name // .id]}' network/signals.jsonl
echo "--- derived/network.json"
jq -c '.values' derived/network.json

fail=0
check() {
  name="$1"
  shift
  if "$@" >/dev/null; then echo "ok   $name"; else
    echo "FAIL $name"
    fail=1
  fi
}
check "DNS: a query and the fetch that it enabled" \
  jq -se 'any(.[]; .data.type == "query" and .data.seq == 1) and any(.[]; .data.type == "fetch" and .data.tls)' network/dns.jsonl
check "WebRTC: three probe addresses at two IP addresses, with the visitor's credentials" \
  jq -se '([.[].data.server] | unique | length == 3) and any(.[]; .data.type == "turn-auth" and .data.verdict)' network/stun.jsonl
check "CSS: the stylesheet and what its rules loaded" \
  jq -se 'any(.[]; .data.type == "stylesheet") and ([.[] | select(.data.type == "hit")] | length > 10)' network/css-probes.jsonl
check "HTTP/3: a whole ClientHello of a QUIC connection of the session" \
  jq -se 'any(.[]; .id == "net.http3.quic" and any(.raw.connections[]; .meta.complete and .meta.sni == "www.server.nunchi.test"))' network/signals.jsonl
check "HTTP/3: its fingerprint" jq -e '.values.ja4Quic | startswith("q13")' derived/network.json
check "TLS and HTTP/2 over TCP: their fingerprints" jq -e '(.values.ja4 | startswith("t13")) and .values.akamaiH2' derived/network.json
check "no observation was refused" test ! -e network/dropped.json
check "no file holds the page's nonce in a host name" sh -c '! grep -rqaE "n-[0-9a-f]{32}-[a-z2-7]{16}\\.r\\." network/tls-clienthello*.bin network/quic-initial*.bin network/tls.jsonl network/connections.jsonl'
exit "$fail"
