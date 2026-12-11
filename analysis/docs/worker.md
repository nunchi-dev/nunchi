# The analysis worker

`nunchi_analysis.worker` connects the capture server with this package. It takes each sealed
evidence bundle from the server's [admin API](../../docs/specs/server-api.md#admin-api), analyses it
with the latest suite and uploads the result, so that `GET /v1/report` gets its `verdicts`,
`adapters` and `uniqueness`. It also keeps the index of contributed sessions that uniqueness is
counted over, and uploads the operators' statistics once a day.

It uses the standard library only, and needs no configuration but the address of the server.

## Running it

Start the capture server with an admin listener, then the worker:

```sh
nunchi-server -admin-listen 127.0.0.1:9443 …
uv run nunchi-analysis-worker --admin-url http://127.0.0.1:9443 --state-dir /var/lib/nunchi-analysis
```

`python -m nunchi_analysis.worker` is the same program. It works until SIGTERM or SIGINT, and then
ends within a few seconds. The exit status is 0, or 1 when it cannot go on (its index file fails), or
2 for settings it does not start with.

In a container, in the network namespace of the server's container, which makes the admin listener's
loopback address its own:

```sh
docker build -t nunchi-analysis-worker analysis
docker run --network container:nunchi-server --read-only --cap-drop ALL \
  --security-opt no-new-privileges --memory 3g \
  --tmpfs /tmp:size=512m,mode=1777 -v nunchi-analysis:/var/lib/nunchi-analysis \
  nunchi-analysis-worker --admin-url http://127.0.0.1:9443 --state-dir /var/lib/nunchi-analysis
```

The image runs as user 65532 and holds nothing but Python and this package. With `/tmp` in memory, no
bundle reaches a disk.

| Option                           | Meaning                                                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `--admin-url URL`                | The admin listener (or the environment variable `NUNCHI_ADMIN_URL`). Plain HTTP goes to `localhost` and loopback addresses only.           |
| `--token-file FILE`              | Holds the bearer token. It may come from the environment variable `NUNCHI_ADMIN_TOKEN` instead, and never from the command line.           |
| `--ca-file FILE`                 | The PEM CA certificates to trust instead of the system's. Certificates must be as RFC 5280 says: Python checks that since 3.13.          |
| `--client-cert`, `--client-key`  | PEM client certificate and key, for mutual TLS.                                                                                            |
| `--state-dir DIR`                | Keeps the dataset index across restarts. Without it the index is in memory, and a restart analyses every contributed bundle again.         |
| `--work-dir DIR`                 | Holds each bundle while it is analysed. Default: a private directory below the system's temporary directory.                               |
| `--jobs N`                       | Bundles analysed at once, besides one slow one. Default 2.                                                                                 |
| `--timeout SECONDS`              | The most time for one bundle. Default 60.                                                                                                  |
| `--memory-mib N`                 | The most memory (address space) for one bundle, on Linux. Default 2048; 0 for no limit.                                                    |
| `--max-bundle-mib N`             | The largest bundle that is analysed. Default 128.                                                                                          |
| `--dataset-label`, `--dataset-origin` | What reports call the dataset, and its origin: `opt-in` for a server with `-origin visitor`, else `lab` or `synthetic`.               |
| `--log-level`                    | `debug`, `info` (default), `warning` or `error`.                                                                                           |

One worker serves one server. A second one for the same server would do the same work twice, and one
with the same `--state-dir` does not start.

## How it works

- **The pending list** is long-polled with its cursor, so that a bundle is taken up as it is sealed: a
  report usually has its analysis within half a second. An empty page starts the list over about once
  a minute, and so does a server that was away.
- **A bundle without a payload waits for one.** Every visit begins with such a bundle, since the
  server seals one at `POST /session`. An analysis of it would be shown until the next one, beside
  the values of the payload that comes seconds later, and the page would take it for its own. So the
  worker looks at it and leaves it alone for 15 minutes; new evidence ends that at once.
- **The order.** New evidence of a session that the worker has seen before goes first, then new
  sessions, then those that were left alone and whose time is over; among each other, the one sealed
  last. A visitor waits 15 seconds at most, so in an overload the visits that nobody waits for any
  more are late instead of all of them, and a flood of visits that never send a payload holds up
  none that does.
- **Two lanes.** The fast lane (`--jobs`) gives a bundle up after 6 seconds or 8 MiB and hands it to
  the slow lane, which takes one at a time, for up to `--timeout` and `--max-bundle-mib`. A session
  that was slow once stays there, whatever it adds.
