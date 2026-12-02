// Package rtt reads round-trip measurements of accepted connections from the kernel
// (getsockopt TCP_INFO on Linux), to compare with the TLS handshake time and application-level
// pings: a TCP RTT much shorter than the application RTT points at a proxy or VPN (plan §4.1 N7).
// Samples are stored as rtt observations (network/rtt.jsonl). Other systems return
// ErrUnsupported. JA4L is not computed (FoxIO License 1.1). Registry: net.rtt (N7). Track W3.
package rtt
