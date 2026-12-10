# Probe lab

A docker compose environment that runs every W4 probe for one session and checks that their
observations land in the same session directory (evidence-bundle layout). Nothing leaves the
machine: the zone `probe.nunchi.test` exists only inside the lab networks, and no public DNS or
domain is involved.

| Service       | Address               | Role                                                                                   |
| ------------- | --------------------- | -------------------------------------------------------------------------------------- |
| `probe-a`     | 10.77.0.10            | STUN/TURN on UDP 3478 and 3479, authoritative DNS (UDP/TCP 53), HTTP 8080, HTTP/3 8443 |
| `probe-b`     | 10.77.0.11            | Second STUN/TURN instance on UDP 3478 (another IP, for NAT mapping behaviour)          |
| `resolver`    | 10.77.0.53            | dnsmasq: forwards `probe.nunchi.test` to `probe-a` and adds EDNS client-subnet         |
| `nat-eim`     | 10.77.0.2 / 10.78.1.2 | NAT keeping source ports (endpoint-independent mapping)                                |
| `nat-sym`     | 10.77.0.3 / 10.78.2.2 | NAT with `--random-fully` (address-and-port-dependent mapping)                         |
| `browser-eim` | 10.78.1.20            | Headless Chromium behind `nat-eim` (profile `browser`)                                 |
| `browser-sym` | 10.78.2.20            | Headless Chromium behind `nat-sym` (profile `browser`)                                 |

`probe-a` and `probe-b` run `server/cmd/nunchi-probes`: the same probe modules nunchi-server runs,
with a directory-backed `store.Recorder` (`probe.DirRecorder`) in the shared volume `probes` instead
of the evidence store. It joins observations to sessions by page nonce, as the store does:
`sessions/<sid>/network/{stun,dns,css-probes}.jsonl` (one `store.Observation` per line), and HTTP/3
connections with their `quic-initial` captures under `conns/<id>`, bound to the session. The CSS
catalog comes from `packages/css-probes/generated/nunchi-css.v1.json`.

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
