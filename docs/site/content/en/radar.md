# Radar

Radar measures which fingerprinting techniques sites use. It visits each site's home page in a
fresh Chromium profile with the extension's observer in every frame and keeps the evidence for
every finding.

## What it reports

For each site: the techniques observed (canvas, audio, WebGL, fonts, WebRTC, local-network access,
uploads after fingerprinting), the script that made each call, the script's vendor when it matches
a published pattern, and where the script was served from: inline, from the site's own host or
subdomain (including CNAMEs to another site), from a third party, or inline in a frame from another
site, which counts as that site's code. Where inline code ran is read from the frames Radar saw,
not from what pages say about their documents; code in another site's page, or in a document Radar
cannot place, is not counted as the site's own. With block lists supplied, it also states whether a
site-served copy escapes lists that do list the vendor's own copy, the one served from the vendor's
own host.

Reports state observations. They do not establish why a script made the calls and are not legal
assessments.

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
  private or link-local addresses. WebRTC cannot send UDP.
- robots.txt is honoured for every top-level page: the home page, each redirect hop and any later
  navigation. The User-Agent names Radar with a link to its documentation.
- Every visit has a hard time limit, and every site gets a record.
- No consent banners are clicked and no forms are filled.

## Self-test

`pnpm --filter @nunchi/radar selftest` serves 100 synthetic sites with fictional vendors from your
own machine, crawls them with the real crawler and checks every site against its known ground
truth, including the evidence files.

## Run a crawl

```sh
pnpm --filter @nunchi/radar radar crawl --list top-1m.csv --list-id <tranco id> --top 100 \
  --blocklist easyprivacy.txt --allow-remote --isolated \
  --deny-address <host public address> --deny-address <router WAN address>
```

The list is a [Tranco](https://tranco-list.eu/) file (`rank,domain`). Radar does not download it.
See the [Radar README](/radar/README.md) for every option.
