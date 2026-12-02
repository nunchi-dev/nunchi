# deploy

`docker-compose.yml` starts the local development dependencies:

- ClickHouse: raw signals and analytics;
- PostgreSQL: visitors, links, anomalies and consent records;
- Redis: short-lived session and connection correlation.

```sh
docker compose -f deploy/docker-compose.yml up -d
```

The capture server cannot run behind a TLS-terminating proxy (it records TCP, TLS and HTTP/2
fingerprints itself). Production manifests (Helm chart, Terraform examples) are added once the
server exists.
