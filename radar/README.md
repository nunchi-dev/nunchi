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

| File (per site) | Contents                                                                                                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `site.json`     | visit record: status, HTTP status, timings, robots.txt decision, redirect chain, navigations, refused requests, hosts connected to, CNAMEs, the documents each frame was embedded in |
| `events.jsonl`  | every observed API call with the calling script (`url:line:col`) and stack                                                                                                           |
| `scripts.json`  | script and document responses with SHA-256; bodies in the run's `blobs/sha256/`                                                                                                      |
| `network.har`   | the HAR of the visit (response bodies omitted, they are in `blobs/`)                                                                                                                 |
| `findings.json` | derived: detector findings                                                                                                                                                           |

The run directory also holds `run.json` (Radar, detector and browser versions, observer SHA-256,
list id and hash, options) and `inputs/` (the vendor rules and block lists used). `report.json` and
`report.md` are derived from all of that and can be rebuilt at any time with `radar report`.

The report lists, per site, the techniques observed, the vendors, and for each fingerprinting
script where it was served from (`inline`, same host, same site, same site with a CNAME to another
site, third party, inline in a frame from another site, inline in another site's page that the
visit opened or passed through, or inline in a document whose site Radar cannot tell) and how it
compares with the block lists given to the run. Inline code is attributed to the document it ran
in: code in an `about:blank`, `srcdoc` or `blob:` frame belongs to the document that contains the
frame. Its wording states observations only: it does not establish the purpose of a call and is not
a legal assessment. A site whose stored evidence cannot be analysed is reported with `reportError`
and not counted as visited; the other sites are reported as usual.

## Safety

- **Local only by default.** `crawl` refuses targets on the public internet unless `--allow-remote`
  is given. Crawling public sites needs the maintainers' agreement first, and runs only in a
  disposable container or VM: that is the boundary that still holds if the browser is compromised
  or a page reaches the machine some way the network policy does not foresee. Radar recognises the
  usual Linux container runtimes; on a VM, which it cannot tell from an ordinary machine, say so
  with `--isolated`. Without either, a crawl with public targets does not start. `run.json` records
  which one applied.
- **Chromium runs with its sandbox.** `--no-sandbox` turns it off for hosts where it cannot start
  (some CI containers); never crawl public sites that way outside a disposable container or VM.
- **The crawler's network stays out of reach.** All browser traffic of a visit goes through a
  filtering proxy on 127.0.0.1 that resolves each host itself and connects only to public
  addresses: not to loopback, private, link-local (including cloud metadata services), shared
  (100.64.0.0/10), unique-local or other special-purpose ranges, nor to a NAT64 address of one.
  A public address of this machine's own interfaces is refused as well, since a connection to it
  never leaves the machine, and so is any address given with `--deny-address` (for example the
  public address of your router, which Radar cannot know). A host with several addresses is tried
  on each allowed one in turn. That covers every redirect hop, names that resolve to local
  addresses, WebSockets and WebRTC over TCP; Chromium's own bypass of the proxy for loopback is
  turned off and WebRTC cannot send UDP. robots.txt and redirect pre-flight requests, which Radar
  makes itself, follow the same rule. Refusals are logged in `site.json`. When the target itself is
  local, its visit may also reach that target's own host and port, nothing else.
- **robots.txt is honoured for every top-level page** (RFC 9309; token `NunchiRadar`): the home
  page, each redirect hop (followed with header-only requests before the browser starts, so a
  disallowed hop is never requested), and any later navigation or popup. If the browser still
  reaches a disallowed page (a redirect only the browser receives), the visit's evidence is
  discarded. A robots.txt that cannot be fetched (5xx, 429, network error) disallows crawling the
  site (`robots-unreachable`), and so does one on a host whose certificate does not verify
  (`robots-tls-error`); one that leads to a local address is refused (`blocked-by-policy`).
