// Package probe holds what the W4 probe modules (stun, dnsauth, cssprobe, quiccap) share beyond
// W3's store.Recorder: how a page nonce travels in probe names, URLs and TURN usernames, record
// helpers, and two Recorder implementations that are not the evidence store itself —
// MemoryRecorder for tests and DirRecorder for the standalone probe lab.
//
// Probes tie their observations to a session through the page nonce that the front server
// issues for every page (store.Store.IssueNonce): the page puts the nonce into the resolver-probe
// DNS name, the TURN username and the CSS probe URLs, and the probes record with
// Recorder.ObserveNonce. A fresh nonce per page also keeps resolver caches from hiding queries.
package probe
