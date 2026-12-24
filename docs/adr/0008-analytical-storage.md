# ADR 0008: ClickHouse and PostgreSQL as optional mirrors of the dataset index

- Status: Proposed
- Date: 2026-12-17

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

1. **Mirror the dataset index, digests only (proposed).** The worker writes what its index already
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

Pending. Option 1 fills the plan's storage row without keeping more of anyone than today. Option 2
needs its own decision on what raw values may be kept and for how long.

## Consequences (option 1)

- Two optional services for operators who want SQL over the dataset; neither is needed to run
  Nunchi, and the statistics stay computed by the worker.
- Deletion: a withdrawal reaches the databases when the worker reads its feed item, normally within
  seconds; a database that is down holds the rows until the worker reaches it again, and the worker
  retries the deletion before anything else. The docs name the WAL and backup caveat as they name
  Redis's append-only file.
- Tests: unit tests with fakes, and integration tests against real ClickHouse and PostgreSQL
  containers that run when their URLs are set.
