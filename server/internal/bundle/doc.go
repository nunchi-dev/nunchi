// Package bundle seals, verifies and exports evidence bundles (docs/specs/evidence-bundle.md):
// the Merkle root over the manifest's file list, the optional Ed25519 signature over the root,
// and self-contained exports as a directory or a deterministic tar archive. File contents live in
// a content-addressed store (store.Blobs); a bundle is its manifest plus references into that
// store until it is exported. Session assembly is done by package ingest. Track W3.
package bundle
