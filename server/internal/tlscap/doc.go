// Package tlscap reads the raw TLS ClientHello before a connection is handed to crypto/tls.
//
// ReadClientHello consumes exactly the TLS records that carry the first handshake message, also
// when the message spans several records or the records span several TCP segments, and keeps the
// bytes so that Peek can replay them to tls.Server unchanged. It accepts the framing that
// crypto/tls's server accepts before it has negotiated a version (checked against Go 1.27): any
// record-layer version below 0x1000, records of any length from one byte, up to 16 warning alerts
// in a row before or between the fragments, and a message body of up to 64 KiB, as long as the
// bytes it keeps for the replay stay within a bound of about six per byte of the size limit
// (Capture.Wire). Capture.Records describes that framing in at most MaxRecordEntries entries,
// however many records were sent.
//
// ParseClientHello decodes the message losslessly: every extension keeps its raw bytes, and the
// fields used by fingerprints (cipher suites, extensions, groups, signature algorithms, ALPN,
// versions, key shares, PSK identities) are decoded in wire order with GREASE values kept. Only
// broken framing of the message is fatal; deviations that crypto/tls tolerates, such as a session
// id above 32 bytes, are reported in the ClientHello instead.
//
// The two do not agree everywhere: tlscap decodes some messages that crypto/tls refuses (with
// repeated extensions or trailing data, for example), a caller may set a smaller size limit than
// crypto/tls's, tlscap bounds the bytes it keeps where crypto/tls, which drops each skipped
// alert, has no such bound (it accepts 16 warning alerts before every one-byte record), and a
// later crypto/tls may accept more. A tlscap error therefore does not mean that crypto/tls will
// refuse the connection, which is why Peek replays the consumed bytes on error as well.
//
// Fingerprints (JA3, JA3N, JA4, PeetPrint) are derived by package netfp from the parsed message,
// so that capture and recomputation share one implementation. Registry: net.tls.clienthello
// (N3) and net.tls.resumption (N9). Track W3.
package tlscap