- **Certificates are verified, and a missing intermediate is fetched.** Radar's own requests
  (robots.txt, the pre-flight) are verified by Node against its root store. Node does not fetch an
  intermediate certificate that a server left out of its chain, which browsers do, so Radar fetches
  it from the "CA Issuers" URL the certificate names: plain http only, at most 64 KiB, no
  redirects, under the same network policy, and within the request's deadline. The fetched
  certificate is used only if it is a valid CA certificate that signed the one below it and the
  chain ends at a root Node already trusts; a root from the network is never accepted, and the
  request is then made again with the usual verification. This request goes to the certificate
  authority's server, is not a page visit, and is not checked against that server's robots.txt
  (Chromium makes the same request during a visit). Add a root of your own with
  `NODE_EXTRA_CA_CERTS`.
- **Bounded visits.** Each visit has a hard deadline (navigation timeout + settle time + a margin);
  a page that keeps the browser busy ends as `timeout`, and every target gets a record. The work
  after a visit is bounded too: the robots.txt checks of the pages it reached (50 origins and 30 s
  in all; a visit beyond that cannot be shown to respect robots.txt, so its evidence is discarded)
  and the CNAME lookups of script hosts (50 hosts and 20 s; the rest are counted in
  `cnamesUnchecked`).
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
`--isolated` (this machine is a disposable VM or container), `--deny-address <ip>` (repeatable),
`--ignore-robots`, `--headful`, `--no-sandbox`.

Visit status in `site.json` and the report: `ok`, `http-error`, `timeout`, `error`,
`skipped-robots` (robots.txt disallows the site, a redirect hop or a page the visit reached),
`robots-unreachable`, `robots-tls-error` (the certificate of the robots.txt host does not verify)
and `blocked-by-policy` (the site, a redirect hop or robots.txt leads to a local address).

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
resource types as a union, party options, `domain=`/`to=`/`denyallow=`, `important` (on blocking
rules and on exceptions), `badfilter`, page exceptions (`$document`, `$genericblock`), blocking
redirects, and rules without a pattern that an option restricts (`$script,third-party`).
Element-hiding options (`generichide`, `elemhide`, `specifichide` and their short forms) do not
change what a rule blocks or allows, so `@@||site^$genericblock,generichide` is the `$genericblock`
exception; a rule with element-hiding options and no request type is no network rule and is
ignored. Host names in Unicode match their punycode form, and party (`third-party` and the like) is
decided by the registrable domain with the Public Suffix List's private section, as blockers do
(two `cloudfront.net` hosts are different parties). All lists given to a run are evaluated
together, as a blocker combines them: an exception or `badfilter` in one list applies to the rules
of another. Scripts are checked as script requests, and code inline in a frame from another site as
a frame request for the frame URL; inline code of a top-level page has no request of its own and is
not checked. Rules that modify responses instead of blocking (`csp=`, `removeparam=`, ...), unknown
options and hosts-file lines (`0.0.0.0 host`) are ignored and counted in the report.

## Limitations

One visit per site, home page only, Chromium only, no consent interaction. Sites may behave
differently for automated browsers. Workers are not observed. The observer's limits apply (see the
extension README). Block-list evaluation covers network rules only; cosmetic rules and rules that
need the response (`header=`) are not evaluated.

Serving is judged against the page the visit ended on. When a page navigates to another site by
script, the scripts its first document loaded are compared with the final page (its inline code is
still attributed to the document it ran in). Code that a script writes into an `about:blank` or
`srcdoc` frame of the page counts as the page's own, like code passed to `eval`. Script hosts whose
CNAME was not looked up (`cnamesUnchecked`) are reported as the site's own subdomains.

Radar's own requests use Node's root store and the browser uses Chromium's. A site whose root only
the browser trusts ends as `robots-tls-error`.

## Development

```sh
pnpm --filter @nunchi/radar typecheck
pnpm --filter @nunchi/radar test           # unit tests
pnpm --filter @nunchi/radar test:browser   # the 100-site self-test and the safety tests
```

The browser tests use only loopback servers. Set `RADAR_NO_SANDBOX=1` where Chromium's sandbox
cannot start.

Owned by track W8 (launch assets).
