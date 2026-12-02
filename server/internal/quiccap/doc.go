// Package quiccap captures QUIC Initial packets (transport parameters, ClientHello) and HTTP/3
// settings. Registry: net.http3.quic (N5). Track W4.
//
// Initial packets are protected with keys derived from the client's Destination Connection ID
// (RFC 9001, section 5.2), so anyone on the path can decrypt them. Capturer.Wrap wraps the
// HTTP/3 server's UDP socket: every datagram still goes to quic-go unchanged, and the client
// Initials among them are decrypted on a copy, their CRYPTO frames reassembled into the TLS
// ClientHello and its quic_transport_parameters extension split into parameters in wire order
// (GREASE and unknown ones included). The raw datagrams are kept, so the whole capture can be
// recomputed and replayed.
//
// The capture is bound to its connection by Capturer.ConnContext and recorded under the probe
// token of the first request on that connection that names a session (Capturer.Middleware), one
// line of network/quic.jsonl. HTTP/3 SETTINGS are not captured yet: quic-go does not expose the
// raw frame (see docs/proposals/W4-contract.md).
package quiccap
