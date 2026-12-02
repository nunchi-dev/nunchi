# Radar

Crawler that measures which fingerprinting techniques sites use (canvas, audio, WebGL, fonts,
WebRTC, local-network access, uploads after fingerprinting), which script did it, which vendor
the script belongs to, and whether a vendor's script is served from the site itself, where host
block lists do not reach it. Every finding links to raw, reproducible evidence.

**Status: v0, pre-alpha.** Verified on a local synthetic web of 100 sites and on loopback safety
fixtures. Public crawls need the maintainers' agreement (see [Safety](#safety)).

## How it works

For each site in a Tranco-format list Radar opens a fresh Chromium context and loads the home page
with the Nunchi observer injected into every frame: the same MAIN-world instrumentation and the same
detectors as the [browser extension](../packages/extension) (`@nunchi/extension/core`). It scrolls
to the bottom, waits, and stores:

| File (per site) | Contents                                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `site.json`     | visit record: status, HTTP status, timings, robots.txt decision, redirect chain, navigations, refused requests, hosts connected to, CNAMEs |
| `events.jsonl`  | every observed API call with the calling script (`url:line:col`) and stack                                                                 |
| `scripts.json`  | script and document responses with SHA-256; bodies in the run's `blobs/sha256/`                                                            |
| `network.har`   | the HAR of the visit (response bodies omitted, they are in `blobs/`)                                                                       |
| `findings.json` | derived: detector findings                                                                                                                 |

The run directory also holds `run.json` (Radar, detector and browser versions, observer SHA-256,
list id and hash, options) and `inputs/` (the vendor rules and block lists used). `report.json` and
`report.md` are derived from all of that and can be rebuilt at any time with `radar report`.

The report lists, per site, the techniques observed, the vendors, and for each fingerprinting
script where it was served from (`inline`, same host, same site, same site with a CNAME to another
site, third party, or inline in a frame from another site) and how it compares with the block lists
given to the run. Its wording states observations only: it does not establish the purpose of a call
and is not a legal assessment.

## Safety

- **Local only by default.** `crawl` refuses targets on the public internet unless `--allow-remote`
  is given. Crawling public sites needs the maintainers' agreement first, and should run in a
  disposable container or VM: that is the boundary that still holds if the browser is compromised.
- **Chromium runs with its sandbox.** `--no-sandbox` turns it off for hosts where it cannot start
  (some CI containers); never crawl public sites that way outside a disposable container or VM.
- **The crawler's network stays out of reach.** All browser traffic of a visit goes through a
  filtering proxy on 127.0.0.1 that resolves each host itself and connects only to public
  addresses: not to loopback, private, link-local (including cloud metadata services), shared
  (100.64.0.0/10), unique-local or other special-purpose ranges, nor to a NAT64 address of one.
  That covers every redirect hop, names that resolve to local addresses, WebSockets and WebRTC over
  TCP; Chromium's own bypass of the proxy for loopback is turned off and WebRTC cannot send UDP.
  robots.txt and redirect pre-flight requests, which Radar makes itself, follow the same rule.
  Refusals are logged in `site.json`. When the target itself is local, its visit may also reach
  that target's own host and port, nothing else.
- **robots.txt is honoured for every top-level page** (RFC 9309; token `NunchiRadar`): the home
  page, each redirect hop (followed with header-only requests before the browser starts, so a
  disallowed hop is never requested), and any later navigation or popup. If the browser still
  reaches a disallowed page (a redirect only the browser receives), the visit's evidence is
  discarded. A robots.txt that cannot be fetched (5xx, 429, network error) disallows crawling the
  site (`robots-unreachable`); one that leads to a local address is refused (`blocked-by-policy`).
- **Bounded visits.** Each visit has a hard deadline (navigation timeout + settle time + a margin);
  a page that keeps the browser busy ends as `timeout`, and every target gets a record.
- **Transparent.** The User-Agent names Radar with a link to this page. Radar does not hide that it
  is automated ([ADR 0004](../docs/adr/0004-scope-guard.md)).
