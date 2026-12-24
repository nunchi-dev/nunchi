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
compares with the block lists given to the run. Its wording states observations only: it does not
establish the purpose of a call and is not a legal assessment. A site whose stored evidence cannot
be analysed is reported with `reportError` and not counted as visited; the other sites are reported
as usual.

Inline code is attributed to the document it ran in. Where that document is comes from what Radar
saw of the visit's frames (`frames` and `documentFrames` in `site.json`), not from what pages say
about their documents, since any frame can call the observer's binding with any batch:

- A document's own URL counts only when its first batch claimed the URL Radar saw for the frame the
  batch came from. A `blob:` document belongs to the site in its URL.
- Any other document of a frame, one without a URL of its own (`about:blank`, `srcdoc`, `data:`)
  or one whose claimed URL Radar did not see, belongs to the document that contains the frame (the
  nearest one with a URL), and only when Chromium gives it that one's origin. An `about:blank` has
  the origin of whoever sent the frame there: the container's in the usual empty ad frame, another
  one's when a page above the container, or one the frame held before, sent it to a blank document
  of its own. No page can choose or change it: Chromium reports it with each call of the binding
  (`origin` in `documentFrames`). A `srcdoc` document, sandboxed or not, is its container's, which
  alone can set it. A document with another site's origin or an opaque one (`data:`, sandboxed), or
  whose origin Radar did not learn, is placed nowhere.
- Code is the site's own (`inline`) only in a document of the same site as the top-level page that
  contained it, when the site's own documents contain its frame all the way up (a page may navigate
  every frame below its own, so what is anywhere inside another site's frame could have been put
  there by that site), and when that page is of the target's site,
  or of the site the target's HTTP redirects led to and the visit stayed on. A redirect hop and a
  page the visit moved on to are never the site's own pages, and neither is a frame of the site
  inside another site's page.
- A site is a registrable domain under the Public Suffix List with its private section, as browsers
  and block lists tell sites apart: `a.github.io` and `b.github.io` are two sites.
- Scripts are classified (same host, same site, CNAME, third party) against the top-level page that
  held the document they ran in, not against the page the visit ended on; CNAMEs are looked up for
  the same-site hosts of every such page, in every tab. A script under a URL of the site that ran
  in another site's document is reported with that document's placement, as loaded there, not as
  served by the site: a frame can name any URL in its stack.
- Each finding places its calls one by one, also those beyond the evidence lines shown; two `srcdoc`
  frames share the URL `about:srcdoc`, so their code is told apart by document.
- Batches of a document that come from a frame other than the one it first reported from are
  dropped and counted in `misroutedBatches`. Runs recorded before Radar kept frames
  (`frameParents`) report all their inline code as in a document whose site Radar cannot tell;
  runs that kept frames but no origins place only `srcdoc` documents and those whose own URL Radar
  saw.

## What Radar withstands

