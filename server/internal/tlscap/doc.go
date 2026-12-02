// Package tlscap reads the raw TLS ClientHello before a connection is handed to crypto/tls.
//
// ReadClientHello consumes exactly the TLS records that carry the first handshake message, also
// when the message spans several records or the records span several TCP segments, and keeps the
// bytes so that Peek can replay them to tls.Server unchanged. ParseClientHello decodes the
// message losslessly: every extension keeps its raw bytes, and the fields used by fingerprints
// (cipher suites, extensions, groups, signature algorithms, ALPN, versions, key shares, PSK
// identities) are decoded in wire order with GREASE values kept.
//
// Fingerprints (JA3, JA3N, JA4, PeetPrint) are derived by package netfp from the parsed message,
// so that capture and recomputation share one implementation. Registry: net.tls.clienthello
// (N3) and net.tls.resumption (N9). Track W3.
package tlscap
