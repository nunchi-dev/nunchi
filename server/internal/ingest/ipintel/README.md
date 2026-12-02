# IP intelligence sources (`net.ip.intel`)

`nunchi-server` looks up every accepted connection's client address in IP intelligence files that the
operator configures. The result goes into the evidence bundle: per connection in
`network/ip-intel.jsonl`, and as the `net.ip.intel` record in `network/signals.jsonl`. **Nunchi ships
no IP data.** Do not commit these files to the repository: download them on the server and refresh
them there. Without a source, the fields it feeds are `null`.

| Flag                      | Feeds                                                     | Formats                                         |
| ------------------------- | --------------------------------------------------------- | ----------------------------------------------- |
| `-ip-asn FILE`            | `asn`, `asOrg`, `asNetwork`                               | MMDB, IPtoASN TSV (`.gz` accepted)              |
| `-ip-geo FILE`            | `country`, `city`, `latitude`, `longitude`, `accuracyRadiusKm` | MMDB (`.gz` accepted)                     |
| `-ip-asn-type TYPE=FILE`  | `asnType` (the first list holding the ASN wins)           | ASN list                                        |
| `-ip-list FIELD=FILE`     | `tor`, `vpn`, `proxy`, `hosting` (lists of a field merge) | address list                                    |
| `-ip-refresh 10m`         | reload interval for changed files (`0` disables)          |                                                 |

- **MMDB** (MaxMind DB format). Records may use the GeoIP2 layout (`autonomous_system_number`,
  `autonomous_system_organization`, `country.iso_code`, `city.names.en`, `location.latitude`,
  `location.longitude`, `location.accuracy_radius`). They may also use the IPinfo layout (`asn` as
  `"AS174"`, `as_name`, `country_code`).
- **IPtoASN TSV**: `range_start  range_end  AS_number  country_code  AS_description`. The
  `-v4-u32` variant with integer addresses also works. Ranges of AS 0 ("Not routed") are skipped.
  The country column is the AS registration country, not a geolocation, so it is not used.
- **Address list**: one address, CIDR network or `first-last` range per line. Text after `#` or `;`
  is a comment, and only the first field of a comma- or space-separated line is read. The Tor
  TorDNSEL exit list format (`ExitAddress <ip> ...`) is understood.
- **ASN list**: one ASN per line (`AS13335` or `13335`). Only the first field of a CSV line is read,
  so `bad-asn-list.csv` works as is.

`asnType` values are free-form lowercase words. Use `residential`, `mobile`, `hosting`, `education`,
`business` or `government`, which are the connection types of the catalog (plan §4, N1). Rules in the
analysis pipeline (W5) read `hosting`.

Each lookup lists its sources in `sources`: field, file name, format, SHA-256 and size of the file,
entry count, and the MMDB build time or the file modification time. An analysis can therefore tell
which version of a list produced a flag. Replace files atomically: write a temporary file, then
rename it. A file that fails to reload keeps the previous data, and the error is logged.

## Sources whose terms allow this use

Checked on 2026-12-02 against the providers' pages. Licences change, so check again before you
deploy. Attribution is the operator's duty wherever results are shown, for example on the demo site.

| Source                                                                          | Feeds                         | Licence of the data                                                       | Attribution / access                                                                                      |
| ------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| [IPtoASN](https://iptoasn.com/) `ip2asn-combined.tsv.gz`                        | `-ip-asn`                     | PDDL 1.0 (public domain)                                                  | none required; public download, updated hourly                                                            |
| [DB-IP Lite](https://db-ip.com/db/lite.php) `dbip-city-lite-YYYY-MM.mmdb.gz`    | `-ip-geo`                     | CC BY 4.0                                                                 | required: a link to DB-IP.com (e.g. "IP Geolocation by DB-IP"); monthly; no account                       |
| DB-IP Lite `dbip-asn-lite-YYYY-MM.mmdb.gz`                                      | `-ip-asn`                     | CC BY 4.0                                                                 | as above. DB-IP's format page does not name the ASN record keys; check with `mmdblookup` before relying on it |
| [IPinfo Lite](https://ipinfo.io/lite) `ipinfo_lite.mmdb`                        | `-ip-asn`, `-ip-geo` (country only) | CC BY-SA 4.0                                                        | required: credit IPinfo ("IP address data powered by IPinfo"); free account token needed                  |
| [Tor Metrics / CollecTor exit lists](https://metrics.torproject.org/collector.html#type-tordnsel), or the plain list at `https://check.torproject.org/torbulkexitlist` | `-ip-list tor=` | CC0 (Tor Metrics data)        | none required                                                                                             |
| [lord-alfred/ipranges](https://github.com/lord-alfred/ipranges) cloud providers | `-ip-list hosting=`           | CC0-1.0 (repository); compiled from providers' published ranges           | none required                                                                                             |
| lord-alfred/ipranges `protonvpn/`, `apple-proxy/`                               | `-ip-list vpn=`, `-ip-list proxy=` | CC0-1.0, as above                                                    | none required. These cover one VPN and iCloud Private Relay only                                         |
| [brianhama/bad-asn-list](https://github.com/brianhama/bad-asn-list) `bad-asn-list.csv` | `-ip-asn-type hosting=` | MIT                                                                       | keep the MIT notice with the file                                                                         |
| [ipverse/asn-ip](https://github.com/ipverse/asn-ip)                             | building your own lists       | CC0-1.0                                                                   | none required                                                                                             |

- **ShareAlike (IPinfo Lite, CC BY-SA 4.0):** a database adapted from that data and redistributed
  must carry the same licence. Merged lists or exports derived from it fall under this; the
  per-connection lookup results in a bundle are the operator's call.
- **Attribution (DB-IP Lite, CC BY 4.0):** the deployment's report pages must credit DB-IP where they
  show geolocation. On the demo this is the source credit in the report UI (W7).

Not recommended:

- **MaxMind GeoLite2**: the GeoLite EULA grants internal use only. It forbids disclosure to third
  parties without consent, requires an account and licence key, and requires deleting old releases
  within 30 days. Evidence bundles keep lookup results and may be shared, which conflicts with
  those terms.
- **PeeringDB** (network types): there is no open licence, and the acceptable use policy restricts
  reproduction and bulk use.
- **X4BNet/lists_vpn**: no licence is granted, so all rights are reserved. **josephrocca/is-vpn** is
  built from it. Lists under GPL-3.0 (az0/vpn_ip) or with mixed upstream terms
  (firehol/blocklist-ipsets) need case-by-case review.

There is no openly licensed, comprehensive VPN or open-proxy list. Without a commercial feed, `vpn`
and `proxy` cover only what the lists above contain, and `null` means no list is configured.

Example (refresh with cron, then let `-ip-refresh` pick up the new files):

```sh
curl -fsSL -o ip2asn.tsv.gz.tmp https://iptoasn.com/data/ip2asn-combined.tsv.gz && mv ip2asn.tsv.gz.tmp ip2asn.tsv.gz
curl -fsSL -o tor.txt.tmp https://check.torproject.org/torbulkexitlist && mv tor.txt.tmp tor.txt
nunchi-server -ip-asn ip2asn.tsv.gz -ip-geo dbip-city-lite.mmdb.gz \
  -ip-asn-type hosting=bad-asn-list.csv -ip-list tor=tor.txt -ip-list hosting=cloud-ipv4.txt
```
