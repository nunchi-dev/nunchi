# deploy

`docker-compose.yml` starts the local development dependencies:

- ClickHouse: raw signals and analytics;
- PostgreSQL: visitors, links, anomalies and consent records;
- Redis: short-lived session and connection correlation.

```sh
docker compose -f deploy/docker-compose.yml up -d
```

The capture server cannot run behind a TLS-terminating proxy (it records TCP, TLS and HTTP/2
fingerprints itself), and has no service here yet. Production manifests (Helm chart, Terraform
examples) are not written yet.

[`probes/`](probes/README.md) is a separate lab for the active probes (STUN/TURN on two IPs,
authoritative DNS behind a resolver, CSS-only probes, HTTP/3) with headless Chromium behind NAT
routers:

```sh
docker compose -f deploy/probes/compose.yaml up -d --build
docker compose -f deploy/probes/compose.yaml run --rm browser-eim
```
