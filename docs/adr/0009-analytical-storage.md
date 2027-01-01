# ADR 0009: ClickHouse and PostgreSQL as optional mirrors of the dataset index

- Status: Accepted (option 2)
- Date: 2026-12-17, decided 2026-12-27

## Context

The plan (§6, §6.4) puts signals in ClickHouse and visitors, links, anomalies and consent in
PostgreSQL. What runs today keeps none of that in a database:

- Evidence bundles are content-addressed files; the capture server's correlation state is in Redis
  or in memory, and goes with the session's retention.
- The analysis worker's dataset index (`analysis/src/nunchi_analysis/worker/dataset.py`) follows the
  bundle feed and holds, per contributed session only, its id, manifest digest, observation time and
  system, and 16-byte digests of its fingerprints, signals and rule statuses. First-party ids are a
  keyed digest. It is an SQLite file with `secure_delete`, capped at 100 000 sessions, and it
  forgets a session with the feed item that withdraws or deletes it, or when its retention ends.
- Statistics are computed by the worker from that index and served by the capture server
  (`GET /v1/stats`); anomalies come from the sealed analyses.

The deletion promises ([server-api.md](../specs/server-api.md#retention-and-deletion)) bound how
long anything about a withdrawn or deleted visit survives. A database is a second place that must
keep them. In ClickHouse a delete is a mutation (or a lightweight delete that merges later); in
PostgreSQL a deleted row stays in the table file until vacuum, and in WAL and backups.
[ADR 0002](0002-raw-evidence-first.md) keeps the bundles as the source of truth, so a database is
derived data that can always be rebuilt from the feed.

## Options

1. **Mirror the dataset index, digests only.** The worker writes what its index already
   holds to ClickHouse (one row per session and signal: sid, day, system, signal id, value digest,
   rule statuses) and to PostgreSQL (visitors by keyed first-party digest, anomaly items of
   contributed sessions, contribution state). It follows the feed as the index does: contributed
   sessions only, a withdrawal or deletion deletes their rows (ClickHouse `DELETE` with
   `mutations_sync = 2`, PostgreSQL `DELETE` and a vacuum after each batch), a `410` cursor
   truncates and rebuilds. Off unless a URL is given. No raw value is stored that the index does not
   already hold, so no new personal data is kept anywhere. ClickHouse is written over its HTTP
   interface (no new dependency); PostgreSQL needs `psycopg` as an optional extra.
2. **Option 1 plus raw signal values in ClickHouse** (the plan's `raw_json`). Analyses on values
   (distributions of a value, not of its digest) could run in SQL. It keeps visitors' raw values for
   30 days in a second place with weaker deletion, and the worker can already read them from the
   bundles when it computes statistics.
3. **No database yet.** The README's "Not yet" becomes "Not planned for v1" until the dataset
   outgrows the index's 100 000 sessions.

## Decision

Option 2. The project's owner chose it over option 1, which this ADR had proposed, so that analyses
of values can run in SQL. What it keeps, and for how long:

- **Which values.** For each signal that the index records (none that the registry calls volatile,
  none of storage, none of those in `PER_VISIT`: no address, round trip, behaviour or stored id), the
  normalized fields that its L1 hash covers, as canonical JSON: the value whose digest the index
  already holds. Not the raw record, whose other fields (timings, sample buffers, nonces) say more of
  the visit than of the browser. A value of more than 64 KiB is kept as its digest form.
- **Where.** In ClickHouse only (`nunchi_signals.value`), and in the index's outbox until ClickHouse
  took it. PostgreSQL gets what option 1 gives it, with no signal value.
- **For how long.** As long as the index keeps the session: until it is withdrawn or deleted, or its
  retention ends (30 days for a visitor). ClickHouse also drops a row by itself a day after its
  retention ended (`TTL`).

## Consequences

- Two optional services for operators who want SQL over the dataset; neither is needed to run
  Nunchi, and the statistics stay computed by the worker.
- A second place holds visitors' values for up to 30 days. Operators who name ClickHouse take on its
  deletion: a withdrawal reaches it when the worker reads its feed item, normally within seconds, as
  a mutation that writes the parts anew (`mutations_sync = 2`), and the replaced parts go ten
  seconds later. No session id is in the text of the worker's queries, so the query log, text log
  and mutation records name none. PostgreSQL's tables are written anew (`VACUUM FULL`, under a
  second for 100 000 sessions) at most a minute after a deletion, or when the worker starts again
  should it stop before, since `VACUUM` overwrites nothing.
  What the file system, the WAL, replicas and backups hold is the operator's to bound, as with
  Redis's append-only file. PostgreSQL has no `TTL`: while the worker is stopped, it keeps what
  expired.
- What a database is to be told waits in the index file, written with the change of the index
  itself: a database that is down is told later, deletions first, and a restart loses nothing. While
  nothing waits, the worker takes out what a database holds of sessions that the index does not.
- ClickHouse is written over its HTTP interface, with no new dependency; PostgreSQL needs `psycopg`,
  an optional extra (LGPL-3.0, with libpq and OpenSSL in its binary wheels), and the worker image
  installs it only with `--build-arg POSTGRES=1`, by hashes.
- Tests: unit tests with a fake database, and tests against real ClickHouse and PostgreSQL that run
  where `NUNCHI_TEST_CLICKHOUSE_URL` and `NUNCHI_TEST_POSTGRES_URL` name them, as CI does.
