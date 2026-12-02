# Radar

Crawler that measures which fingerprinting techniques sites use (canvas, audio, WebGL, fonts,
WebRTC, local-network access, uploads after fingerprinting), which script did it, which vendor
the script belongs to, and whether a vendor's script is served from the site itself, where host
block lists do not reach it. Every finding links to raw, reproducible evidence.

**Status: v0, pre-alpha.** Verified on a local synthetic web of 100 sites. No public site has been
crawled yet.

## How it works

For each site in a Tranco-format list Radar opens a fresh Chromium context and loads the home page
with the Nunchi observer injected into every frame: the same MAIN-world instrumentation and the same
detectors as the [browser extension](../packages/extension) (`@nunchi/extension/core`). It scrolls
to the bottom, waits, and stores:

| File (per site) | Contents                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------- |
| `site.json`     | visit record: status, HTTP status, timings, robots.txt decision, blocked local requests, CNAMEs |
| `events.jsonl`  | every observed API call with the calling script (`url:line:col`) and stack                      |
| `scripts.json`  | script and document responses with SHA-256; bodies in the run's `blobs/sha256/`                 |
| `network.har`   | the HAR of the visit (response bodies omitted, they are in `blobs/`)                            |
| `findings.json` | derived: detector findings                                                                      |

The run directory also holds `run.json` (Radar, detector and browser versions, observer SHA-256,
list id and hash, options) and `inputs/` (the vendor rules and block lists used). `report.json` and
`report.md` are derived from all of that and can be rebuilt at any time with `radar report`.

The report lists, per site, the techniques observed, the vendors, and for each fingerprinting
script where it was served from (`inline`, same host, same site, same site with a CNAME to another
site, or third party) and how it compares with the block lists given to the run. Its wording states
observations only: it does not establish the purpose of a call and is not a legal assessment.

## Safety

- **Local only by default.** `crawl` refuses targets on the public internet unless `--allow-remote`
  is given. Crawling public sites needs the maintainers' agreement first.
- **The crawler's network stays out of reach.** Requests and WebSockets from pages to loopback,
  private, link-local and `.local` addresses are aborted and logged; WebRTC cannot send UDP.
- **robots.txt is honoured** for the home page (RFC 9309; token `NunchiRadar`), and the User-Agent
  names Radar with a link to this page. Radar does not hide that it is automated
  ([ADR 0004](../docs/adr/0004-scope-guard.md)).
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
`--ignore-robots`, `--headful`.

### Self-test

`selftest` starts a local HTTP server with 100 generated sites (`site-001.example` …) and four
fictional vendors on `.test` domains, then runs the real crawler against it. The sites cover
third-party and first-party (same host, CNAME subdomain) vendor scripts, inline code, the
AliExpress-style silent audio graph, CSS and canvas font probing, WebRTC STUN probes, local-network
probes, uploads, everyday API use that must not be reported, and an HTTP 500 page. Chromium is
confined to the synthetic web (host-resolver rules and a dead proxy), so nothing leaves the
machine. It fails unless every site matches its ground truth and has its evidence files.

### Vendors and block lists

Vendors are matched by the URL patterns published with Luo et al., "Canvassing the Fingerprinters"
(IMC 2025), and the AliExpress AWSC directory ([research note](../docs/research/aliexpress-webaudio-2026.md)),
plus `--vendors` rules (JSON array of `{ id, name, hosts?, urlIncludes?, codeIncludes?, source }`).
A script whose bytes equal an attributed script elsewhere in the run is attributed to the same
vendor (`same-bytes`), which is how site-served copies are recognised. Radar ships no block list;
the evaluator supports the common Adblock Plus network syntax (domain anchors, wildcards,
separators, exceptions, `third-party`, `script`, `domain=`).

## Limitations

One visit per site, home page only, Chromium only, no consent interaction. Sites may behave
differently for automated browsers. Workers are not observed. The observer's limits apply (see the
extension README). Block-list evaluation is a subset of the Adblock Plus syntax.

## Development

```sh
pnpm --filter @nunchi/radar typecheck
pnpm --filter @nunchi/radar test           # unit tests
pnpm --filter @nunchi/radar test:browser   # the 100-site self-test through Vitest
```

Owned by track W8 (launch assets).
