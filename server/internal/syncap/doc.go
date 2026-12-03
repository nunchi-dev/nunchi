// Package syncap captures the raw TCP SYN of every connection to the capture server and keeps it
// for correlation with the accepted connection by (remote address, remote port, local port).
//
// On Linux, Capturer reads SYN packets from an AF_PACKET socket with a classic BPF filter (SYN set,
// ACK clear, destination port in the configured set), which needs CAP_NET_RAW. It keeps the SYNs
// addressed to this host, one copy of each, until their connections are accepted, within bounds on
// their number and their bytes, and reopens the socket when a read fails. A capture bound to one
// interface also keeps the SYNs that the kernel marks as addressed to another host, as a bridge
// port, a macvlan's lower device or a VLAN's parent marks those sent to its upper device, if they
// are sent to one of the host's addresses (Config.Interface). On other systems Open returns
// ErrUnsupported and the server runs without SYN capture. ParseSYN decodes an IP packet losslessly
// (IP header fields, TCP header, options in wire order); the p0f signature is derived by package
// netfp, and JA4T is not computed (FoxIO License 1.1) although its inputs are kept. Bundles store
// the packets in network/syn.pcapng (WritePCAPNG). Registry: net.tcp.syn (N2). Track W3.
package syncap
