// Package h1cap keeps the raw bytes of the first HTTP/1.x request head of a connection, before
// net/http parses it, so that header order, header-name case and line endings survive (Go's
// http.Header is a map). Wrap tees the reads of a connection into a Capturer until the head ends
// and hands the head out with its Policy applied: cookie values, Authorization credentials,
// Nunchi-Nonce and page nonces in the target, Referer, Origin and Host are replaced byte for
// byte, so no live credential reaches the store, a bundle or GET /conn. ParseRequest decodes a
// capture (network/h1-request.bin in an evidence bundle). JA4H is not computed (FoxIO License
// 1.1, see package netfp). Its sections a to c read the capture as sent; section d hashes cookie
// values, which a capture holds replaced, so a JA4H computed from a capture is the variant
// ja4h-redacted-v1. Registry: net.http.headers (N6). Track W3.
package h1cap