- **Bounds.** The worker remembers 20,000 sessions that wait in a lane and 50,000 that it leaves
  alone. Past that it forgets the oldest, which the pending list names again. One that was left
  alone is not looked at again before its time, even so.
- **One upload** holds all the parts, so that a report has every layer of an analysis or none.

| What happens                                           | What the worker does                                                                                                  |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `404`                                                  | Lets the session go, in the index too.                                                                                |
| `409` on an upload                                     | Exports the bundle again, up to three times at once. The analysis is done again only if the inputs changed.           |
| `400`, `413`, `422` on an upload, a malformed bundle   | Leaves the bundle alone for six hours, or until new evidence changes its inputs.                                      |
| A timeout, too much memory                             | Tries the slow lane; after that, leaves the bundle alone for 10 minutes, then 20, 40 and so on.                       |
| `500`                                                  | Leaves the bundle alone for 10 minutes, then 20, 40 and so on.                                                        |
| `429`, `502`, `503`, `504`, no connection              | Leaves the server alone for its `Retry-After`, or for a time that doubles up to ten seconds.                          |
| The server goes away three times with the same bundle  | Leaves the bundle alone for 10 minutes: it may be what the server falls over.                                         |
| `401`, `403`, `421`, any other refusal of a list       | Says so in the log and tries again every 30 seconds.                                                                  |
| `410` on the feed (or a cursor that is refused)        | Forgets the whole index and builds it anew from the feed's start.                                                     |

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
- A bundle lies in a private directory while it is analysed. The directory of a worker that was
  killed is removed by the next one.
- The logs name a session by its public id when its bundle cannot be analysed (and at level `debug`).
  They never hold the token, a value from a bundle or a visitor id; exceptions are logged by type and
  place, since a message may quote a value.

## The dataset index

The index follows the [bundle feed](../../docs/specs/server-api.md#bundle-feed) and holds contributed
sessions only. For each it keeps:

- its session id and manifest digest, when it was observed and when its retention ends, its OS family,
  whether a payload covered the whole browser and whether it was automation;
- a keyed digest of its first-party ids, whose key is drawn with the index;
- 16-byte digests: the identifier layers, what each signal put into them, and the L1 hashes of the
  signals. Signals that are about a visit or a visitor are left out: those that the registry calls
  volatile (`stability: V`) and those of storage;
- whether each rule hit, passed or was skipped.

It forgets:

- a session that is withdrawn or deleted, with the feed item that says so;
- a session whose retention ended five minutes ago, should the feed not say it;
- everything, when the feed's cursor expired.

The file is written with SQLite's `secure_delete`, so what is forgotten is overwritten. Nobody is
compared with the index before the worker has read the feed to its end, so a session that left while
the worker was down counts for nothing either.

### Uniqueness

`index/uniqueness.json` compares the visitor's `browserFP` with the browser instances of its OS family
that were observed in the 30 UTC days that end today ([metrics](metrics.md#visitor-uniqueness-visitor-uniqueness-v1)).
It is `null`

- when fewer than ten other browser instances are there to compare with: the report is public, and
  against fewer, the figures would tell the visitor what the others are;
- when the session has no `full` payload, or no browser fingerprint;
- while the worker has not read the feed to its end, after a start (it waits three seconds for that).

Sessions whose `bot` verdict is `detected` count as automation, so no visitor is compared with them.
The figures are computed when a session is analysed; they do not follow the dataset afterwards.

### Statistics

When a UTC day is over, and after each start, the worker uploads the statistics of the 30 days that end
with the last complete day, for each identifier layer, with the k-anonymity threshold of ten
([demo API](../../docs/specs/demo-api.md#get-v1stats)). When a session leaves before its retention ends,
they are computed and uploaded again, within about a minute.

- `topValues[].label` is the first 12 hex digits of the value's L1 hash (`stats-label-v1`): the index
  holds no raw value for a readable label.
- A contributed session is kept for 30 days from its start, so the first day of the window is already
  being deleted when the window is complete. The statistics are computed right after midnight UTC for
  that reason, and those of a later start miss more of that day.

## What it does not do

- It does not check the signature of a bundle (see above).
- It cannot tell a visitor from somebody who sends many payloads that each take seconds to analyse:
  they share the `--jobs`. The server's rate limits bound how many one network can send.
- Statistics of earlier windows, which the server goes on keeping, still count a session that left
  after they were computed. They hold aggregates of at least ten browsers only, and the sessions they
  were computed from are gone, so they cannot be computed again.
