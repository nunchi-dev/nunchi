// Package rtt reads round-trip measurements of accepted connections from the kernel (getsockopt
// TCP_INFO on Linux, TCP_CONNECTION_INFO on macOS, WSAIoctl SIO_TCP_INFO on Windows 10 1703 and
// later), to compare with the TLS handshake time and application-level pings: a TCP RTT much
// shorter than the application RTT points at a proxy or VPN (plan §4.1 N7). Samples are stored as
// rtt observations (network/rtt.jsonl), with the source and the members it lacks. macOS gives
// whole milliseconds, so an RTT under 1 ms reads 0 there. Other systems return ErrUnsupported.
// JA4L is not computed (FoxIO License 1.1). Registry: net.rtt (N7). Track W3.
package rtt
