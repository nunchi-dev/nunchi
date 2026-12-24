# Evidence bundle specification

An evidence bundle stores everything observed during one session losslessly, so that every derived
value can be recomputed, replayed or audited later. Manifest schema:
[`schemas/evidence-bundle.schema.json`](../../schemas/evidence-bundle.schema.json).

## Layout

```
<bundle>/
  manifest.json                 manifest (this spec)
  client/signals.jsonl          one SignalResult per line, raw values exactly as received
  client/payloads/<payloadId>.json
                                every accepted payload envelope, one per segment
  client/blobs/<sha256>.<ext>   binary artifacts referenced by the payload
  network/signals.jsonl         one SignalResult per line (ctx "server"): parsed server-side signals
  network/connections.jsonl     one line per connection of the session: the index of network/
  network/syn.pcapng            TCP SYN packet(s)
  network/tls-clienthello.bin   raw ClientHello handshake message (-2.bin, -3.bin, ... when they differ)
  network/tls-records.bin       TLS records read when the ClientHello could not be read from them
  network/h2-preface.bin        HTTP/2 client preface and initial frames
  network/h1-request.bin        raw HTTP/1.1 request head
  network/quic-initial.bin      ClientHello of a QUIC connection, from its Initial packets
  network/h3-settings.bin       start of a QUIC connection's HTTP/3 control stream: its SETTINGS
  network/tls.jsonl             TLS handshake outcomes
  network/ip-intel.jsonl        IP intelligence lookups, one per accepted connection
  network/dns.jsonl             resolver probe observations
  network/stun.jsonl            STUN/TURN transactions
  network/css-probes.jsonl      CSS probe requests
  network/rtt.jsonl             round-trip samples
  network/first-party.jsonl     visitor ids the session recorded
  network/dropped.json          observations that budgets refused, by kind
  derived/network.json          cache (capture server): network adapter outputs
  derived/fingerprints.json     cache (analysis): signal hashes, identifier layers, derivations
  derived/anomalies.json        cache (analysis): consistency-rule hits
  derived/adapters.json         cache (analysis): client and model adapter outputs
```

Bundles are stored as directories or as deterministic `.tar.zst` archives (entries sorted by path,
mtime 0, uid/gid 0). No two paths of a bundle differ only in letter case, so that a bundle can be
stored as a directory on a case-insensitive file system: names are fixed by this layout or built
from lowercase identifiers (`<sha256>`, `<payloadId>`).

## Records

