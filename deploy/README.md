# deploy

`docker-compose.yml` runs the capture server with the demo page, and the Redis that it keeps its
sessions in. Everything is published on loopback only.

## From a clone to a first report

You need Docker Engine 25 or later with Compose v2, and free ports 8443 (TCP and UDP), 3478 and 3479
(UDP).

1. Clone the repository and start the server. The first start builds the image, which takes a few
   minutes:

   ```sh
   git clone https://github.com/nunchi-dev/nunchi.git
   cd nunchi
   docker compose -f deploy/docker-compose.yml up -d --build --wait
   ```

2. Open <https://localhost:8443/>. The certificate is made by the server itself, so the browser
   warns about it: go on to the page. It shows what the server observed of the visit.

3. Or visit it without a browser. `curl` starts a session, and the report shows its network layer:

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
deploy/docker-compose.yml down` stops the server, and `down -v` deletes what it kept as well.

The report's verdicts and uniqueness come from the analysis worker, which is not part of this file
yet. It will join the network namespace of the service `server` and read the bundles at
`http://127.0.0.1:9443`, which is why that listener stays inside the container.

## What to know about this setup

- **One machine, one visitor.** On Docker Desktop, and on Linux for connections to loopback, the
  server sees the address, the TCP SYN and the path of Docker's own proxy instead of the visitor's.
  All visitors are then one network to it, and share that network's limits. For anything public,
  run the server where it sees its clients' packets: `network_mode: host` on Linux, or published
  ports that Docker forwards with iptables.
- **No proxy in front.** The server ends TLS itself, since it records TCP, TLS, HTTP/2 and QUIC
  fingerprints. Behind a proxy that ends TLS, every visitor has the proxy's.
- **A certificate.** The generated one is for trying things out. Browsers use HTTP/3 only with one
  that they trust; `-tls-cert` and `-tls-key` take it.
- **Privileges.** The container runs as a user without privileges, on a read-only file system, with
  the one capability that TCP SYN capture takes (`NET_RAW`).
- **Settings.** These variables change the service without a copy of the file:

  | Variable              | Purpose                                                       | Default                         |
  | --------------------- | ------------------------------------------------------------- | ------------------------------- |
  | `NUNCHI_ORIGIN`       | Origin that the page is reached at                            | `https://localhost:8443`        |
  | `NUNCHI_STUN_PUBLIC`  | Addresses at which browsers reach the two STUN ports          | `127.0.0.1:3478,127.0.0.1:3479` |
  | `NUNCHI_PROBE_SECRET` | Secret of the probes' credentials, at least 32 characters     | drawn at each start             |
  | `NUNCHI_DNS_LISTEN`   | Address of the DNS server inside the container, such as `:53` | empty: no resolver probe        |
  | `NUNCHI_DNS_ZONE`     | Zone that is delegated to it                                  | empty                           |
  | `NUNCHI_DNS_A`        | Address at which browsers reach the server                    | empty                           |

  `nunchi-server -h` lists every flag.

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
  points to a name with the server's address), and port 53 (UDP and TCP) open to the internet;
- a certificate for `*.r.<zone>`, besides the page's own host, in `-tls-cert`;
- the TLS listener at port 443, or `-dns-fetch-port` with the port that browsers reach it at.

Set `NUNCHI_DNS_LISTEN`, `NUNCHI_DNS_ZONE` and `NUNCHI_DNS_A` then, and publish the port in an
override file. The demo is built with the zone, which its content security policy names.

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
