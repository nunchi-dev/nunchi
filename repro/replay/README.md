# Replay harness _(placeholder, track W6)_

Feeds stored evidence back through the pipeline without a live client:

- network files (`syn.pcapng`, `tls-clienthello.bin`, `h2-preface.bin`, `quic-initial.bin`) go
  through the capture parsers over an in-memory transport;
- `client/signals.jsonl` goes through ingest;
- the regenerated `derived/` cache must equal the stored one bit-for-bit.

Used for regression tests and for reproducing bug reports from lab bundles.
