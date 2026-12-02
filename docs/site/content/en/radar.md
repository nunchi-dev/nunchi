# Radar

Radar measures which fingerprinting techniques sites use. It visits each site's home page in a
fresh Chromium profile with the extension's observer in every frame and keeps the evidence for
every finding.

## What it reports

For each site: the techniques observed (canvas, audio, WebGL, fonts, WebRTC, local-network access,
uploads after fingerprinting), the script that made each call, the script's vendor when it matches
a published pattern, and where the script was served from: inline, from the site's own host or
subdomain (including CNAMEs to another site), or from a third party. With block lists supplied, it
also states whether a site-served copy escapes lists that do list the vendor's own copy.

Reports state observations. They do not establish why a script made the calls and are not legal
assessments.

## Evidence

Every visit stores the API calls with their scripts, the hashes and bodies of every script and
document, the HAR of the visit and a visit record. The report is derived from that evidence alone
and can be rebuilt at any time with `radar report <run>`.

## Safety

- Only local targets unless `--allow-remote` is given; crawling public sites needs the maintainers'
  agreement.
- Pages cannot reach loopback or private addresses during a crawl, and WebRTC cannot send UDP.
- robots.txt is honoured, and the User-Agent names Radar with a link to its documentation.
- No consent banners are clicked and no forms are filled.

## Self-test

`pnpm --filter @nunchi/radar selftest` serves 100 synthetic sites with fictional vendors from your
own machine, crawls them with the real crawler and checks every site against its known ground
truth, including the evidence files.

## Run a crawl

```sh
pnpm --filter @nunchi/radar radar crawl --list top-1m.csv --list-id <tranco id> --top 100 \
  --blocklist easyprivacy.txt --allow-remote
```

The list is a [Tranco](https://tranco-list.eu/) file (`rank,domain`). Radar does not download it.
See the [Radar README](/radar/README.md) for every option.
