# The analysis worker

`nunchi_analysis.worker` connects the capture server with this package. It takes each sealed
evidence bundle from the server's [admin API](../../docs/specs/server-api.md#admin-api), analyses it
with the latest suite and uploads the result, so that `GET /v1/report` gets its `verdicts`,
`adapters` and `uniqueness`. It also keeps the index of contributed sessions that uniqueness is
counted over, and uploads the operators' statistics once a day.

It uses the standard library only, and needs no configuration but the address of the server. A
[copy of the dataset in PostgreSQL](#copies-in-clickhouse-and-postgresql) needs `psycopg` (the
`postgres` extra).

## Running it

[Docker Compose](../../deploy/README.md) starts it with the capture server. To start it by hand,
start the capture server with an admin listener, then the worker:

```sh
nunchi-server -admin-listen 127.0.0.1:9443 …
uv run nunchi-analysis-worker --admin-url http://127.0.0.1:9443 --state-dir /var/lib/nunchi-analysis
```

`python -m nunchi_analysis.worker` is the same program. It works until SIGTERM or SIGINT, and then
ends within a few seconds. The exit status is 0, or 1 when it cannot go on (its index file fails, or
the server is gone: `--give-up-after`), or 2 for settings it does not start with.

In a container, in the network namespace of the server's container, which makes the admin listener's
loopback address its own:

```sh
docker build -t nunchi-analysis-worker analysis
docker run --network container:nunchi-server --read-only --cap-drop ALL \
  --security-opt no-new-privileges --memory 3g --restart unless-stopped \
  --tmpfs /tmp:size=512m,mode=1777 -v nunchi-analysis:/var/lib/nunchi-analysis \
  nunchi-analysis-worker --admin-url http://127.0.0.1:9443 --give-up-after 60 \
  --state-dir /var/lib/nunchi-analysis
```

The image runs as user 65532 and holds nothing but Python and this package. With `/tmp` in memory, no
bundle reaches a disk.

When the server's container is started again, it gets a new network namespace, and the worker's has no
server in it any more. With `--give-up-after` the worker ends then, and Docker starts it again, in the
new one. What counts is the time for which the worker has asked whether the server is there (below,
"no usable answer") and could not connect to it. Whatever comes of a connection is a sign of the server:
a refusal, a `429`, `502`, `503` or `504` with or without `Retry-After`, an answer that is late or broken
off, a TLS handshake that fails. Neither that time counts, nor the time of a server that answers the
pending list and fails at the rest. A server that starts answers `503` on its admin listener while it
waits for its store, so a worker that started before it does not end.

