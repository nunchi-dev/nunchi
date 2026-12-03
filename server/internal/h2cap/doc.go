// Package h2cap records the HTTP/2 client connection preface and the client's first frames
// (SETTINGS, WINDOW_UPDATE, PRIORITY, the first request's HEADERS) and decodes them.
//
// A Capturer is fed the client-to-server bytes after TLS, usually through Wrap, which tees the
// reads of the HTTP/2 server. The capture keeps whole frames up to the end of the first request:
// the frame that carries END_STREAM, or the frame before the first DATA frame, so request bodies
// are never copied. Wrap hands the capture out only after Redact has replaced credentials (cookie
// values, Authorization, Nunchi-Nonce, page nonces in :path, :authority, Referer and Origin)
// inside their HPACK literals, keeping every length. ParsePreface decodes a capture
// (network/h2-preface.bin in an evidence bundle): frame order, SETTINGS in wire order, window
// updates, priority frames, and the first header block with its HPACK representations. The Akamai
// fingerprint is derived by package netfp. Registry: net.http2.frames (N4) and net.http.headers
// (N6). Track W3.
package h2cap
