// Package h2cap records the HTTP/2 connection preface and initial frames (SETTINGS,
// WINDOW_UPDATE, PRIORITY, HEADERS) and derives the Akamai fingerprint. Registry:
// net.http2.frames (N4). Track W3.
package h2cap