| Option                           | Meaning                                                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `--admin-url URL`                | The admin listener (or the environment variable `NUNCHI_ADMIN_URL`). Plain HTTP goes to `localhost` and loopback addresses only.           |
| `--token-file FILE`              | Holds the bearer token. It may come from the environment variable `NUNCHI_ADMIN_TOKEN` instead, and never from the command line.           |
| `--ca-file FILE`                 | The PEM CA certificates to trust instead of the system's. Certificates must be as RFC 5280 says: Python checks that since 3.13.          |
| `--client-cert`, `--client-key`  | PEM client certificate and key, for mutual TLS.                                                                                            |
| `--give-up-after SECONDS`        | Ends the worker when it could not connect to the server for so long, at least 60. Default: never.                                          |
| `--state-dir DIR`                | Keeps the dataset index across restarts. Without it the index is in memory, and a restart analyses every contributed bundle again.         |
| `--work-dir DIR`                 | Holds each bundle while it is analysed. Default: a private directory below the system's temporary directory.                               |
| `--jobs N`                       | Bundles analysed at once, besides one slow one. Default 2.                                                                                 |
| `--timeout SECONDS`              | The most time for one bundle. Default 60.                                                                                                  |
| `--memory-mib N`                 | The most memory (address space) for one bundle, on Linux. Default 2048; 0 for no limit.                                                    |
| `--max-bundle-mib N`             | The largest bundle that is analysed. Default 128.                                                                                          |
| `--dataset-label`, `--dataset-origin` | What reports call the dataset, and its origin: `opt-in` for a server with `-origin visitor`, else `lab` or `synthetic`.               |
| `--clickhouse-url-file FILE`     | Holds `http(s)://user:password@host:8123/database`: [a copy](#copies-in-clickhouse-and-postgresql) with signal values. Or `NUNCHI_CLICKHOUSE_URL`. |
| `--postgres-url-file FILE`       | Holds `postgresql://user:password@host/database?sslmode=verify-full`: a copy with visitors and anomalies. Or `NUNCHI_POSTGRES_URL`.       |
| `--log-level`                    | `debug`, `info` (default), `warning` or `error`.                                                                                           |

One worker serves one server. A second one for the same server would do the same work twice, and one
with the same `--state-dir` does not start.

## How it works

- **The pending list** is long-polled with its cursor, up to four times a second, so that a bundle is
  taken up as it is sealed: a report usually has its analysis within a second. An empty page starts
  the list over about once a minute, and so does a server that was away.
- **A bundle without a payload waits for one.** Every visit begins with such a bundle, since the
  server seals one at `POST /session`. An analysis of it would be shown until the next one, beside
  the values of the payload that comes seconds later, and the page would take it for its own. So the
  worker looks at it and leaves it alone for 15 minutes; new evidence ends that at once.
- **The order.** The pending list tags each session with the network that started it. A network is
  busy when more than 20 of its bundles came to the lane in the last 15 seconds, as long as a page
  waits; a visit brings two. The networks that are not busy stand alike: new evidence of a session
  that the worker has seen before goes first, then the session sealed last. The busy ones share 30
  turns in 15 seconds, as many as a network whose visitors come twice a second takes, and stand with
  the others until they had them. Past those they wait behind the others and take turns, the one whose last turn in the lane is longest ago first, and of one
  network, likewise; a look at a bundle without a payload is no turn. Sessions that were left alone
  and whose time is over come after all of these. A visitor waits 15 seconds at most, so in an overload the
  visits that nobody waits for any more are late instead of all of them, a flood of visits that
  never send a payload holds up none that does, and a network that opens all the sessions it may
  holds up its own. The worker keeps a tag in memory only: no document and no log has it. With a
  server that sends no tags, new evidence goes first, then the session sealed last. Contributed sessions that
  [the index](#the-dataset-index) does not know are measured when no visitor waits, and one for
  every eight visits when there is no end to those.
- **Two lanes.** The fast lane (`--jobs`) gives a bundle up after 6 seconds or 8 MiB and hands it to
  the slow lane, which takes one at a time, for up to `--timeout` and `--max-bundle-mib`. A session
  that was slow once stays there, whatever it adds.
- **Large bundles.** Visitors decide how much they upload. With each export the worker tells the server
  how much the lane takes, and the server refuses a larger bundle without reading it. One that is
  too large for the slow lane is therefore never exported, nor analysed. The report of such a visit
  has its `network` and `browser` layers, but `verdicts`, `adapters` and `uniqueness` stay what they
  were before it grew so large: `null` as a rule, which its page gives up waiting for after 15
  seconds. If it contributes, the dataset counts it for what it was then, too.
- **Bounds.** The worker remembers 20,000 sessions that wait in a lane and 50,000 that it leaves
  alone. Past that it forgets the oldest, which the pending list names again. One that was left
  alone is not looked at again before its time, even so.
- **One upload** holds all the parts, so that a report has every layer of an analysis or none.

| What happens                                          | What the worker does                                                                                               |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `404`                                                 | Lets the session go, in the index too.                                                                             |
| `409` on an upload                                    | Exports the bundle again, up to three times at once. The analysis is done again only if the inputs changed.        |
| A bundle that is malformed, or too large              | Leaves the bundle alone for six hours, or until new evidence changes its inputs.                                   |
| `400`, `413`, `422` on an upload                      | The same.                                                                                                          |
| A timeout, too much memory                            | Tries the slow lane; after that, leaves the bundle alone for 10 minutes, then 20, 40 and so on.                    |
| Any other refusal of an upload (`500`)                | Leaves the bundle alone for 10 minutes, then 20, 40 and so on.                                                     |
| Any other `5xx` on an export                          | Exports nothing for a while, up to ten seconds; after some tries, leaves that bundle alone for 10 minutes.         |
| `429`, `502`, `503`, `504`, no usable answer          | Asks for nothing but the pending list, at its `Retry-After` or ever more seldom (0.5 to 10 s), until it answers.   |
| The server goes away three times with the same bundle | Leaves the bundle alone for 10 minutes: it may be what the server falls over.                                      |
| `401`, `403`, `421`, any other refusal of a list      | Says so in the log and tries again every 30 seconds; while it asks for nothing but the list, as above.             |
| `400`, `413`, `422` on one of the statistics          | Does without it, until there are new ones. The others are sent.                                                    |
| Any other refusal of one of the statistics            | Says so in the log and tries again a minute later. The others are sent.                                            |
| The work directory takes no more (a full disk)        | Says so in the log and tries again soon; after three tries, leaves that bundle alone for 10 minutes, then 20, 40 … |
| `410` on the feed (or a cursor that is refused)       | Forgets the whole index and builds it anew from the feed's start.                                                  |

## Bundles are untrusted

Clients decide most of what a bundle holds.

- The tar is read as a stream by `bundletar.unpack`, which writes the files itself: only those that
  analysis reads, under names of its own patterns. Anything but a plain file that the manifest lists
  once, with the size and SHA-256 it lists, is refused, and so is a manifest whose digest is not the
  one the server named or whose Merkle root is not its own. The number of files and their bytes are
  bounded before they are read. The signature is not checked, since the standard library has no
  Ed25519.
- The unpacking and the analysis run in a child process, which is killed when a bundle takes too
  long. On Linux its address space is limited, too, and it is the first process that a container out
  of memory loses. A child never gets the token.
- A bundle lies in a private directory while it is analysed (`nunchi-run-` and 16 hex digits, in
  `--work-dir`). The directory of a worker that was killed, or could not remove it, is removed by the
  next one, which says so in the log. It knows it by its lock, or by its name when nothing in it was
  changed for an hour; it removes nothing else that is there. A worker touches its directory and its
  lock every ten minutes, and makes the directory again when somebody has removed it.
- The logs name a session by its public id when its bundle cannot be analysed (and at level `debug`).
  They never hold the token, a value from a bundle or a visitor id; exceptions are logged by type and
  place, since a message may quote a value.

## The dataset index

The index follows the [bundle feed](../../docs/specs/server-api.md#bundle-feed), which it asks for five
seconds after the last answer, and holds contributed sessions only. For each it keeps:

- its session id and manifest digest, when it was observed and when its retention ends, its OS family,
  whether a payload covered the whole browser and whether it was automation;
- a keyed digest of its first-party ids, whose key is drawn with the index;
- 16-byte digests: the identifier layers, what each signal put into them, and the L1 hashes of the
  signals, but for [those of a visit](#signals-that-are-left-out);
- whether each rule hit, passed or was skipped.

The newest bundle of a session counts, and with it the retention and the origin in its manifest: a
visitor who comes back and opts in changes nothing but those.

It forgets:

- a session that is withdrawn or deleted, with the feed item that says so;
- a session whose retention ended five minutes ago, should the feed not say it;
- everything, when the feed's cursor expired.

The file is written with SQLite's `secure_delete`, so what is forgotten is overwritten.

After a start, and after the feed could not be read for a while, nobody is compared with the index, and
no statistics are uploaded, before it is whole:

- the worker has read the feed to its end, so a session that left meanwhile counts for nothing;
- every contributed session that the feed had named by then was measured, or could not be. Figures of a
  part of the dataset would be wrong. What is contributed later does not hold this up. A session is
  given up when its bundle is gone or cannot be analysed, or after a few times that the server fails
  with it, or the work directory has no room for it, while other bundles fare better: most of them find
  room. The first time a bundle finds no room never counts. When the others do not fare better, that may
  be anybody's fault: the index waits until the work directory has room, however long it stays nearly
  full, and for exports that all fail until the session was tried in vain three times in half an hour or
  more. Nor does it give up more sessions for want of room than it measured, also across restarts, so
  that it is never whole with next to nothing in it: when only bundles too big for the work directory
  are left, it waits for room, uploads no statistics meanwhile, and the log says that it cannot measure
  them for want of room. While the server is away, none is tried. What is given up is tried again all
  the same, after 11 minutes, 22 and so on up to six hours, and at each start of the worker, but after
  the others. Of the sessions that are handed to the slow lane, the index waits for 20.

With `--state-dir`, that takes seconds. Without it, or after an update that changes what is kept of a
session, each contributed bundle is analysed again: several in a second, with two jobs.

### Copies in ClickHouse and PostgreSQL

With `--clickhouse-url-file` or `--postgres-url-file` (or their environment variables, which the worker
takes out of its environment like the token) the worker copies the index to those databases, for SQL
over the dataset ([ADR 0009](../../docs/adr/0009-analytical-storage.md)). Neither is needed to run
Nunchi, and the statistics and uniqueness are still computed from the index.

| Database   | Tables            | One row per                         | Holds                                                                                          |
| ---------- | ----------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------- |
| ClickHouse | `nunchi_sessions` | contributed session                 | when it was observed, the day, OS family, whole browser, automation, the identifier layers, rule statuses |
| ClickHouse | `nunchi_signals`  | contributed session and signal      | the L1 hash (`NULL` when the collector failed) and `value`: the normalized fields that the hash covers, as canonical JSON |
| PostgreSQL | `nunchi_session`  | contributed session                 | its manifest digest, when it was observed, OS family, whole browser, automation, layers, rule statuses, retention |
| PostgreSQL | `nunchi_visitor`  | session and first-party id          | the index's keyed digest of the id: two sessions of one browser, and nothing more              |
| PostgreSQL | `nunchi_anomaly`  | anomaly item                        | what `GET /v1/anomalies` lists of the session                                                  |

`value` is what lets SQL count the values of a signal, not only its digests. It is the visitor's own
data: the languages, the fonts, the GPU, the headers their browser sent. It is kept only of the signals
that [the index records](#signals-that-are-left-out), never of those of a visit or a visitor
(addresses, round trips, behaviour, storage), and a value of more than 64 KiB is kept as its digest
(`{"$digest": …, "bytes": …}`). PostgreSQL gets no signal value: what its anomaly items hold of the
session is what `GET /v1/anomalies` shows, with addresses as their /24 or /48.

The databases hold what the index holds, no more. What the index forgets, they are told to forget
before anything else they are told: a withdrawal or a deletion as soon as the worker reads its feed
item, normally within seconds, a session whose retention ended a few minutes later, everything when the
feed's cursor expired. While the worker is stopped, nothing is deleted: ClickHouse drops a row by
itself a day after its retention ended (`TTL`), and PostgreSQL keeps it until the worker runs again.

What a deletion leaves on a database's disk:

| Database   | After the deletion                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------ |
| ClickHouse | The parts that held the session are written anew before the deletion counts as done (`ALTER TABLE … DELETE`, `mutations_sync = 2`), and the parts they replace are removed ten seconds later (`old_parts_lifetime = 10`, instead of eight minutes). A session that ClickHouse holds already when it is put in, because it was measured again, put in half way before, or contributed again before its withdrawal reached ClickHouse, is replaced the same way, never by a lightweight `DELETE`, whose rows a later mutation would leave in place. |
| ClickHouse | No session id is in the text of a query: the worker puts the sessions into a table first (`nunchi_marked`, `nunchi_retained`) and the query names it, and its queries are not logged (`log_queries = 0`). So the query log, the text log and the record of mutations name no session. Queries of your own that name one are logged as usual. |
| PostgreSQL | `DELETE` leaves the rows in the table files, and `VACUUM` does not overwrite them. The worker writes the three tables anew (`VACUUM FULL`) after a deletion: at once, or within a minute when it did less than a minute before, or, should it stop meanwhile, as soon as it starts again. That locks them while it runs, some 0.7 seconds for 100 000 sessions; a query of yours that holds a table for more than five seconds puts it off by 30 seconds, with a warning in the log. |
| Both       | Files that were removed stay on the disk until the file system uses their room. The WAL, replicas and backups are yours to bound, as Redis's append-only file is. |

We checked this with ClickHouse 25.8 and PostgreSQL 18: half a minute after a deletion, no file of
ClickHouse held the session's id or value, and no table file of PostgreSQL held it; the WAL did.

What a database is to be told waits in the index file, written with the change of the index itself, so
a database that is away, or a restart, loses nothing; up to 20 000 sessions wait to be put in (a later
one is put in when it is measured again), and every deletion waits. A session that waits to be put into
ClickHouse is there with its values; what the index forgets of it is overwritten there, too. While nothing waits, the worker
compares what each database holds with the index once the index is whole, and then hourly, and takes
out what the index does not hold: after a restart with another `--state-dir`, say. A database that is
no longer named is told nothing more.

Plain HTTP to ClickHouse, and a PostgreSQL URL without `sslmode`, are warned of: the values go
unencrypted. The image holds no `psycopg`: build it with `--build-arg POSTGRES=1` for PostgreSQL, which
installs the wheels that `analysis/docker/postgres.txt` names by their hashes. `psycopg` is LGPL-3.0
and comes with its own libpq (PostgreSQL License) and OpenSSL (Apache-2.0); an image built so carries
them, and whoever passes it on passes on their licenses.

### Signals that are left out

The index leaves out the signals that are about a visit or a visitor instead of a browser. They would
make browsers look unique that are not:

- those that the registry calls volatile (`stability: V`), and those of storage;
- those in `PER_VISIT` (`worker/result.py`). The registry has them as stable, but what the latest
  suite hashes of them depends on the visit:

| Signal             | What is of the visit                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `audio.live.fft`   | The time until the audio device asked for samples, the sample of the tone taken then, and whether it came in time. |
| `css.nojs-probes`  | Which of the CSS probes' loads came before the payload: the server takes none after it.                            |
| `hw.pointer`       | How often the pointer moved, the pressures and sizes of its contacts, and the times between.                       |
| `net.dns.resolver` | Whether a lookup of the resolver probe came. The suite hashes nothing that it says.                                |
| `net.http3.quic`   | Whether the browser came over HTTP/3, too. The suite hashes nothing that the connection says.                      |

What a normalizer could leave of `audio.live.fft` and `hw.pointer` is recorded already, in
`audio.live.props` and `env.hardware`, so they keep the generic normalizer.

Until `derive-v3`, the list also held `engine.timers`, `env.api-surface`, `env.storage`,
`hw.device-list`, `hw.generic-sensors`, `hw.motion-sensors` and `media.sdp`: a count, a time, a
sample or a random value of the visit, or of the visitor, is among their values (the time at which
the page began to load, the bytes the site has stored, the random ids of devices and of each offer
of a connection, sensor readings), or, for `env.api-surface`, the order in which Firefox lists its
interfaces. `derive-v3` has normalizers that leave these out
([derivations](derivations.md#suite-derive-v3), issue #84), so they are recorded again.

The list comes from reading and from experiments. Every collector that the SDK has, whatever its tier,
and every probe of the capture server was read for such values; a test fails when a signal comes that
nobody has looked at. Then the L1 hashes of many visits of one browser were compared: 16 visits to the capture server with each of Playwright's
Chromium, Firefox and WebKit, in fresh contexts and in one profile that came back; and 8 of a Chromium
that plays a phone, at the highest tier and with every permission, with other gestures each time,
which sent every signal of the SDK; and five to a server with TLS and its CSS and STUN probes, with each
of the three. What else differed, or was found, is of the browser, or comes
back, and is recorded:

- Firefox changes the images of `render.canvas2d` and `render.webgl-image`, and with them its `browserFP`,
  for each private session and each restart. That is how it protects itself from fingerprinting.
- Fonts that load late (`render.fonts` of Firefox) and a cipher that Firefox draws for each
  connection (`net.tls.clienthello`, one of two) vary from visit to visit. They make a browser look
  rarer than it is, until a suite has normalizers for them. So did the order in which Chromium lists
  its features (`render.webgpu`, one of two), until `derive-v3` sorted them.
- The year and the current offset of the time zone (`env.intl`, `engine.context-consistency`) stay the
  same for months.

### Uniqueness

`index/uniqueness.json` compares the visitor's `browserFP` with the browser instances of its OS family
that were observed in the 30 UTC days that end today ([metrics](metrics.md#visitor-uniqueness-visitor-uniqueness-v1)).
It is `null`

- when fewer than ten other browser instances are there to compare with: the report is public, and
  against fewer, the figures would tell the visitor what the others are;
- when the session has no `full` payload, or no browser fingerprint;
- while the index is not whole, after a start (the worker waits three seconds for the feed). A session
  that was analysed meanwhile keeps its `null` until it has new evidence.

Sessions whose `bot` verdict is `detected` count as automation, so no visitor is compared with them.
The figures are computed when a session is analysed; they do not follow the dataset afterwards.

### Statistics

When a UTC day is over, and after each start, the worker uploads the statistics of the 30 days that end
with the last complete day, for each identifier layer, with the k-anonymity threshold of ten
([demo API](../../docs/specs/demo-api.md#get-v1stats)). When a session that they count leaves before its
retention ends, they are computed and uploaded again, within about a minute. When a session of these
days is measured that they lack, such as one from just before midnight, that takes up to ten minutes.

- `topValues[].label` is the first 12 hex digits of the value's L1 hash (`stats-label-v1`): the index
  holds no raw value for a readable label.
- A contributed session is kept for 30 days from its start, so the first day of the window is already
  being deleted when the window is complete. The statistics are computed right after midnight UTC for
  that reason, and those of a later start miss more of that day.

## What it does not do

- It does not check the signature of a bundle (see above).
- It cannot tell a visitor from somebody who sends a flood: they share the `--jobs`, and ordinary
  payloads suffice. One takes a job about 0.2 seconds, and one network may open 600 sessions a minute,
  which is all that two jobs can do. Such a network is busy ([the order](#how-it-works)), so it
  holds up its own sessions, and the visitors who share its /24 or /48 with them; so do many such
  networks at once. A flood from many networks that each send no more than a visitor does is as
  many visitors: the more there are, the more of the others get no analysis while their page waits
  for it, as without the networks. In such a flood, a network whose people visit more often than
  twice a second, such as a mobile carrier's, takes more turns than the busy ones share, and its
  visitors past those wait behind the others: they are later than without the networks. So are
  those of a network that visits more often than every second while another one floods, since the
  busy ones share the turns. They get it later, and nothing is lost.
  More `--jobs` help, if there are processors for them. The server's limit of 1 GiB an hour for a
  network ends the flood of one after some minutes.
- The order is as good as the tags. A server that starts again gives every network a new tag, and
  so do two server processes on one backend: a network that floods is busy under each of its tags,
  and its sessions take two turns until the older ones are analysed.
- Statistics of earlier windows, which the server goes on keeping, still count a session that left
  after they were computed. They hold aggregates of at least ten browsers only, and the sessions they
  were computed from are gone, so they cannot be computed again.
