# deploy

`docker-compose.yml` runs the capture server with the demo page, the Redis that it keeps its
sessions in, and the [analysis worker](../analysis/docs/worker.md). Everything is published on
loopback only.

## From a clone to a first report

You need Docker Engine 25 or later with Compose v2, and free ports 8443 (TCP and UDP), 3478 and 3479
(UDP).

1. Clone the repository and start the server. The first start builds the images, which takes a few
   minutes:

   ```sh
   git clone https://github.com/nunchi-dev/nunchi.git
   cd nunchi
   docker compose -f deploy/docker-compose.yml up -d --build --wait
   ```

2. Open <https://localhost:8443/>. The certificate is made by the server itself, so the browser
   warns about it: go on to the page. It shows what the server observed of the visit, what your
   browser told it, and what the worker made of both. It tells how unique your browser is once ten
   others with your operating system are in the research dataset.

3. Or visit it without a browser. `curl` starts a session, and the report shows its network layer.
   It has no verdicts: the worker waits for what a browser tells.

   ```sh
   curl -sk -c cookies.txt -X POST https://localhost:8443/session
   curl -sk -b cookies.txt https://localhost:8443/v1/report
   ```

4. Read the evidence that the report was made from. The `sid` is in the answer of `POST /session`,
   and `sessionId` in the report:

   ```sh
   docker compose -f deploy/docker-compose.yml exec -T server \
     wget -qO- http://127.0.0.1:9443/admin/v1/bundles/<sid> > bundle.tar
   tar tf bundle.tar
   ```

A visit is kept for one hour, or 30 days once its visitor opts in. `docker compose -f
deploy/docker-compose.yml down` stops all of it, and `down -v` deletes what it kept as well.

## What to know about this setup

- **One machine, one visitor.** On Docker Desktop, and on Linux for connections to loopback, the
  server sees the address, the TCP SYN and the path of Docker's own proxy instead of the visitor's.
  All visitors are then one network to it, and share that network's limits. For anything public,
  run it on Linux and publish the ports (`NUNCHI_BIND`): Docker forwards the packets of other
  machines to the server as they are. It does so over IPv6 only into a network that has IPv6
  (`enable_ipv6`); without one, all IPv6 visitors are one network too, so leave the host's `AAAA`
  record out. Do not give the server the host's network (`network_mode: host`): it would not find
  Redis there, and its admin listener, which asks for no password, would be open to every process
  of the host.
- **No proxy in front.** The server ends TLS itself, since it records TCP, TLS, HTTP/2 and QUIC
  fingerprints. Behind a proxy that ends TLS, every visitor has the proxy's.
- **A certificate.** The generated one is for trying things out. Browsers use HTTP/3, and load the
  resolver probe, only with one that they trust. `NUNCHI_TLS_CERT` and `NUNCHI_TLS_KEY` name its
  files inside the container, which an override file has to mount; the user 65532 must be able to
  read them.
