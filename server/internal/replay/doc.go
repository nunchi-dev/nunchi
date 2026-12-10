// Package replay feeds stored evidence back through Nunchi's server pipeline without a live
// client (plan §6.7, docs/specs/evidence-bundle.md):
//
//   - Bundle opens an evidence bundle and verifies its file digests, Merkle root and signature.
//   - ReadCapture decodes pcap and pcapng files; Reassemble rebuilds every TCP flow's client byte
//     stream, keeping the original segment boundaries.
//   - Listener and Conn are a virtual net.Listener and net.Conn that hand those streams to a
//     capture module exactly as the kernel would, with the original client and server addresses.
//   - Modules adapt capture modules (track W3) to the harness; Recompute runs them over a bundle
//     and rebuilds derived/network.json.
//   - ReplayPayloads re-sends a bundle's stored payloads, segment by segment, to a local collect
//     endpoint.
//
// Replay serves Nunchi's own pipeline and tests only (ADR 0004): payloads go to loopback ingest
// endpoints unless a host is allowed explicitly, and nothing here talks to third-party sites.
package replay
