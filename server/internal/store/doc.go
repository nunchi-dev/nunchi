// Package store keeps the capture server's correlation state: sessions and their page nonces,
// accepted payloads (idempotency), connections with their raw captures, probe observations,
// collection plans and per-browser collection state, and rate-limit counters. Content (raw
// captures, payload chunks, client blobs, bundle manifests) lives in a content-addressed Blobs
// store; the correlation state only holds SHA-256 references.
//
// types.go is the extension point for capture and probe modules (track W4): the Recorder
// interface, the connection, capture and observation types, and the request-context helpers.
// Store holds all logic once, on top of a small key-value Backend with two implementations:
// NewMemoryBackend (single process, tests and labs) and NewRedisBackend (shared, production;
// plan §6.1).
package store
