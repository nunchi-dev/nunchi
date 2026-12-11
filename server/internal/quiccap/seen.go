package quiccap

import (
	"context"
	"crypto/tls"
	"hash/maphash"
	"slices"
	"weak"
)

// A client decides what the capture reads of its first flight and what quic-go does, which may
// not be the same: quic-go drops a packet whose number came before, for example. So a flight with
// such a packet is in conflict, and the ClientHello that was read is compared with the one that the
// handshake was made with.

// flowKey is what a connection's context holds its first flight under (pinFlow), as a pointer that
// does not keep it: the tables do, and bound how many there are.
type flowKey struct{}

// flightOf returns the first flight of the connection that a context is of, or nil.
func flightOf(ctx context.Context) *flow {
	p, _ := ctx.Value(flowKey{}).(weak.Pointer[flow])
	return p.Value()
}

// watchHello returns conf, having it note in a connection's first flight what crypto/tls sees of
// its ClientHello.
func watchHello(conf *tls.Config) *tls.Config {
	conf = conf.Clone()
	next := conf.GetConfigForClient
	conf.GetConfigForClient = func(info *tls.ClientHelloInfo) (*tls.Config, error) {
		if f := flightOf(info.Context()); f != nil {
			seen := helloSeen(info)
			f.mu.Lock()
			f.seen = &seen
			f.mu.Unlock()
		}
		if next == nil {
			return nil, nil
		}
		return next(info)
	}
	return conf
}

// helloSeen is what crypto/tls tells of a ClientHello.
func helloSeen(info *tls.ClientHelloInfo) helloSummary {
	return helloSummary{
		Ciphers: slices.Clone(info.CipherSuites), Extensions: slices.Clone(info.Extensions), SNI: info.ServerName,
		ALPN: slices.Clone(info.SupportedProtos), Groups: uint16s(info.SupportedCurves), Points: slices.Clone(info.SupportedPoints),
		Schemes: uint16s(info.SignatureSchemes), Versions: slices.Clone(info.SupportedVersions),
	}
}

func uint16s[T ~uint16](values []T) []uint16 {
	out := make([]uint16, len(values))
	for i, v := range values {
		out[i] = uint16(v)
	}
	return out
}

// like reports whether two ClientHellos are the same in all that crypto/tls tells of one.
func (s helloSummary) like(o helloSummary) bool {
	return slices.Equal(s.Ciphers, o.Ciphers) && slices.Equal(s.Extensions, o.Extensions) && s.SNI == o.SNI &&
		slices.Equal(s.ALPN, o.ALPN) && slices.Equal(s.Groups, o.Groups) && slices.Equal(s.Points, o.Points) &&
		slices.Equal(s.Schemes, o.Schemes) && slices.Equal(s.Versions, o.Versions)
}

// packetSums remembers the Initial packets of a flight, by their numbers.
type packetSums []struct{ number, sum uint64 }

// maxPackets bounds them. Browsers send a few.
const maxPackets = 64

var packetSeed = maphash.MakeSeed()

// add remembers a packet. It is false for one whose number came before with another payload, of
// which quic-go read one, and for one too many.
func (p *packetSums) add(number uint64, payload []byte) bool {
	sum := maphash.Bytes(packetSeed, payload)
	for _, q := range *p {
		if q.number == number {
			return q.sum == sum
		}
	}
	if len(*p) == maxPackets {
		return false
	}
	*p = append(*p, struct{ number, sum uint64 }{number, sum})
	return true
}
