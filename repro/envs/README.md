# Environment specs

Each `*.yaml` file declares one reproducible collection environment and is validated against
[`schemas/env-spec.schema.json`](../../schemas/env-spec.schema.json) by `pnpm registry:validate`.

- `chromium-linux-swiftshader.yaml`: the deterministic CI reference (software rendering, fixed
  fonts, locale and time zone).
- `firefox-linux-llvmpipe.yaml`, `webkit-linux.yaml`: the same reference for Firefox (Mesa
  llvmpipe) and WebKit, each with its own golden fixtures.
- Network scenarios on the Chromium image, checked against what each run measures:
  - `chromium-linux-proxy.yaml`: a forward HTTP proxy far from the client (150 ms ± 10 ms between
    browser and proxy, none between proxy and server), so the server's TCP round trip stays short
    while the page's is long.
  - `chromium-linux-vpn.yaml`: 80 ms and a 1420-byte MTU, as a WireGuard tunnel lowers it; the
    server sees a TCP segment size of at most 1380 bytes.
  - `chromium-linux-lossy.yaml`: 100 ms ± 40 ms with 2 % packet loss.
- `chromium-local.yaml`: runner `local-playwright`, the host's own browser (edit `os` to match the
  host).

`network` (`latencyMs`, `jitterMs`, `lossPercent`, `mtu`, `proxy`) is applied to the container's
loopback with tc netem and `ip link`: half the latency and jitter per packet, since a round trip
crosses `lo` twice, and loss per packet. With `proxy: http` the browser goes through a forward
proxy in the driver that relays only the test page's origin, and only the browser-proxy leg is
shaped. A kernel without the netem and prio qdiscs cannot run the delay, jitter and loss
scenarios; GitHub's runners have them. netem draws each packet's jitter on its own, with no
correlation or rate, so packets can arrive out of order and TCP then sees duplicate
acknowledgements and may retransmit, as on a real link with jitter; that is intended.

A run fails when the page's round trip, the server's TCP segment size (`mtu`) or the proxy's use
misses the spec. Jitter and loss are checked in the qdisc that is in force, not measured: the
run records the fetch times and the server's retransmissions, but a few short fetches cannot
show a 2 % loss reliably.

Add one spec per runner you support (Android emulator images, iOS simulator runtimes, lab devices).
A spec names the runner and pins everything that changes raw values: OS build, browser build,
locale, time zone, font set, GPU backend, screen geometry and theme.
