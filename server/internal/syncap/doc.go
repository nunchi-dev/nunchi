// Package syncap captures raw TCP SYN packets (eBPF or AF_PACKET), correlates them with
// accepted connections by 4-tuple and derives p0f-style signatures and JA4T. Registry:
// net.tcp.syn (N2). Track W3.
package syncap
