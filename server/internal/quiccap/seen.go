package quiccap

import (
	"crypto/tls"
	"slices"
)

// A client decides what the capture reads of its first flight and what quic-go does, which may
// not be the same: quic-go drops a packet whose number came before, for example. So the ClientHello
// that was read is compared with the one that the handshake was made with.

// seenHello is what crypto/tls saw of a connection's ClientHello.
type seenHello struct {
	ciphers, extensions []uint16
	sni                 string
}

// flowKey is what a connection's context holds its first flight under (pinFlow).
type flowKey struct{}

// watchHello returns conf, having it note in a connection's first flight what crypto/tls sees.
func watchHello(conf *tls.Config) *tls.Config {
	conf = conf.Clone()
	next := conf.GetConfigForClient
	conf.GetConfigForClient = func(info *tls.ClientHelloInfo) (*tls.Config, error) {
		if f, ok := info.Context().Value(flowKey{}).(*flow); ok {
			f.mu.Lock()
			f.seen = &seenHello{slices.Clone(info.CipherSuites), slices.Clone(info.Extensions), info.ServerName}
			f.mu.Unlock()
		}
		if next == nil {
			return nil, nil
		}
		return next(info)
	}
	return conf
}

// is reports whether crypto/tls saw the ClientHello h, as far as it shows one.
func (s *seenHello) is(h helloSummary) bool {
	return slices.Equal(s.ciphers, h.Ciphers) && slices.Equal(s.extensions, h.Extensions) && s.sni == h.SNI
}
