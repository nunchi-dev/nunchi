# Lab fixtures for the network-fingerprint reference test

`TestLabCapturesMatchReferenceTools` (`../../lab_test.go`) replays these recorded connections through
`tlscap`, `h2cap`, `syncap` and `netfp` and requires every fingerprint to equal the value the public
reference tools reported for the same connection.

## Recordings

Recorded on 2026-12-02 with `capture.sh`, in Docker containers on a lab machine. Each client fetched
`https://tls.peet.ws/api/all` once while a sidecar container ran `dumpcap` in the client's network
namespace.

| Fixture    | Client                                                                    |
| ---------- | ------------------------------------------------------------------------- |
| `curl`     | curl 8.11.1 with OpenSSL (`curlimages/curl:8.11.1`)                         |
| `chromium` | Chromium 159.0.8154.6, headless (`mcr.microsoft.com/playwright:v1.65.2-noble`) |
| `firefox`  | Firefox 159.0, headless (`mcr.microsoft.com/playwright:v1.65.2-noble`)        |

Per fixture:

- `<name>.pcapng`: the client-to-server packets of the client's TLS connection only (SYN,
  ClientHello, encrypted records), Ethernet link type, as written by `tshark -w`.
- `<name>.keys`: the two client secrets of that connection (`CLIENT_HANDSHAKE_TRAFFIC_SECRET`,
  `CLIENT_TRAFFIC_SECRET_0`) from the client's key log; they decrypt the client's own request only.
- `<name>.json`: the reference values, keyed by tool and version.

## Reference tools

| Tool                                   | Values                                                       | Notes                                                                                     |
| -------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| tls.peet.ws (hosted TrackMe)           | `ja3`, `ja3_hash`, `ja4`, `ja4_r`, `peetprint`, `peetprint_hash`, `akamai_fingerprint`, `akamai_fingerprint_hash` | values of the service at capture time, from the response to the recorded connection |
| Wireshark 4.6.10 (`alpine:edge` tshark) | `ja3_full`, `ja3`, `ja4`, `ja4_r`                            | `tls.handshake.*` fields on the raw capture                                                |
| p0f 3.09b-3 (`debian:bookworm-slim`)   | `raw_sig` of the SYN                                         | `p0f -r <name>.pcapng`                                                                     |

Wireshark 4.4.2 and 4.6.5 disagree with the other references for Chromium: Chromium now puts a GREASE
value first in `signature_algorithms`, and those versions keep it in the third JA4 section
(`..._cca3cc876f32` instead of `..._806a8c22fdea`). Wireshark 4.6.10 and tls.peet.ws ignore it, as
the JA4 specification ignores GREASE values; Nunchi does the same.

## Data handling

These are lab recordings of clients the project controls, not visitor data. The server's packets and
the service's response (which contain the lab's public IP address) were not kept; the client packets
carry container addresses only and the requests carry no cookies. `extract.py` performs the
reduction; the raw recordings stay in the scratch directory given to `capture.sh` (`WORK`).

The repository's `.gitignore` excludes `*.pcapng` outside `repro/fixtures/`; these files were added
with `git add -f` pending the contract proposal in `docs/proposals/W3-contract.md`.

## Regenerating

```sh
WORK=/tmp/nunchi-lab ./capture.sh            # curl, chromium and firefox
WORK=/tmp/nunchi-lab ./capture.sh chromium   # one client
```

Client versions, GREASE values and extension order change with every run, so regenerated fixtures
replace the expected values as well; the test compares Nunchi with the tools, not with constants.
