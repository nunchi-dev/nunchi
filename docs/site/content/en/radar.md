# Radar

Radar measures which fingerprinting techniques sites use. It visits each site's home page in a
fresh Chromium profile with the extension's observer in every frame and keeps the evidence for
every finding. It is pre-alpha, and verified on a synthetic web of 100 sites.

## What it reports

For each site: the techniques observed (canvas, audio, WebGL, fonts, WebRTC, local-network access,
uploads after fingerprinting), the script that made each call, the script's vendor when it matches
a published pattern, and where the script was served from: inline, from the site's own host or
subdomain (including CNAMEs to another site), from a third party, or inline in a frame from another
site, which counts as that site's code. With block lists supplied, it also states whether a
site-served copy escapes lists that do list the vendor's own copy, the one served from the vendor's
own host.

Reports state observations. They do not establish why a script made the calls and are not legal
assessments.

## Whose fingerprinting it is

- The report lists every visited site with the techniques seen on its page, whoever made the calls.
  It puts them down to the site itself, a vendor or a script only if that party's own calls are
  enough. A site that measures one font next to a widget that probes sixty is listed, but not as
  fingerprinting itself. Calls that cannot be attributed are counted as such.
- Where inline code ran is read from what the browser tells Radar, not from what pages say about
  their documents. Code in another site's page, or in a document that Radar cannot place, is not
  counted as the site's own.
- Calls that Radar knows it lost, such as those beyond the observer's limits, are counted and
  shown, so such a visit does not read as clean. A loss that nobody counted does not show, such as
  calls made just before the page moves on, and a page written against Radar can hide from it.

## Evidence

Every visit stores the API calls with their scripts, the hashes and bodies of every script and
document, the HAR of the visit and a visit record. The report is derived from that evidence alone
and can be rebuilt at any time with `radar report <run>`.

## Safety

- Only local targets unless `--allow-remote` is given. Crawling public sites needs the maintainers'
  agreement and a disposable container or VM: Radar starts a public crawl only with `--isolated`,
  and with `--deny-address` for the public addresses of the host and the router or
  `--host-unreachable` when a firewall keeps them out of reach.
- Chromium runs with its sandbox.
- All browser traffic goes through a filtering proxy that connects only to public addresses, so
  redirects, names that resolve to local addresses, WebSockets and WebRTC cannot reach loopback,
  private or link-local addresses. WebRTC cannot send UDP. A network with a NAT64 prefix of its
  own is the exception: Radar cannot detect the prefix, so name it with `--nat64-prefix`.
  Otherwise addresses under it are not guarded, private ones included.
- robots.txt is honoured for every top-level page: the home page, each redirect hop and any later
  navigation. If the browser reaches a disallowed page all the same, the visit's evidence is
  discarded. The User-Agent names Radar with a link to its documentation.
- Every visit has a hard time limit, and every site gets a record.
- No consent banners are clicked and no forms are filled.

## Self-test

`pnpm --filter @nunchi/radar selftest` serves 100 synthetic sites with fictional vendors from your
own machine, crawls them with the real crawler and checks every site against its known ground
truth, including the evidence files.

## Limitations

One visit per site, to its home page, in Chromium. Sites may behave differently for an automated
browser, and workers are not observed. Code that a script writes into an empty frame of the page
counts as the page's own.

## Run a crawl

```sh
pnpm --filter @nunchi/radar radar crawl --list top-1m.csv --list-id <tranco id> --top 100 \
  --blocklist easyprivacy.txt --allow-remote --isolated \
  --deny-address <host public address> --deny-address <router WAN address>
```

The list is a [Tranco](https://tranco-list.eu/) file (`rank,domain`). Radar does not download it.
See the [Radar README](/radar/README.md) for every option.