A page written against Radar may hide from it, and Radar does not promise otherwise: the observer
runs in the page's own realm (see the [extension's threat model](../packages/extension/README.md#threat-model)).
What Radar must not do is publish a false statement about who fingerprints. So:

- On ordinary pages, what the report says about a site, a vendor or a script is what that party's
  own code did (below).
- Where a page forges a placement, or could have, the answer is a document whose site Radar cannot
  tell, never a named party.
- Losses that were counted show: `droppedEvents` and `suppressedCalls` (calls beyond the observer's
  limits) are in `report.json` and `report.md`, so such a visit does not read as clean. A loss
  nobody counted does not show, such as the last calls of a frame that a page removes near the end
  of its call stack.
- Code that ran where the observer cannot look shows too: `startedWorkers` counts the workers and
  worklets a site's pages started. Service workers are blocked, so their registrations do not
  count.

The detectors pool all the calls of a page to tell whether it is fingerprinted. For each finding
they return every event it rests on, and a party (the site, `firstPartyFingerprinting`; a vendor; a
script URL) is named for it only when the detectors give the same finding, at a confidence that
counts, for that party's events among those. One font the site measures next to a widget that probes
sixty is not "served from the site itself", and a call whose media another script added is no probe.
A vendor's `matchedBy` and `avoidsListByFirstParty` come from its scripts that are named themselves.
Calls of code that is not named are counted as not attributed (`notAttributed`). Whether an
audio context stayed silent, which the observer says a moment later, belongs to a party only when
that party alone used the context. Radar's build of the observer reports the fonts each script
measures, also when another script measured them first, up to 50,000 calls per document; calls past
that are counted as not recorded.

## Safety

- **Local only by default.** `crawl` refuses targets on the public internet unless `--allow-remote`
  is given. Crawling public sites needs the maintainers' agreement first, and runs only in a
  disposable container or VM: that is the boundary that still holds if the browser is compromised
  or a page reaches the machine some way the network policy does not foresee. Radar cannot check
  that a machine is disposable, so a crawl with public targets starts only when you say so with
  `--isolated`. A container Radar recognises by its marks is recorded in `run.json`
  (`isolation.container`) and does not stand in for the flag: Toolbx, Distrobox and most dev
  containers share the host's network and your home directory.
- **The host and the router are out of reach only with your help.** Radar refuses this machine's
  own addresses (below), but from inside a container, or a VM behind NAT, the public address of the
  machine that runs it and the WAN address of the router are not on this machine's interfaces. A
  page learns them from the crawler's own connections, which leave with that address, and a
  request from a bridge container to the host's public address is delivered on the host itself:
  past any cloud firewall, to every service listening on 0.0.0.0 and to published container ports.
  So a crawl with public targets also needs one of these, and `run.json` records which you gave:
  - `--deny-address` for each public address (IPv4 and IPv6) of the host and of the router. Name
    them all: one address is enough to start a crawl, but only those named are refused. Radar
    refuses them in every spelling, including their NAT64 and 6to4 forms. A prefix
    (`2001:db8:1::/48`) covers addresses that change within one: IPv6 temporary addresses, or a
    router WAN address within its provider's range. Only the number of values is recorded.
    If the network reaches IPv4 through NAT64 with a prefix of its own rather than the well-known
    `64:ff9b::/96`, give that prefix too, with `--nat64-prefix` (repeatable): every IPv4 address,
    the host's and private ones included, has a spelling under it, which looks like any public
    IPv6 address. Radar does not look for such a prefix, so one you do not name is not guarded.
  - `--host-unreachable`, stating that a firewall on the host drops traffic from the crawler's
    environment to the host and the router. Radar cannot check this either. For a Docker bridge
    network, traffic to the host's own addresses passes the host's INPUT chain, which Docker's
    `DOCKER-USER` chain does not see; traffic to the router, the LAN and other containers is
    forwarded and passes `DOCKER-USER`. For example, with a network of its own:

    ```sh
    docker network create -o com.docker.network.bridge.name=br-radar radar
    # The host's own addresses, public ones included.
    iptables  -I INPUT -i br-radar -m conntrack --ctstate NEW -j DROP
    ip6tables -I INPUT -i br-radar -m conntrack --ctstate NEW -j DROP
    # The router (its LAN and WAN addresses), the LAN and other containers.
    iptables  -I DOCKER-USER -i br-radar -d 10.0.0.0/8,172.16.0.0/12,192.168.0.0/16 -j DROP
    iptables  -I DOCKER-USER -i br-radar -d <router WAN address> -j DROP
    ip6tables -I DOCKER-USER -i br-radar -d fc00::/7,fe80::/10 -j DROP
    # On an IPv6 network: the LAN's global prefix too, where the router has its LAN-side address.
    ip6tables -I DOCKER-USER -i br-radar -d <LAN global IPv6 prefix> -j DROP
    ```

    or the same in a table of its own with nftables, where a drop in any table is final:

    ```
    table inet radar {
      chain input {
        type filter hook input priority filter - 1; policy accept;
        iifname "br-radar" ct state new drop
      }
      chain forward {
        type filter hook forward priority filter - 1; policy accept;
        iifname "br-radar" ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, <router WAN address> } drop
        iifname "br-radar" ip6 daddr { fc00::/7, fe80::/10, <LAN global IPv6 prefix> } drop
      }
    }
    ```

    The same goes for a VM: the rules apply where its traffic enters the host (libvirt's
    `virbr0`, for example). Radar resolves names itself, so let DNS through to the resolver the
    container uses, or give it a public one (`docker run --dns`). Before crawling, check from inside
    the container that a request to the host's public address and to the router fails.
- **Chromium runs with its sandbox.** `--no-sandbox` turns it off for hosts where it cannot start
  (some CI containers); never crawl public sites that way outside a disposable container or VM.
- **The crawler's network stays out of reach.** All browser traffic of a visit goes through a
  filtering proxy on 127.0.0.1 that resolves each host itself and connects only to public
  addresses: not to loopback, private, link-local (including cloud metadata services), shared
  (100.64.0.0/10), unique-local or other special-purpose ranges, nor to a NAT64 address of one
  (under the well-known prefix, and any given with `--nat64-prefix`).
  A public address of this machine is refused as well, in any spelling and in its NAT64 and 6to4
  forms, since a connection to it never leaves the machine. What counts is read again for every
  connection, as addresses come and go: on Linux, every address the kernel delivers to this
  machine, from its local and main routing tables (`/proc/net/fib_trie`, `/proc/net/ipv6_route`;
  a route that takes every address, as a transparent proxy sets one up, aside) and its
  IPv6 addresses (`/proc/net/if_inet6`), which includes interfaces that are down or have no
  carrier and local routes (`ip route add local …`, AnyIP); on other systems, only the addresses
  Node lists for interfaces that are up and running, so name any other with `--deny-address`.
  So is any address or prefix given with `--deny-address`. A host with several addresses is tried
  on each allowed one, the families alternating: the next address is tried alongside an attempt
  that failed or has not connected within 250 ms, and an attempt that may still succeed is never
  abandoned for it (Happy Eyeballs, RFC 8305), so a distant server is not reported unreachable on
  a machine without IPv6. That covers every redirect hop, names that resolve to local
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
  (Chromium makes the same request during a visit). The URLs Radar requested are listed in the
  visit's `site.json` (`issuerRequests`), and every request of the run in `issuer-requests.jsonl`
  in the run directory as it is made, with the visit it was made for, including those that come
  after a visit's record was written (a robots.txt fetch can outlive the visit that started it). A
  fetched issuer certificate is reused by later requests (the last 64 are kept), which then request
  nothing. Add a root of your own with `NODE_EXTRA_CA_CERTS`.
- **Bounded visits.** Each visit has a hard deadline (navigation timeout + settle time + a margin);
  a page that keeps the browser busy ends as `timeout`, and every target gets a record. The work
  after a visit is bounded too: the robots.txt checks of the pages it reached (50 origins and 30 s
  in all; a visit beyond that cannot be shown to respect robots.txt, so its evidence is discarded)
  and the CNAME lookups of script hosts (50 hosts, 10 s each and 20 s in all; a host whose lookup
  was cut short or not made is listed in `cnamesUncheckedHosts` and counted in `cnamesUnchecked`).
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

# Crawl: a Tranco list (https://tranco-list.eu/, unzip top-1m.csv), first 100 sites, from a
# disposable container whose host and router are named (Safety).
pnpm --filter @nunchi/radar radar crawl --list top-1m.csv --list-id <tranco id> --top 100 \
  --blocklist easyprivacy.txt --allow-remote --isolated \
  --deny-address <host public address> --deny-address <router WAN address>

# Rebuild the report from stored evidence.
pnpm --filter @nunchi/radar radar report radar/runs/<run>
```

`crawl` options: `--top`, `--offset`, `--url-template` (default `https://{domain}/`), `--out`,
`--concurrency` (4), `--timeout` (30000 ms), `--settle` (5000 ms), `--pages <n>` (1; see Linked
pages), `--blocklist <file>` (repeatable, Adblock Plus syntax), `--vendors <file>` (extra vendor
rules), `--allow-remote`, `--isolated` (this machine is a disposable container or VM),
`--deny-address <ip or prefix>` (repeatable: the public addresses of the host and the router),
`--nat64-prefix <prefix>` (repeatable: NAT64 prefixes of the network's own), `--host-unreachable` (a
firewall keeps the host and the router out of reach), `--ignore-robots`, `--headful`,
`--no-sandbox`. A crawl with public targets needs `--allow-remote`, `--isolated`, and
`--deny-address` or `--host-unreachable` (Safety).

Visit status in `site.json` and the report: `ok`, `http-error`, `timeout`, `error`,
`skipped-robots` (robots.txt disallows the site, a redirect hop or a page the visit reached),
`robots-unreachable`, `robots-tls-error` (the certificate of the robots.txt host does not verify),
`blocked-by-policy` (the site, a redirect hop or robots.txt leads to a local address) and, with
`--pages`, `left-site` (a linked page redirects to another site, also to a local address; the page
is not visited, or its evidence is discarded).

### Linked pages

`--pages <n>` (at most 10) visits, after a site's home page, up to n - 1 other pages of the same
site: the first links of the home page, in the order the page lists them, to http(s) pages on the
registrable domain the home page ended on, without user names, passwords, fragments or file paths
such as PDFs and images, each page once (`/a`, `/a/index.html` and `/a?x=1` are one page, and the
home page is not visited again). At the site's root the query names the page (`/?p=2`,
`/index.php?page=about`), except for parameters that only say where a visitor came from or which
session they are in (`utm_source`, `gclid`, `ref`, `sid`, `PHPSESSID`); elsewhere `/item?id=1` and
`/item?id=2` are one page. The links are read in a script world of Radar's own, so the page's code
cannot change how Radar reads them.

