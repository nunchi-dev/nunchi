// Package tlscap reads the raw TLS ClientHello before handing the connection to crypto/tls and
// derives JA3, JA3N, JA4 and PeetPrint. Registry: net.tls.clienthello (N3), net.tls.resumption
// (N9). Track W3.
package tlscap
