// Package h1cap keeps the raw bytes of the first HTTP/1.x request head of a connection, before
// net/http parses it, so that header order, header-name case and line endings survive (Go's
// http.Header is a map). Wrap tees the reads of a connection into a Capturer until the head ends;
// ParseRequest decodes a capture (network/h1-request.bin in an evidence bundle). JA4H is not
// computed (FoxIO License 1.1, see package netfp); its inputs are in the capture. Registry:
// net.http.headers (N6). Track W3.
package h1cap
