# Nunchi

> Every client has a tell.

Nunchi is an open-source toolkit for client fingerprinting with raw, reproducible evidence. It
collects the signals a browser and its network stack give away, stores every observation in a
content-addressed evidence bundle, and turns it into explainable identifiers, uniqueness metrics
and consistency verdicts.

_Nunchi_ (눈치) is the Korean knack of reading a room: picking up what people don't say from the
smallest cues.

**Status: pre-alpha.** You can try it on your own machine today: one
[Docker Compose command](/deploy/README.md) starts the capture server, the analysis worker and the
demo page, which shows what a site sees of your browser. You cannot build on it yet: nothing is
released or published, and interfaces can change without notice until 1.0. The
[status table](/README.md#status) lists each feature with its stage.

## Components

| Component                                 | What it does                                                                                    | Status                                                               |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| [SDK](architecture.md#sdk)                | Collects the browser signals declared in the signal registry                                    | Works; not on npm                                                    |
| [Capture server](/server/)                | TCP, TLS, HTTP/2, HTTP/3, STUN and DNS capture, ingest and evidence bundles                     | Works; starts with [Docker Compose](/deploy/README.md)               |
| [Analysis](/analysis/)                    | Normalisation, hash layers, uniqueness (Simpson index, SMR), visitor linking, consistency rules | Works; its [worker](/analysis/docs/worker.md) starts with the server |
| [Browser extension](extension.md)         | Shows when the page you are on fingerprints you; observes only                                  | Works; in no extension store                                         |
| [Radar](radar.md)                         | Crawler that measures fingerprinting across sites, with evidence                                | Works; verified on a synthetic web of 100 sites                      |
| [Signal registry](/registry/signals.yaml) | The single source of truth for every signal                                                     | Works                                                                |

## Principles

- **Every layer.** Network and transport signals on the server, rendering, audio, font, CSS,
  engine, media and hardware signals in the browser, and CSS-only probes for clients without
  JavaScript.
- **Raw first.** Every observation is kept losslessly. Hashes, fingerprints and verdicts are
  derived and can be recomputed, replayed or regenerated.
- **Explainable.** Uniqueness per signal and per operating system, stability over time, and
  consistency rules that show why a client looks spoofed or automated.
- **Privacy by design.** Signals are tiered from passive server-side collection to research-only
  modules; permission-gated signals need consent.
- **Detection, not evasion.** Nunchi ships nothing that spoofs fingerprints on other sites. See
  [Responsible use](responsible-use.md).

## Next steps

- [Getting started](getting-started.md): build and test the repository.
- [Architecture](architecture.md): how the pieces fit together.