Radar skips links it should not follow. No link is taken from a home page that asks robots not to
follow its links (`nofollow` or `none`, apart by commas or spaces, in a `robots` or `nunchiradar`
meta tag, or in an `X-Robots-Tag` header for all robots or for Radar; a robot's name applies up to
the next name), from links marked `rel="nofollow"`, `ugc` or
`sponsored`, or from links whose path or query names an account or shopping action (log in, log out,
sign up, register, password, reset, delete, destroy, remove, unsubscribe, cart, checkout, basket,
also in the plural and written with an underscore or run together, as in `/users/sign_out`,
`/carts` or `/deleteAccount`): a
visit loads a page as a link click would, and such a link can change state on the site. A
directive's own value is not a robots directive (`max-image-preview: none` asks nothing of links).
Nor are links taken from a home page that, once loaded, navigated by script to another site; a
home page that a redirect took to another site gives that site's links.

Each linked page is a visit of its own, one after the other and 1 s apart: a fresh context, its own
robots.txt check, pre-flight, proxy and deadline, and its own directory (`sites/<rank>-<domain>-p2`,
...); its `site.json` has `page` (2 for the first), and the home page's has the `links` it chose. A
linked page must stay on its site: if its redirects lead to another site, before or during the
visit, its status is `left-site`: a redirect found in the pre-flight stops the visit before the
other site is requested, and one that only the browser follows has the visit's evidence discarded
(and no robots.txt of the other site is requested), so a page of another site is never counted as
the site's. If the page navigates to another site by script, that navigation is stopped
and recorded in `offSiteNavigations`, and the visit goes on with the page of the site.

