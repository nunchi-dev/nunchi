// Package quiccap captures QUIC Initial packets (transport parameters, ClientHello) and HTTP/3
// settings. Registry: net.http3.quic (N5). Track W4.
//
// Server is the HTTP/3 front of nunchi-server (New, Name, Run): it serves the front server's
// handler over QUIC. Initial packets are protected with keys derived from the client's
// Destination Connection ID (RFC 9001, section 5.2), so anyone on the path can decrypt them:
// every datagram still goes to quic-go unchanged, and the client Initials among them are
// decrypted on a copy, their CRYPTO frames reassembled into the TLS ClientHello and its
// quic_transport_parameters extension split into parameters in wire order (GREASE and unknown
// ones included). The raw datagrams are kept, so the whole capture can be recomputed and
// replayed.
//
// When quic-go accepts a connection, it is registered with store.Recorder.OpenConn (transport
// "quic") and its first flight recorded with AddCapture (store.CaptureQUICInitial: the
// ClientHello as content, Initial as meta). A meta whose JSON form passes 32 KiB, which only a
// crafted first flight reaches, leaves out the members derived from its datagrams
// (Initial.Omitted). Requests carry the connection id
// (store.WithConnID), so the front server binds the connection to the session of its requests as
// it does for TCP.
//
// The client's HTTP/3 SETTINGS, which quic-go reads into a map, are read from its 1-RTT packets
// (settings.go): crypto/tls hands the connection's client application traffic secret to the key
// log, the first datagrams of the client are opened with it on a copy, and the start of its
// control stream is stored as a store.CaptureHTTP3Settings capture (H3Settings as meta). Nothing
// else of those packets is kept, and the secret and keys are dropped with the watch.
package quiccap