- `client/signals.jsonl` holds the client's `SignalResult` records exactly as received
  ([collect payload](collect-payload.md)). `blobRefs` are SHA-256 content addresses: each one
  resolves to `client/blobs/<sha256>.<ext>`, so a record's binary artifacts are found from the
  bundle alone. The exception is a blob sent with `encoding: upload` whose upload never arrived
  or was refused: the manifest's `missingBlobs` lists it instead, and says which.
  - A `blobRef` that the payload does not declare in `blobs` is client data that cannot be
    resolved: readers treat it as a gap of that record and never reject the bundle. Ingest refuses
    such payloads ([server API](server-api.md#collection-api)), but readers do not rely on it. The
    same holds for a digest in a raw field, such as `pngSha256`.
  - A blob that a stored payload declares with `encoding: upload`, and that is neither a file nor
    in `missingBlobs`, means that the bundle was altered or written wrongly: verification reports
    it as a problem. The capture server always lists every declared upload it lacks.
- `network/signals.jsonl` holds one record per signal captured on the server: `net.*`,
  `storage.session-correlation`, and the server side of `storage.persistence-audit`,
  `css.nojs-probes` and `media.ice`. A record has the `SignalResult` shape with `ctx: "server"`,
  and `raw` holds the parsed fields declared in the registry entry (`raw:`) losslessly.
  Per-connection signals add two bookkeeping members (see _Primary connection_). The byte captures
  stay in the other `network/` files, so a parser change can be replayed against them.
- `network/connections.jsonl` lists every connection bound to the session, oldest first
  (`acceptedAt`, then `connId`). Each line is `{connId, transport, listener, local, remote,
  acceptedAt, sessions, sessionsOmitted?, files, synPackets, captures, dropped?}`:
  - `sessions` lists the sessions the connection served, at most 64 of them; `sessionsOmitted` is
    `true` when it served more;
  - `files` maps each capture kind to its file;
  - `synPackets` indexes the connection's packets in `network/syn.pcapng`;
  - `captures` lists `{kind, sha256, mediaType, bytes, at, meta}`.
  - Distinct contents of one capture kind are numbered in order of first observation
    (`tls-clienthello.bin`, `tls-clienthello-2.bin`, ...).
  - Capture `meta` keeps what the bytes do not:
    - the TLS record layout, `{records: [{contentType?, version, length, count?}],
      recordsOmitted?}`. A run of equal records is one entry with its `count`, and a warning alert
      before or between the fragments has `contentType: 21`. The layout has at most 64 entries;
      `recordsOmitted` counts the records past them;
    - a stream capture's `{status, redacted?, redactedOmitted?, dropped?}`. `status` is
      `complete`, `truncated` or `closed`. `redacted` lists the first 64 credentials replaced in
      the bytes, as `[{field, cookie?, length}]`, and `redactedOmitted` counts the others, as
      `{values, length}` ([server API](server-api.md#captures-and-credentials)).
      `dropped` counts the bytes of an HTTP/2 header block that could not be decoded, removed
      with what followed it;
    - for `tls-records`, `{error, bytes, truncated}`: why the ClientHello could not be read, how
      many bytes were read, and whether the file holds only the first 80 KiB of them;
    - for `quic-initial`, the client's first flight: the protected datagrams as received, and what
      was read from them, as the registry entry `net.http3.quic` lists it. The server asks a client
      for proof of its address first ([server API](server-api.md#http3)), and the flight is the one
      that brings it: the packets carry a token, and after a Retry their numbers need not begin at
      0. It holds the same ClientHello, which is the content of the capture;
    - for `h3-settings`, `quiccap.H3Settings`: the client's HTTP/3 control stream, as the
      registry entry `net.http3.quic` lists it. The content is the stream's type and its first
      frame as they came, which is the SETTINGS frame of a client that keeps to RFC 9114. The
      server reads them from the client's 1-RTT packets with the connection's keys, which it does
      not keep, so the capture cannot be recomputed from the datagrams as the first flight can;
    - a packet's `{linkType, at}`.
  - `dropped` counts the captures and observations of the connection that its budgets refused
    (_Bounds_ below). It is absent when there are none.
- `network/<kind>.jsonl` holds the observations of one kind, oldest first, each
  `{kind, signal, at, connId?, nonce?, data}`. A bundle has the file of every kind the session
  observed, and only those:
  - `tls`: handshake outcomes;
  - `rtt`: the kernel's TCP statistics of the connection (`TCP_INFO` on Linux,
    `TCP_CONNECTION_INFO` on macOS, `SIO_TCP_INFO` on Windows; `source` says which, `unavailable`
    the members it lacks);
  - `ip-intel`: the IP intelligence lookup made when each connection was accepted, with the
    identity of the sources it used;
  - `dns`, `stun` and `css-probes`: the probes. A CSS probe observation is one request for a probe
    resource;
  - `first-party`: the visitor ids the session recorded, oldest first, each `{firstPartyId}`
    ([server API](server-api.md#visitor-cookie)). The `storage.persistence-audit` record is built
    from them.
- `network/dropped.json` is `{observations: {<kind>: <count>}}`: the observations of each kind
  that a budget refused, the session's, a page nonce's while it was open, a connection's (_Bounds_
  below), or that of the network which started the session
  ([server API](server-api.md#collection-api)). The `network/<kind>.jsonl` file of a listed kind,
  and the records built from it, lack those. The file is absent when the budgets refused nothing.
  An observation refused
  because its nonce is closed (its window is over, a payload used it, or it expired) is not
  counted: bundles name closed nonces, so counting those would let anyone holding a bundle take
  away a verdict that needs the kind complete.
- **Primary connection.** A signal observed on every connection has one record in
  `network/signals.jsonl`. This covers `net.ip.intel`, `net.tcp.syn`, `net.tls.clienthello`,
  `net.tls.resumption`, `net.http2.frames`, `net.http.headers` and `net.rtt`.
  - Its `raw` holds the fields of the primary connection at the top level, as the registry
    declares them, plus `connId`.
  - It also holds `connections`: the same fields for every connection that has the capture, in
    `network/connections.jsonl` order.
  - The primary connection is the first one in that order that has the capture and whose fields
    are not in digest form, so the rule needs nothing but the network files.
  - A connection's fields take at most 16 KiB as canonical JSON, with their `connId`. A browser
    may send many cookies, over HTTP/2 each as a header field of its own, so the header lists are
    cut first, by as little as makes the entry fit:
    - `net.http2.frames` keeps the first _n_ `headers.fields` and `headers.representations`, for
      the largest _n_ that fits, and counts the others in `fieldsOmitted` and
      `representationsOmitted`. SETTINGS, WINDOW_UPDATE, PRIORITY and `pseudoHeaderOrder` always
      stay.
    - `net.http.headers` loses cookies first: over HTTP/2 the last `cookie` fields, and over
      HTTP/1.1 the end of the `Cookie` value (`cookieBytesOmitted`). Every other header stays, in
      order, since browsers send some of them after the cookies and normalizers hash them, but no
      cookie. Only when no cookie is left does the list lose headers from its end.
      `headersOmitted` counts the headers left out, and a record that lost anything is
      `complete: false`.
  - Fields that are larger still, such as a ClientHello with thousands of cipher suites, are
    replaced in `connections` by the digest form `{connId, $digest, bytes}`: `bytes` is the size of
    the canonical form of the uncut fields with their `connId`, and `$digest` the lowercase hex of
    its SHA-256. The bytes themselves stay in the capture files. An entry in digest form counts as
    not observed: it is never the primary connection, and a signal that has no other entry has no
    record.
  - `connId` and `connections` are connection bookkeeping, not registry fields. They identify
    connections, never the browser: normalizers leave both out of every hash, and the registry
    version does not depend on them.
- **Synthetic bundles.** A bundle with `origin: synthetic` comes from the environment emulator
  ([ADR 0007](../adr/0007-environment-emulator.md)). It has no connections and no captures, so
  `network/connections.jsonl` and the byte captures are absent. Its records in
  `network/signals.jsonl` hold synthetic fields: the parsed ClientHello and HTTP/2 fields, without
  `connId` and `connections`. Network adapters compute their values from those records. The
  adapters that need packets (`p0f`, `ja4t`) give none.
- `storage.session-correlation` has `{connections: [{connId, transport, listener, local, remote,
  acceptedAt, sessions, sessionsOmitted?}], nonces}`, with `sessions` and `sessionsOmitted` as in
  `network/connections.jsonl`.
  - `nonces` lists, sorted, the page nonces that the session's evidence uses: those of its
    payloads, and those of probe observations whose nonce a payload used, the server closed, or
    which expired unused. No one holding a bundle can use any of them
    ([server API](server-api.md#nonces)). A nonce the server closed still takes its one late
    payload, but only with the session cookie, which a bundle never holds, and from a page of an
    allowed origin: a browser attaches the cookie to a request that any site makes.
  - The observations of a nonce that is still open stay out of the bundle until a payload uses the
    nonce or its probe window ends, 10 minutes after its issue. The server then closes the nonce
    and seals them within about a minute, long before a visit's hour ends, so the probe evidence
    of a page whose payload never arrives is bundled too. A kept payload sent after its nonce's
    window is stored only with the session cookie and an allowed origin, and then joins that
    nonce's sealed observations. A nonce issued but never used is not listed: no evidence uses it.
- **Text from the wire.** Request lines and header fields can hold any bytes. In the JSON records,
  every byte that is not part of valid UTF-8 becomes U+FFFD, as `encoding/json` writes struct
  fields. The bytes themselves stay in the capture files.
- **HTTP/2 header block.** HPACK lets one byte stand for a field of up to 4 KiB, so the decoded
  fields of a 64 KiB capture could take hundreds of megabytes. The decoded header block of
  `net.http2.frames` therefore holds at most 256 fields and 16 KiB of them (name, value and 32
  bytes each, as RFC 7541 counts them), in order: the first ones besides `cookie` fields, and as
  many of the first `cookie` fields as then fit. `fieldsOmitted` counts the others; it lists the
  first 256 `representations`, and `representationsOmitted` counts the others. Both counts are
  absent when nothing was left out. The `net.http.headers` record of an HTTP/2 connection is built
  from the same fields: when some were left out, it counts them in `headersOmitted` and is
  `complete: false`. `pseudoHeaderOrder` does not depend on the cut: it names the first 32
  pseudo-headers, each up to 64 bytes.
- **Bounds.** The capture server bounds what it stores, so that no network file passes the limits
  of a bundle file, whatever a client sends and however long probes keep arriving:
  - an observation takes at most 32 KiB as its line is written, and its `data` nests at most 32
    levels. A page nonce takes at most 1,024 observations of 2 MiB in all, and a session 8,192 of
    8 MiB over its whole lifetime, whatever its retention. A session takes probe observations
    only during its visit ([server API](server-api.md#nonces));
  - a connection keeps at most 32 captures, of 1 MiB each and 64 KiB of `captures` entries, and 32
    observations of 64 KiB in all, and lists at most 64 sessions. A session binds at most 128
    connections;
  - a connection's fields in a record take at most 16 KiB (_Primary connection_).

  So `network/signals.jsonl` stays within about 32 MiB, `network/connections.jsonl` within about
  9 MiB and each `network/<kind>.jsonl` within 16 MiB, and none nests more than 40 levels.
- **Credentials.** Cookie values, `Authorization` credentials, `Nunchi-Nonce`, and page nonces in
  request targets, `Referer`, `Origin`, `Host` and `:authority` are replaced in the captures
  before they are stored
  ([server API](server-api.md#captures-and-credentials)). Their lengths stay, and so does
  everything else a fingerprint reads. The records and derived files are computed from the stored
  bytes, so no bundle file holds a live credential. No fingerprint reads one of those values:
  `ja4h` (_Derived documents_ below) keeps only the JA4H sections that the stored bytes determine.

## Derived documents

Every file under `derived/` has exactly one writer:

| File                        | Writer            | Contents                                                                                                                    |
| --------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `derived/network.json`      | capture server    | Network adapter outputs: `ja3`, `ja3n`, `ja4`, `peetprint`, `akamaiH2`, `p0f` and `ja4Quic`; `ja4t` and `ja4h` when enabled |
| `derived/fingerprints.json` | analysis pipeline | Normalized-signal hashes (L1), identifier layers (L2 to L4) and registry-declared derivations                               |
| `derived/anomalies.json`    | analysis pipeline | Consistency-rule hits with their evidence, and the visitor report's `verdicts`                                              |
| `derived/adapters.json`     | analysis pipeline | Client and model adapter outputs (`adapters`); network entries come from `derived/network.json`                             |

- **Format.** [Canonical JSON](#canonical-json) followed by a single line feed, like every JSON
  document of a bundle. Equal inputs give byte-identical files.
- **Versions.** Every document carries `derivedVersion` (format version, 1) and `algorithms`, a map
  from slot or output name to algorithm id. The analysis documents also carry `suite`.
- **Algorithm ids** have the form `<name>-v<N>` and are frozen once released on `main`: any
  behaviour change, bug fixes included, ships as `<name>-v<N+1>`, and the old version stays
  available so stored bundles keep recomputing bit for bit. A suite (`derive-v<N>`) pins one id per
  slot of the analysis pipeline. A record of a signal for which `main` has no collector and
  no capture module is not an input yet. How an id reads such a record may change in place, as
  long as its output for every bundle without one stays byte-identical.
- **`derived/network.json`** uses the registry's `derived` names as keys. JA4T and JA4H are JA4+
  methods under the FoxIO License 1.1 and are written only when JA4+ is enabled:

  ```json
  {
    "algorithms": {
      "akamaiH2": "akamai-h2-v1",
      "ja3": "ja3-v1",
      "ja3n": "ja3n-v1",
      "ja4": "ja4-v1",
      "p0f": "p0f-v1",
      "peetprint": "peetprint-v1"
    },
    "derivedVersion": 1,
    "values": {
      "akamaiH2": "1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p",
      "ja4": "t13d1516h2_8daaf6152771_e5627efa2ab1"
    }
  }
  ```

  (Shown indented for reading; the stored file is canonical.) The analysis pipeline documents the
  structure of its files with the `nunchi_analysis` package.

  A capture server that serves CSS probes also writes `cssBits` (`css-probe-bits-v2`): the
  session's `network/css-probes.jsonl` loads, in the order of their lines, decoded with the
  catalog it serves as Go's `cssprobe.DecodeCutOff` gives them (`bits`, `values`, `preload`,
  `cutOff`, `unstable`, `settled` and the rest of the decode result, an object where the other
  values are text). Version 2 reads a measurement that loaded more than one interval as the
  interval whose last load came last (issue #50); bundles sealed before it hold
  `css-probe-bits-v1`, which reads every loaded interval true, and `cssprobe.DecodeVersion`
  recomputes either. It decodes the catalog and version
  of the session's first load, with the hits of every page nonce, and marks the set cut off when
  any page requested its `cutoff` URL. A session without loads, or whose loads name a catalog
  version the server does not serve, gets the algorithm and no value. A session with loads and no
  connection lists `cssBits` alone. Rule R25 reads it.

  A capture server that runs its STUN/TURN probe also writes `natMapping` (`nat-mapping-v1`): the
  session's `network/stun.jsonl` requests, classified as Go's
  `stun.ClassifyMapping(stun.MappingsFromRecords(…))` gives them. STUN messages and TURN
  authentications whose verdict is true count, from every page nonce of the session, over UDP alone:
  over TCP or TLS (TURN for networks that block UDP) the client address is the TCP connection's,
  which tells nothing of how the NAT maps UDP, so those requests are in the file and not in the
  verdict. The value is a
  list with one verdict per transport and address family (`algo`, `transport`, `family`, `behavior`,
  `serverIps`, `servers`, `mappedAddresses`), where `behavior` is RFC 4787's `endpoint-independent`,
  `address-dependent`, `address-and-port-dependent` or `endpoint-dependent`, or `unknown` when the
  probe addresses reached are too few to tell. A session without such requests gets the algorithm
  and no value: its page may have run no ICE gathering (`media.ice` is not in the SDK's default
  collection list), or run it and reached no probe, which the bundle does not tell apart. A session
  with requests and no connection lists the probe values alone. No rule reads it yet.

- **JA4H.** `ja4h` holds JA4H's sections a to c, `a_b_c`, as `ja4h-abc-v1`. They come from the
  method, the version, the header names and their order, whether there are cookies and a referer,
  and the cookie names, which the stored request head keeps exactly, so they are what any JA4H
  implementation computes. Section d hashes the cookie values, which the stored head holds
  replaced (_Credentials_ above), so it is not computed, and the value has three sections. It is
  computed from the full header list: a request head that the capture cut, or whose decoded fields
  were cut (`fieldsOmitted`), gives no value.

- **Which connection.** `values` holds each adapter's value from the first connection of the
  adapter's transport, in `network/connections.jsonl` order, that gives the adapter a value; an
  adapter without one is left out.
  - `ja4Quic` (algorithm `ja4-v1`, protocol `q`) takes QUIC connections. The other adapters take
    TCP connections; `ja4` is JA4 of TLS over TCP.
  - The capture server's adapters declare their transport, so recompute applies the same rule.
- **`derived/adapters.json`** is `{adapters, algorithms, derivedVersion, sessionId, suite}`.
  `adapters` holds the visitor report's client and model entries
  ([visitor report](visitor-report.md)), computed from this session's evidence alone, like every
  sealed document. A model therefore records the session's own observations, never a decision
  that links sessions.
- **Analysis documents** carry `sessionId`. The capture server seals the uploaded bytes unchanged
  once they pass its checks: canonical JSON, the bundle's `sessionId`, and one `suite` across them.
  New evidence leaves them out of the next seal until the analysis is redone
  ([server API](server-api.md#uploading-analysis)).

## Outputs outside the bundle

Some outputs depend on the dataset rather than on one bundle: a visitor's uniqueness among other
browsers, statistics, and links between sessions. They are never sealed. The capture server keeps
them in its index, apart from the bundle:

| Output                  | Contents                                                                           |
| ----------------------- | ---------------------------------------------------------------------------------- |
| `index/uniqueness.json` | The visitor report's `uniqueness` object, or `null`                                |
| `index/anomalies.json`  | The session's anomaly items for the operator view (`report-stats` `$defs/anomaly`) |
| Statistics              | `report-stats` documents, one per window, fingerprint and `minCount`               |

These outputs are not bundle files:

- they are not listed in `files`;
- they are outside the Merkle root and the signature;
- exports do not include them.

The per-session outputs go with the session's data, or when its analysis goes stale. Statistics
follow their own retention.

## Lossless formats

| Data                  | Media type                                 | Notes                                                                                                                                                                                           |
| --------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Canvas readback       | `image/png`                                | `toDataURL` bytes as returned by the browser                                                                                                                                                    |
| Canvas pixels         | `application/vnd.nunchi.rgba8`             | RGBA8, row-major, width and height in the raw record; rows in the order the API returned them: `getImageData` top row first, WebGL `readPixels` bottom row first (`rowOrder` in the raw record) |
| Audio samples         | `application/vnd.nunchi.pcm-f32le`         | float32 little-endian, one blob per channel, listed in channel order by the raw record; rate and channels in the registry `params`; WAV is an export format only                                |
| Float arrays          | `application/vnd.nunchi.f32le`             | float32 little-endian values that are not samples (FFT bins, analyser time-domain data); length in the raw record; bundle extension `.f32`                                                      |
| Event streams         | `application/vnd.nunchi.events-f64le`      | float64 little-endian, row-major; columns in the raw record (`columns`, `rows`); bundle extension `.f64`                                                                                        |
| Packets               | `application/vnd.tcpdump.pcap` / pcapng    | SYN and, where enabled, handshake packets                                                                                                                                                       |
| TLS ClientHello       | `application/octet-stream`                 | handshake message with records reassembled                                                                                                                                                      |
| Structured raw values | `application/x-ndjson`, `application/json` | canonical JSON (below): numbers in shortest round-trip form                                                                                                                                     |

## Canonical JSON

Every JSON document and every JSON Lines record in a bundle uses one canonical serialisation, so
that equal values give equal bytes and equal digests in every language: `manifest.json`,
`client/signals.jsonl`, `client/payloads/*.json`, every `network/*.jsonl` (server-side records and
observation logs) and every file under `derived/`.

- The form is RFC 8785 (JSON Canonicalization Scheme): object members sorted by the UTF-16 code
  units of their names, no insignificant whitespace, numbers as ECMAScript `Number#toString` writes
  them (the shortest round trip: `1`, `0.1`, `1e-7`, `1e+21`; `-0` becomes `0`), and strings as
  `JSON.stringify` escapes them: `\"`, `\\` and the short escapes `\b`, `\f`, `\n`, `\r`, `\t`;
  other control characters as `\u` with four lowercase hex digits; every other character as
  literal UTF-8. It is the form `envDigest` is computed over ([dedup](dedup.md)). Non-finite
  numbers have no JSON form; they travel as tagged objects or in blobs
  ([collect payload](collect-payload.md#number-and-binary-encoding)).
- A writer emits the members itself, in sorted order. Serialising an ECMAScript object whose keys
  were inserted in sorted order is not canonical: ECMAScript enumerates array-index names (`"9"`,
  `"10"`) first, in numeric order, whatever the insertion order, where the canonical order is
  `"10"`, `"9"`. The shared vectors below include such names.
- Bundle JSON is I-JSON (RFC 7493), which RFC 8785 builds on: strings and member names are valid
  Unicode. Unpaired surrogates (`\ud800` without its low half) and invalid UTF-8 have no canonical
  form; writers refuse them instead of rewriting them, and ingest rejects such payloads (see
  [collect payload](collect-payload.md#number-and-binary-encoding)). Values the server takes from
  wire bytes that are not valid UTF-8, such as HTTP header values, have each invalid byte replaced by
  U+FFFD in their record; the exact bytes stay in the capture files under `network/`.
- No object repeats a member name. The canonical form never does, so no JSON file of a bundle
  does, and a reader refuses one that has a repeated name. A `/collect` body may repeat one: the
  last counts, and it is the one that the stored envelope holds
  ([collect payload](collect-payload.md#number-and-binary-encoding)).
- Large integers mean the nearest double, as in `JSON.parse`: `123456789012345680000` is how
  ECMAScript writes the double closest to 123456789012345678901, and it stays that way.
- A JSON file is the canonical text followed by one line feed. A JSON Lines file holds one
  canonical record per line, each followed by a line feed.
- Limits apply to this form. Each file listed above nests arrays and objects at most 64 levels
  deep and holds at most 64 MiB; readers treat a file past either limit as malformed
  ([limits on bundle files](#limits-on-bundle-files)). The
  [payload limits](collect-payload.md#limits) count a payload at the size of its canonical text
  when that is larger than its decompressed body, because the canonical text is what ingest
  stores.
- "Exactly as received" preserves values, not bytes: ingest keeps every member and every value the
  client sent (of a repeated name, the last), numbers with their exact IEEE-754 value, but not the
  client's whitespace, member order or escaping.
- Shared test vectors: [`schemas/examples/canonical-json.vectors.json`](../../schemas/examples/canonical-json.vectors.json),
  checked by `pnpm registry:validate` and by the Go and Python implementations. A vector gives
  either an `input` value or a `json` text to parse first, and the expected `canonical` text;
  `invalid` lists JSON texts every implementation must refuse.

## Limits on bundle files

These limits apply to the JSON and JSON Lines files that the bundle's writers produce:
`manifest.json`, every such file under `client/` and `network/` (records, stored payloads,
connections and probe observations), and every file under `derived/`. Client blobs are not among
them (see below). Each of these files:

- nests arrays and objects at most **64** levels deep (`[]` is one level), and
- is at most **64 MiB**.

Readers treat a file that breaks either limit as malformed, and they accept every file within both:
a reader sets no tighter limit of its own, on elements, string length or anything else. Writers
keep within them as follows:

- **Client files.** A payload nests at most 56 levels, and a session's payload bodies together
  hold at most 16 MiB, counted as the [collect payload limits](collect-payload.md#limits) count
  them. The files that ingest writes from them stay within both limits.
- **Network files.** The capture server bounds what it stores for each observation, for each
  connection and, counted in bytes over the session's whole lifetime, for each session. A session
  kept for 30 days after an opt-in gains no room from that. So no network file passes either
  limit, however long probes keep arriving, and neither does `derived/network.json`, which the
  capture server computes from them.
- **Documents that embed values from records.** This covers the analysis pipeline's derived files
  and the visitor report built from them. A value from a record is a raw value, a member of one,
  or a copy built from one, such as a normalized string. Such a document places it at most 7
  levels deeper than it sits in its payload or, for a network value, in its network record, which
  the capture server keeps within 56 levels. How much of the value it holds depends on where it
  goes:
  - Where the document's schema allows the digest form, the document embeds the value in full when
    the value's canonical form is at most 4 KiB, and otherwise puts `{"$digest": …, "bytes": n}` in
    its place: `bytes` is the size of that canonical form and `$digest` the lowercase hex of its
    SHA-256. The digest form is one level deep, so the document stays within 64 levels either way.
    The member name `$digest` is reserved for it: a value that holds an object with a `$digest`
    member, at any depth, is put in digest form whatever its size, so every such object in these
    documents is a digest.
  - Rule `params` and an adapter gap's `field` and `detail` are display text, and their schemas
    allow only strings, numbers, booleans and null, or arrays of them. There a string longer than
    256 characters, or than the field's `maxLength` when that is smaller, is cut to that many
    characters, the last of which is `…` (U+2026), and an array keeps its first 64 items.
    Characters are Unicode code points, as JSON Schema's `maxLength` counts them.
  - Adapter entries, in `derived/adapters.json` as in the report, follow the
    [visitor report's component rule](visitor-report.md#components) instead: a component whose
    canonical JSON is over 256 bytes is replaced by the report's own digest. An adapter treats a
    raw value that holds an object with a `$digest` member as malformed for its field, as it treats
    an unknown `$js` tag, so no component passes for a digest.
  - Identifiers and single copies are written whole: each adapter entry's `value`, the identifier
    it computed (an Akamai fingerprint, for one), and the visitor report's browser and network
    layers, which show each value they take from the records once. The collect limits and the
    network-file limits bound them.

  The full value stays in the client or network records.
- **One analysis.** The analysis pipeline hands its derived files for a session, and the index
  entries sent with them, to the capture server together. They total at most 32 MiB, and the
  capture server's derived upload accepts any analysis within that. Since large values are
  digested or cut, an analysis grows with the number of signals, rules and adapters, not with the
  size of the values a client sends. A suite keeps within 32 MiB for every session the collect
  limits allow.
- **Test vectors.** The cross-component vectors include a payload exactly 56 levels deep whose
  deepest value is one that rules cite and adapters copy, and a session at the collect limits whose
  cited values are as large as those limits allow. Every document built from them, and the visitor
  report, stay within the limits here, and the capture server's derived upload accepts them.

Client blobs (`client/blobs/*`) are opaque bytes whatever their media type. Readers must not
require a blob to be valid JSON or bound its nesting; they check only its digest and size.

## Manifest

| Field                                    | Meaning                                                                                                                                                  |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bundleVersion`                          | Format version (1).                                                                                                                                      |
| `sessionId`, `createdAt`, `consentLevel` | Session identity, creation time and the highest consented tier of its payloads.                                                                          |
| `origin`                                 | `visitor` (real traffic, personal data), `lab` (operator-controlled devices) or `synthetic`.                                                             |
| `sdk`, `server`                          | Version and build hash of the producing builds.                                                                                                          |
| `registryVersion`, `collectors`          | Registry version and the version of every collector that contributed.                                                                                    |
| `algorithms`                             | Union of the derived documents' `algorithms` maps, plus `suite`: the analysis suite (`derive-v<N>`) that produced `derived/`.                            |
| `env`                                    | Environment spec (`schemas/env-spec.schema.json`); lab and synthetic bundles only.                                                                       |
| `segments`                               | Payloads ingested into the bundle, one per `payloadId`: `mode`, `planId`, `receivedAt`, `attempt`.                                                       |
| `retainUntil`                            | Raw files may be deleted after this time. Required for `visitor` bundles.                                                                                |
| `grantedPermissions`                     | Permissions granted through the consent UI when the bundle was recorded.                                                                                 |
| `files`                                  | Every file except `manifest.json`: `path`, `sha256`, `mediaType`, `bytes`, `role`, and `occurrences` when identical content was observed more than once. |
| `missingBlobs`                           | Declared uploads that the bundle does not hold, sorted by `sha256` ([below](#missing-blobs)). Omitted when there are none.                               |
| `merkleRoot`                             | Merkle root over `files` and the manifest's other fields (below).                                                                                        |
| `signature`                              | Optional `{alg: "ed25519", keyId, value}`: `value` is the base64 Ed25519 signature over the 32 Merkle-root bytes (below).                                |

### Missing blobs

`missingBlobs` lists each blob that a payload declares with `encoding: upload` and that the bundle
does not hold, as `{sha256, bytes, mediaType, reason}` from the blob's first declaration. `reason`
is `not-received` when no upload arrived while the server took one, or `rejected` when the server
refused an upload of it (for its size or digest, or as too large) and none brought it later. An
entry is final once the upload window of every payload that declares the blob has ended
([server API](server-api.md#blob-uploads)).

## Merkle root

1. The leaves are one per entry of `files` and one metadata leaf, sorted by path (byte-wise UTF-8
   order).
2. Leaf hash: `SHA-256(0x00 || UTF-8(path) || 0x00 || digest)`. For a file, `digest` is the 32-byte
   SHA-256 of its contents.
3. The metadata leaf has the path `manifest.json`, which no file can have. Its `digest` is the
   SHA-256 of the canonical JSON of the manifest without `merkleRoot` and `signature`. It binds
   everything else the manifest states to the root, so a signature over the root authenticates the
   whole manifest:
   - `sessionId`, `createdAt` and `origin`;
   - consent and `retainUntil`;
   - `segments`, `collectors`, `algorithms` and `missingBlobs`;
   - each file's `role` and `mediaType`.
4. Parent hash: `SHA-256(0x01 || left || right)`. Build the tree level by level; when a level has
   an odd number of nodes, the last node is promoted unchanged to the next level.
5. `merkleRoot` is the lowercase hex of the final node.

`signature.keyId` names the signing key: the first 16 lowercase hex characters of the SHA-256 of
the raw 32-byte Ed25519 public key. A verifier that holds several keys, across a key rotation for
example, uses the one whose id matches, and reports a bundle signed by a key it does not hold.

The domain-separation prefixes prevent leaf and node hashes from colliding. The root lets an
operator prove that a single file (for example the ClientHello bytes in a fraud dispute) belongs to
an unmodified bundle without disclosing the others or the manifest: the proof carries the metadata
leaf's hash, not the metadata.

## Recompute, replay, regenerate

- **Recompute**: every file under `derived/` is a pure function of the raw files and the versions in
  `algorithms`. Recompute runs the network adapters (`derived/network.json`) first, then the
  recorded analysis suite. Tools must be able to rebuild every file byte for byte; a mismatch is a
  bug.
- **Replay** reproduces server-side results without a live client:
  - The payload envelopes and the client blobs, sent through ingest in replay mode, rebuild the
    client part byte for byte: the `client/` files, `segments` and `missingBlobs`
    ([replay mode](server-api.md#replay-mode)).
  - The replaying connection is not evidence and adds no network file.
  - The network captures and observation files are fed back through the capture parsers instead.
    They reproduce `derived/network.json` and the `network/signals.jsonl` records, except:
    - the payload nonces in `storage.session-correlation`, which only the payload envelopes hold:
      that record needs both halves;
    - `resolverNetworks` and `sources` in `net.dns.resolver`, which the capture server looks up in
      its IP databases when it seals the bundle: no network file holds them.
    - `cssBits`, which needs the CSS probe catalog that the capture server served: the bundle
      names its catalog and version but does not hold it.
- **Regenerate**: for `repro: emulator` signals, a pinned environment from `repro/envs/` must
  produce identical raw values; the bundle diff tool reports any signal that changed.

## Deduplication

- Ingest appends one segment per accepted payload; a repeated `(sid, payloadId)` never creates a
  second segment, and `delta` or `heartbeat` payloads extend the session's existing bundle. Each
  accepted payload also leaves its envelope (below).
- Within a bundle, identical content observed several times (the same ClientHello on several
  connections) is one file with `occurrences`; distinct contents of one capture kind are numbered
  files (`network/tls-clienthello-2.bin`), and `network/connections.jsonl` says which connection
  had which.
- The server's store keeps every blob once, keyed by SHA-256, across bundles. An exported bundle
  copies the referenced content in and stays self-contained.

See [duplicate-collection prevention](dedup.md).

## Client files

Every bundle with a segment lists `client/signals.jsonl`. The file is empty (0 bytes) when no
payload carries a record, as when all of them are heartbeats.

A client blob is one file, `client/blobs/<sha256>.<ext>`, even when several payloads declare it. Its
first declaration, in segment order and then in the order of the payload's `blobs`, gives the file
its media type, and the media type gives `<ext>`:

| Media type                                                         | `<ext>` |
| ------------------------------------------------------------------ | ------- |
| `image/png`                                                        | `png`   |
| `application/vnd.nunchi.rgba8`                                     | `rgba`  |
| `application/vnd.nunchi.pcm-f32le`, `application/vnd.nunchi.f32le` | `f32`   |
| `application/vnd.nunchi.events-f64le`                              | `f64`   |
| `audio/wav`                                                        | `wav`   |
| `application/json`                                                 | `json`  |
| `application/x-ndjson`                                             | `jsonl` |
| `text/plain`                                                       | `txt`   |
| `application/sdp`                                                  | `sdp`   |
| any other                                                          | `bin`   |

A media type counts exactly as declared: with parameters (`text/plain;charset=utf-8`) or in other
letter case it is another one. Every writer of a bundle uses these names, because a replay compares
files by path.

## Payload envelopes

`client/payloads/<payloadId>.json` holds each accepted payload in canonical form: the whole
envelope, signals included, with only the inline `data` of `encoding: base64` blobs removed (their
content is stored once under `client/blobs/`). Role `client-raw`, media type `application/json`,
one file per segment. `client/signals.jsonl` stays the record stream of every segment, merged in
segment order.

The file name is the payload's `payloadId`, a UUID in its canonical form: 36 characters with
lowercase hexadecimal digits. The schemas accept no other spelling (upper case, `urn:uuid:`), so
ids that are equal as UUIDs are equal as strings, and two segments can never differ only in the
letter case of their file names.

The envelopes keep what the merged records alone lose: which segment a record came from and the
envelope fields `skipped` (the absence of a signal is never ambiguous), `envDigest`, `nonce`,
`planId`, `startedAt`, `finishedAt` and `page`. They let the client part of a bundle be replayed
segment by segment.

An envelope is never deeper or larger than the payload it stores: it nests at most 56 levels, as
a payload may, and it is no larger than the payload's canonical text, which the payload limits
count. The envelopes of one session hold at most 16 MiB together
([collect payload](collect-payload.md#limits)), so each stays within the
[limits on bundle files](#limits-on-bundle-files).

## Ingest replay mode

Sending a bundle's payload envelopes and client blobs through ingest again rebuilds the bundle's
**client part**: every file under `client/`, byte for byte, and the manifest's `segments` and
[`missingBlobs`](#missing-blobs). The capture server has a replay mode for this, for tests and lab
use only:

- It is off by default and enabled only by an explicit flag. It works on loopback listeners only:
  in replay mode the server refuses to start when asked to bind a non-loopback address.
- Replayed requests carry `X-Nunchi-Replay: 1`; a replayed payload also carries
  `X-Nunchi-Received-At`, the segment's original `receivedAt` (RFC 3339).
- Ingest accepts the stored `sid` and `nonce` (a replayed session has no server-issued nonce) and
  takes `receivedAt`, and `createdAt` for a new bundle, from `X-Nunchi-Received-At` instead of its
  clock.
- Retention counts from the replay, on the server's clock, not from `createdAt`: replaying an old
  bundle does not make it expire at once.
- Blobs are replayed with their payload. An inline blob travels in the envelope, its `data`
  restored from `client/blobs/`. A blob sent with `encoding: upload` is sent to the blob endpoint
  again, after the payload that references it and authorised by that payload's `sid` and `nonce`.
  A blob in `missingBlobs` has no content to send: a `not-received` one is left out, and for a
  `rejected` one the harness sends an upload that the server refuses
  ([server API](server-api.md#replay-mode)).
- The replaying connection is not evidence. Ingest does not bind the connection of a replayed
  request to the session, so nothing observed on it (its request head, addresses, IP lookup or
  round-trip samples) enters the bundle: the loopback client that replays is not the visitor.
- Idempotency is unchanged: a repeated `(sid, payloadId)` is answered with
  `200 {"status": "duplicate"}` and adds no segment.
- Limits are unchanged: a replayed payload is checked against the payload and session limits
  ([collect payload](collect-payload.md#limits)) like any other. It nests at most 56 levels and
  counts at its canonical size; the replay tools send each payload as canonical text, the form
  ingest stored it in.
- Bundles with `origin: synthetic` are never replayed: environment-emulator output stays in the
  offline pipeline, and the tools that send payloads refuse it
  ([ADR 0007](../adr/0007-environment-emulator.md)). Verify, check and recompute take it.

Envelope replay does not rebuild the rest of the bundle:

- `network/` files record the connections of the original session, which the envelopes do not
  carry. They are replayed through the capture parsers
  ([above](#recompute-replay-regenerate)); a replayed session has no network evidence of its own.
  Two records need more than those files: `storage.session-correlation` also takes the payload
  nonces from the envelopes, and `net.dns.resolver` takes `resolverNetworks` and `sources` from the
  IP databases at seal time.
- `derived/` files follow from both parts and are rebuilt by recompute.
- `createdAt` of the rebuilt bundle is its first segment's `receivedAt`, while the original session
  may have started earlier, and `retainUntil` counts from the replay. Neither is part of the
  comparison.

The replay tools in `repro/` send the envelopes and uploaded blobs of a bundle in segment order
this way and then compare the client part: the `files` entries under `client/` (path, digest, size
and media type), the `segments` and the `missingBlobs` of the rebuilt bundle must equal the
original's.

## Privacy

Visitor bundles contain personal data. They are encrypted at rest, retained for a bounded period
recorded in `retainUntil`, and access-logged.

- The retention is one hour for a visit by default, long enough for its report and a re-visit
  test, and 30 days once the visitor opts in to the research dataset.
- When it ends, the bundle and everything kept about the session are deleted
  ([server API](server-api.md#retention-and-deletion)).

Only `lab` and `synthetic` bundles may be used as public fixtures.
