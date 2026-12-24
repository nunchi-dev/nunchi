# Probe lab

A docker compose environment that runs every W4 probe for one session and checks that their
observations land in the same session directory (evidence-bundle layout). Nothing leaves the
machine: the zones `probe.nunchi.test` and `server.nunchi.test` exist only inside the lab networks,
and no public DNS or domain is involved.

It runs the probes twice: in `nunchi-probes`, on their own, and in
[`nunchi-server`](#the-capture-server), the capture server.

| Service       | Address               | Role                                                                                   |
| ------------- | --------------------- | -------------------------------------------------------------------------------------- |
| `probe-a`     | 10.77.0.10            | STUN/TURN on UDP 3478 and 3479, authoritative DNS (UDP/TCP 53), HTTP 8080, HTTP/3 8443 |
| `probe-b`     | 10.77.0.11            | Second STUN/TURN instance on UDP 3478 (another IP, for NAT mapping behaviour)          |
| `resolver`    | 10.77.0.53            | dnsmasq: forwards each zone to its server and adds EDNS client-subnet                  |
| `nat-eim`     | 10.77.0.2 / 10.78.1.2 | NAT keeping source ports (endpoint-independent mapping)                                |
| `nat-sym`     | 10.77.0.3 / 10.78.2.2 | NAT with `--random-fully` (address-and-port-dependent mapping)                         |
| `browser-eim` | 10.78.1.20            | Headless Chromium behind `nat-eim` (profile `browser`)                                 |
| `browser-sym` | 10.78.2.20            | Headless Chromium behind `nat-sym` (profile `browser`)                                 |

`probe-a` and `probe-b` run `server/cmd/nunchi-probes`: the same probe modules nunchi-server runs,
with a directory-backed `store.Recorder` (`probe.DirRecorder`) in the shared volume `probes` instead
of the evidence store. It joins observations to sessions by page nonce, as the store does:
`sessions/<sid>/network/{stun,dns,css-probes}.jsonl` (one `store.Observation` per line), and HTTP/3
connections with their `quic-initial` captures under `conns/<id>`, bound to the session. The CSS
catalog comes from `packages/css-probes/generated/nunchi-css.v1.json`. Version 2 is beside it;
name it in `-css-catalog` only once an analysis suite reads it (packages/css-probes README).

`nunchi-probes` is lab-only and refuses to start without `-lab`: `DirRecorder` keeps files with no
retention or deletion, and only instances that share its directory join one session. In production
the modules run inside nunchi-server with the evidence store; the two STUN addresses that NAT
mapping needs are two listen addresses of that process.

## Run

```sh
docker compose -f deploy/probes/compose.yaml up -d --build
docker compose -f deploy/probes/compose.yaml run --rm browser-eim
docker compose -f deploy/probes/compose.yaml run --rm browser-sym
docker compose -f deploy/probes/compose.yaml down -v
```

Each browser run opens `http://10.77.0.10:8080/lab/run?sid=<session>` through its NAT router. The
page gets a fresh page nonce, links the CSS probe stylesheet for it, loads
`http://<nonce label>-<tag>.r.probe.nunchi.test:8080/r.gif?t=<fetch tag>` (resolved through `resolver`),
gathers ICE candidates against both STUN/TURN instances and the alternate port with TURN
credentials that carry the nonce, and fetches an image over HTTP/3. The run then prints the
candidates the browser saw and `GET /lab/result`, which recomputes the derived values from the
recorded files and checks:

- `same-session`: STUN, DNS and CSS records joined to one session through the page nonce;
- `stun-instances`: attributed STUN/TURN records from both instances;
- `nat-mapping`: the mapping behaviour matches the NAT (`endpoint-independent` or
  `address-and-port-dependent`);
- `dns-resolver`: the resolver's query (with ECS) and the HTTP fetch it enabled;
- `css-probes`: the stylesheet loaded, the controls loaded and no canary fired;
- `quic-initial`: a complete ClientHello captured from the browser's QUIC Initial, on a
  connection bound to the session.

The run exits non-zero when a check fails. `http://127.0.0.1:18080/lab/result?sid=<session>`
shows the same report from the host.

The page uses lab-only shortcuts that production never uses: the session id travels in the URL,
and the HTTP/3 certificate is self-signed and pinned for the lab browser with
`--ignore-certificate-errors-spki-list`.

## The capture server

The services of the profile `server` are `nunchi-server` itself, with every probe turned on, and a
browser that visits it as a visitor does:

| Service        | Address                 | Role                                                                          |
| -------------- | ----------------------- | ----------------------------------------------------------------------------- |
| `server`       | 10.77.0.12 / 10.79.0.12 | The capture server: HTTPS and HTTP/3 443, DNS 53, STUN/TURN at both addresses |
| `server-redis` | 10.77.0.14              | Its sessions                                                                  |
| `server-certs` |                         | Makes its certificate, once                                                   |
| `visitor`      | 10.78.1.21              | Headless Chromium behind `nat-eim`: visits it and checks the report           |
| `check-bundle` |                         | Reads the visits' bundles from the admin listener, prints and checks them     |

```sh
docker compose -f deploy/probes/compose.yaml --profile server build
docker compose -f deploy/probes/compose.yaml --profile server run --rm visitor
docker compose -f deploy/probes/compose.yaml --profile server run --rm check-bundle
docker compose -f deploy/probes/compose.yaml --profile server down -v
```

There are two visits. The first comes over TCP and TLS, is offered HTTP/3 (`Alt-Svc`) and goes on
over it. The second follows without the cookies of the first: the browser starts it over HTTP/3, and
the server has it come back to TCP. A visit asks for a plan, resolves and loads the resolver probe,
gathers ICE candidates with the plan's credentials, loads the CSS probe stylesheet, sends a payload
and reads the report. `lab-site/` holds its page, which the server serves with `-site`;
`visitor/visit.mjs` drives the browser.

`check-bundle` runs in the network namespace of `server`, as the analysis worker does, and exits
non-zero unless the sealed bundle of each visit holds

- the resolver's queries and the page's fetch (`network/dns.jsonl`);
- STUN requests at three addresses, with the credentials of the page (`network/stun.jsonl`);
- the CSS probe loads (`network/css-probes.jsonl`);
- a QUIC connection with a complete ClientHello, and its `ja4Quic`, beside the TLS and HTTP/2
  fingerprints of the TCP connection;
- no page nonce in a captured host name.