- **Privileges.** The server and the worker run as a user without privileges, on read-only file
  systems. The server has the one capability that TCP SYN capture takes (`NET_RAW`), and the worker
  has none. What the worker is given to analyse comes from visitors
  ([how it treats that](../analysis/docs/worker.md#bundles-are-untrusted)).
- **The worker's network** is that of the server's container, since the admin listener answers
  nowhere else, and it is gone once that container stops. A worker that could not connect to the
  server for a minute ends, and Docker starts it again, in the network that the server has then. It
  cannot while the server is down, nor after `up -d server` replaced the server's container alone.
  When the machine boots, or Docker itself starts again, Docker starts the containers in no order
  and without `depends_on`: the server then waits up to two minutes for Redis (`-redis-wait`),
  rather than end and leave the worker no network to start in. Its admin listener tells the worker
  to come again meanwhile, so the worker waits as well. A Redis that reads its data for longer ends
  it all the same. The worker then stays stopped until you start everything:
  `docker compose -f deploy/docker-compose.yml up -d --wait`.
- **Settings.** These variables change the service without a copy of the file:

  | Variable                            | Purpose                                                       | Default                         |
  | ----------------------------------- | ------------------------------------------------------------- | ------------------------------- |
  | `NUNCHI_ORIGIN`                     | Origin that the page is reached at, without a final slash     | `https://localhost:8443`        |
  | `NUNCHI_BIND`                       | Address of this machine that the ports are published on       | `127.0.0.1`                     |
  | `NUNCHI_PORT`                       | Port that the server is published on (TCP and UDP)            | `8443`                          |
  | `NUNCHI_TLS_CERT`, `NUNCHI_TLS_KEY` | Certificate and key, as files inside the container            | empty: one is made              |
  | `NUNCHI_REDIS_MEMORY`               | Memory that Redis may take                                    | `1gb`                           |
  | `NUNCHI_STUN_PUBLIC`                | Addresses at which browsers reach the two STUN ports          | `127.0.0.1:3478,127.0.0.1:3479` |
  | `NUNCHI_PROBE_SECRET`               | Secret of the probes' credentials, at least 32 characters     | drawn at each start             |
  | `NUNCHI_DNS_LISTEN`                 | Address of the DNS server inside the container, such as `:53` | empty: no resolver probe        |
  | `NUNCHI_DNS_ZONE`                   | Zone that is delegated to it                                  | empty                           |
  | `NUNCHI_DNS_A`                      | Address at which browsers reach the server                    | empty                           |
  | `NUNCHI_DNS_CNAME`                  | `NAME=TARGET`: a name of the zone that stands for another     | empty                           |

  `nunchi-server -h` lists every flag.
- **Metrics and traces.** The server exports them to an OpenTelemetry collector when its
  environment names one ([which variables](../server/README.md#telemetry)), and nothing otherwise.
  An override file sets them, and puts the collector in the server's network, for example:

  ```yaml
  services:
    server:
      environment:
        OTEL_EXPORTER_OTLP_ENDPOINT: http://otel-collector:4318
        OTEL_TRACES_SAMPLER: parentbased_traceidratio
        OTEL_TRACES_SAMPLER_ARG: "0.01"
  ```

- **Redis's memory.** A visit with every probe takes about 100 KB of it for an hour, and one that its
  visitor contributes for 30 days. Give it what the busiest hour and the contributions of a month
  take together, and as much again. A public server takes several GB: one network (an IPv4 /24, an
  IPv6 /48) that goes to all its limits can have about 1.5 GB there for an hour, and 128 MiB of
  contributions for 30 days. When Redis is full, new visits fail until older ones end or are
  deleted, which goes on working.
- **When deleted data leaves the disk.** What a visitor deletes, and what its hour or its 30 days
  are over for, goes from the three volumes at different times:
  - `redis-data`: within about a quarter of an hour. Redis notes every change in a file
    (`appendonly`), so that a crash brings no deleted visit back. What was deleted stays in that file
    until Redis writes it anew, which the server asks for every ten minutes. When Redis fails to, for
    lack of space on the disk for example, the server logs it.
  - `server-data`: within about 70 minutes. It has the raw files: payloads, uploads, captures and
    bundles. Every ten minutes the server removes those that no visit has any more and that are at
    least an hour old.
  - `worker-state`: within seconds. Of a visit that was contributed, it has little more than
    digests ([which ones](../analysis/docs/worker.md#the-dataset-index)). A worker that was down
    learns of a deletion when it starts.

  A copy that you make of a volume keeps what it holds.

## The probes

The server runs its active probes itself ([`server/README.md`](../server/README.md#the-probes) has
their flags and limits). Compose turns on three of them:

- STUN/TURN, at two ports of one address. Telling how a visitor's NAT maps addresses takes two IP
  addresses (`-stun-listen`, `-stun-public`).
- The CSS-only probes, at `/cp/` of the page's origin.
- HTTP/3 with QUIC Initial capture.

### The resolver probe

It shows which DNS resolver a visitor uses. It needs what one machine does not have, so it is off:

- a zone, such as `probe.example.net`, whose parent delegates it to the server (an `NS` record that
  points to a name with the server's address), and port 53 (UDP and TCP) open to the internet. Do
  not put the page's own host into it: a flood of forged DNS queries can keep a resolver from its
  names;
- a certificate that browsers trust for `*.r.<zone>`, besides the page's own host. If you have none,
  get it [first](#the-certificate-of-the-probe-hosts).

Publish the DNS port and mount the certificate in an override file, for example `public.yml`:

```yaml
services:
  server:
    ports:
      - "203.0.113.5:53:53/tcp"
      - "203.0.113.5:53:53/udp"
    volumes:
      - /etc/nunchi/tls:/etc/nunchi/tls:ro
```

Then start the server with it. `--build` is needed whenever the zone or the port changes: the page's
content security policy names both, as `NUNCHI_DEMO_PROBE_ZONE=<zone>:<port>`.

```sh
export NUNCHI_ORIGIN=https://demo.example.net NUNCHI_BIND=203.0.113.5 NUNCHI_PORT=443
export NUNCHI_TLS_CERT=/etc/nunchi/tls/cert.pem NUNCHI_TLS_KEY=/etc/nunchi/tls/key.pem
export NUNCHI_STUN_PUBLIC=203.0.113.5:3478,203.0.113.5:3479
export NUNCHI_DNS_LISTEN=:53 NUNCHI_DNS_ZONE=probe.example.net NUNCHI_DNS_A=203.0.113.5
docker compose -f deploy/docker-compose.yml -f public.yml up -d --build --wait
```

With a port other than 443, such as `NUNCHI_PORT=8443` and the origin `https://demo.example.net:8443`,
it works the same way: the probe's URLs name the port.

#### The certificate of the probe hosts

Let's Encrypt and other ACME authorities give a certificate for `*.r.<zone>` to whoever publishes a
TXT record at `_acme-challenge.r.<zone>`. That name is in the zone that only `nunchi-server` answers
for, and it serves no TXT records. So let the name stand for one in a zone whose records you can
change by an API, which is what ACME clients call an alias. With
[acme.sh](https://github.com/acmesh-official/acme.sh/wiki/DNS-alias-mode) and the alias
`probe-acme.example.net`, in this order:

1. Start the server with the settings above and the alias, but without the certificate. It makes one
   itself, and answers for the zone:

   ```sh
   export NUNCHI_DNS_CNAME=_acme-challenge.r=_acme-challenge.probe-acme.example.net
   unset NUNCHI_TLS_CERT NUNCHI_TLS_KEY
   docker compose -f deploy/docker-compose.yml -f public.yml up -d --build --wait
   ```

   This shows the alias once the zone is delegated:

   ```sh
   dig +short CNAME _acme-challenge.r.probe.example.net
   ```

2. Get the certificate, with the plugin of the provider of `example.net` in place of `dns_xx`:

   ```sh
   acme.sh --issue --dns dns_xx -d demo.example.net --challenge-alias no \
     -d '*.r.probe.example.net' --challenge-alias probe-acme.example.net
   ```

3. Install it. The same command installs each renewal, and starts the server again, which reads the
   certificate at its start:

   ```sh
   acme.sh --install-cert -d demo.example.net --fullchain-file /etc/nunchi/tls/cert.pem \
     --key-file /etc/nunchi/tls/key.pem \
     --reloadcmd 'chown 65532 /etc/nunchi/tls/key.pem && docker restart nunchi-server-1'
   ```

4. Start the server with it. Keep `NUNCHI_DNS_CNAME`: renewals take the same way.

   ```sh
   export NUNCHI_TLS_CERT=/etc/nunchi/tls/cert.pem NUNCHI_TLS_KEY=/etc/nunchi/tls/key.pem
   docker compose -f deploy/docker-compose.yml -f public.yml up -d --wait
   ```

## The probe lab

[`probes/`](probes/README.md) runs every probe in a network of containers, with DNS behind a
resolver and headless Chromium behind NAT routers. It visits `nunchi-probes`, the modules on their
own, or the capture server:

```sh
docker compose -f deploy/probes/compose.yaml up -d --build
docker compose -f deploy/probes/compose.yaml run --rm browser-eim
docker compose -f deploy/probes/compose.yaml --profile server build
docker compose -f deploy/probes/compose.yaml --profile server run --rm visitor
```