- **No interaction.** No consent banners are clicked, no forms filled, no logins.
- **Run output is not repository content.** `radar/runs/` is ignored by git; reports that name
  companies need review before publication (plan §13).

## Usage

Node.js 22.18+ or 24 runs the TypeScript sources directly. Install Chromium once:
`pnpm --filter @nunchi/radar exec playwright install chromium`.

```sh
# Self-test: 100 synthetic sites on 127.0.0.1, compared with their ground truth.
pnpm --filter @nunchi/radar selftest

# Crawl: a Tranco list (https://tranco-list.eu/, unzip top-1m.csv), first 100 sites.
pnpm --filter @nunchi/radar radar crawl --list top-1m.csv --list-id <tranco id> --top 100 \
  --blocklist easyprivacy.txt --allow-remote

# Rebuild the report from stored evidence.
pnpm --filter @nunchi/radar radar report radar/runs/<run>
```

`crawl` options: `--top`, `--offset`, `--url-template` (default `https://{domain}/`), `--out`,
`--concurrency` (4), `--timeout` (30000 ms), `--settle` (5000 ms), `--blocklist <file>`
(repeatable, Adblock Plus syntax), `--vendors <file>` (extra vendor rules), `--allow-remote`,
`--ignore-robots`, `--headful`, `--no-sandbox`.

Visit status in `site.json` and the report: `ok`, `http-error`, `timeout`, `error`,
`skipped-robots` (robots.txt disallows the site, a redirect hop or a page the visit reached),
`robots-unreachable` and `blocked-by-policy` (the site, a redirect hop or robots.txt leads to a
local address).

### Self-test

`selftest` starts a local HTTP server with 100 generated sites (`site-001.example` …) and four
fictional vendors on `.test` domains, then runs the real crawler against it. The sites cover
third-party and first-party (same host, CNAME subdomain) vendor scripts, inline code, the
AliExpress-style silent audio graph, CSS and canvas font probing, WebRTC STUN probes, local-network
probes, uploads, everyday API use that must not be reported, and an HTTP 500 page. The crawl's
network policy is confined to the synthetic web (only its names resolve, to 127.0.0.1, and only its
server's port is reachable), so nothing leaves the machine. It fails unless every site matches its
ground truth and has its evidence files.

### Vendors and block lists

Vendors are matched by the URL patterns published with Luo et al., "Canvassing the Fingerprinters"
(IMC 2025), and the AliExpress AWSC directory ([research note](../docs/research/aliexpress-webaudio-2026.md)),
plus `--vendors` rules (JSON array of `{ id, name, hosts?, urlIncludes?, codeIncludes?, source }`).
A script whose bytes equal an attributed script elsewhere in the run is attributed to the same
vendor (`same-bytes`), which is how site-served copies are recognised. The "vendor's own copy" in
block-list facts is a script served from a host the vendor rule names, to another site; vendors
known only by URL pattern or code have none.

Radar ships no block list. The evaluator reads Adblock Plus network rules as EasyList and
EasyPrivacy use them: domain anchors, wildcards, separators, regular expressions, exceptions,
resource types as a union, party options, `domain=`/`to=`/`denyallow=`, `important`, `badfilter`,
page exceptions (`$document`) and blocking redirects. Scripts are checked as script requests, and
code inline in a frame from another site as a frame request for the frame URL. Rules that modify
responses instead of blocking (`csp=`, `removeparam=`, ...) and unknown options are ignored and
counted in the report.

## Limitations

One visit per site, home page only, Chromium only, no consent interaction. Sites may behave
differently for automated browsers. Workers are not observed. The observer's limits apply (see the
extension README). Block-list evaluation covers network rules only; cosmetic rules and rules that
need the response (`header=`) are not evaluated.

## Development

```sh
pnpm --filter @nunchi/radar typecheck
pnpm --filter @nunchi/radar test           # unit tests
pnpm --filter @nunchi/radar test:browser   # the 100-site self-test and the safety tests
```

The browser tests use only loopback servers. Set `RADAR_NO_SANDBOX=1` where Chromium's sandbox
cannot start.

Owned by track W8 (launch assets).