The report lists each linked page under its site and counts each site once: visit statuses,
`completed` and analysis errors are of the home pages, and a site counts for a technique, a vendor,
fingerprinting or lost events when any of its visited pages does, but only if its home page was
read; `summary.linkedPages` counts the linked visits. The default, one page, crawls as before and
writes the same `run.json` options and report text.

Each page costs about as much as a home page: its own robots.txt request, the pre-flight request,
the browser's own request and the time to settle. So a crawl with `--pages n` takes about n times as
long per site, and a site gets its pages' requests one visit after another. Radar does not read
`Crawl-delay`; lower `--pages` or `--concurrency` for small sites.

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

One visit per page: the home page, and with `--pages` a few pages it links to (no search, no site
map). Chromium only: Radar takes document origins and links from Chromium's DevTools protocol.
No consent interaction: Radar does not click, by design (Safety), so what a site does after consent
is not seen. Sites may behave differently for automated browsers. Code in workers and worklets is
not observed (service workers are blocked): the report counts the ones a site's pages started
(`startedWorkers`; events.jsonl names the script that started each), so a site where code ran out
of view is marked. The observer's limits apply (see the extension README). Block-list evaluation
covers network rules only; cosmetic rules (which hide page elements and never block a script) and
rules that need the response (`header=`) are not evaluated.

Code that a script writes into an `about:blank` frame of the page counts as the page's own, like
code passed to `eval`: Radar cannot tell which script of a document made a frame. A `data:` frame
is placed nowhere, also one of the page's own, since its origin is opaque; so is a page of the site
that another site's frame contains. A document whose first batch arrives after its frame moved on
to another document is placed by its origin, which can leave it unknown. The origin of a document
in a popup, or in a frame in a process of its own, is not known when it reports before Radar's
DevTools session is there (the observer sends its first batch 200 ms after the first event, or
sooner when the document is about to be reopened or goes away). Scripts of documents Radar cannot
place are compared with the page the target led to. Code of popups is the site's own only when the
popup shows a page of the site. Script hosts whose CNAME is not known (`cnamesUncheckedHosts`) are
reported as the site's own subdomains, with a note that the CNAME lookup ran out of time, since
they may be cloaked.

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
