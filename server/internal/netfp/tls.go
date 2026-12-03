package netfp

import (
	"encoding/hex"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/nunchi-dev/nunchi/server/internal/h2cap"
	"github.com/nunchi-dev/nunchi/server/internal/syncap"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
)

// Inputs are the parsed captures of one connection. Nil fields are missing captures.
type Inputs struct {
	// ClientHello is the parsed TLS ClientHello (net.tls.clienthello).
	ClientHello *tlscap.ClientHello
	// QUIC marks a ClientHello carried in QUIC Initial packets (JA4 protocol "q").
	QUIC bool
	// HTTP2 is the parsed HTTP/2 client preface (net.http2.frames).
	HTTP2 *h2cap.Preface
	// SYN is the connection's TCP SYN (net.tcp.syn).
	SYN *syncap.SYN
}

func nonGREASE(values []uint16) []uint16 {
	out := make([]uint16, 0, len(values))
	for _, v := range values {
		if !tlscap.IsGREASE(v) {
			out = append(out, v)
		}
	}
	return out
}

// ja3String builds the JA3 string; sortExtensions turns it into JA3N.
func ja3String(ch *tlscap.ClientHello, sortExtensions bool) string {
	exts := nonGREASE(ch.ExtensionTypes())
	if sortExtensions {
		slices.Sort(exts)
	}
	return strings.Join([]string{
		strconv.Itoa(int(ch.Version)),
		joinDec(nonGREASE(ch.CipherSuites), "-"),
		joinDec(exts, "-"),
		joinDec(nonGREASE(ch.SupportedGroups), "-"),
		joinDec(ch.ECPointFormats, "-"),
	}, ",")
}

func computeJA3(in *Inputs) Result {
	if in.ClientHello == nil {
		return missing(SignalTLSClientHello)
	}
	s := ja3String(in.ClientHello, false)
	return value(md5Hex(s), map[string]any{"string": s})
}

func computeJA3N(in *Inputs) Result {
	if in.ClientHello == nil {
		return missing(SignalTLSClientHello)
	}
	s := ja3String(in.ClientHello, true)
	return value(md5Hex(s), map[string]any{"string": s})
}

// ja4Version maps a TLS version to the two JA4 characters.
func ja4Version(v uint16) string {
	switch v {
	case 0x0304:
		return "13"
	case 0x0303:
		return "12"
	case 0x0302:
		return "11"
	case 0x0301:
		return "10"
	case 0x0300:
		return "s3"
	case 0x0002:
		return "s2"
	case 0xfeff:
		return "d1"
	case 0xfefd:
		return "d2"
	case 0xfefc:
		return "d3"
	}
	return "00"
}

func isAlnum(b byte) bool {
	return b >= '0' && b <= '9' || b >= 'A' && b <= 'Z' || b >= 'a' && b <= 'z'
}

// ja4ALPN returns the first and last characters of the first ALPN value, or of its hex form when
// either end is not alphanumeric; "00" without ALPN.
func ja4ALPN(alpn []string) string {
	if len(alpn) == 0 || len(alpn[0]) == 0 {
		return "00"
	}
	v := alpn[0]
	first, last := v[0], v[len(v)-1]
	if isAlnum(first) && isAlnum(last) {
		return string([]byte{first, last})
	}
	h := hex.EncodeToString([]byte(v))
	return string([]byte{h[0], h[len(h)-1]})
}

func hexList(values []uint16) string {
	parts := make([]string, len(values))
	for i, v := range values {
		parts[i] = fmt.Sprintf("%04x", v)
	}
	return strings.Join(parts, ",")
}

func ja4Hash(list string) string {
	if list == "" {
		return "000000000000"
	}
	return sha256Hex12(list)
}

// computeJA4TCP is JA4 of TLS over TCP; a QUIC connection's ClientHello is ja4Quic's.
func computeJA4TCP(in *Inputs) Result {
	if in.QUIC {
		return missing(SignalTLSClientHello)
	}
	return computeJA4(in)
}

// computeJA4QUIC is JA4 of a ClientHello carried in QUIC Initial packets.
func computeJA4QUIC(in *Inputs) Result {
	if !in.QUIC {
		return missing(SignalHTTP3QUIC)
	}
	return computeJA4(in)
}

func computeJA4(in *Inputs) Result {
	ch := in.ClientHello
	if ch == nil {
		return missing(SignalTLSClientHello)
	}
	proto := "t"
	if in.QUIC {
		proto = "q"
	}
	version := ch.Version
	if versions := nonGREASE(ch.SupportedVersions); ch.Has(tlscap.ExtSupportedVersions) && len(versions) > 0 {
		version = slices.Max(versions)
	}
	sni := "i"
	if ch.Has(tlscap.ExtServerName) {
		sni = "d"
	}
	ciphers := nonGREASE(ch.CipherSuites)
	exts := nonGREASE(ch.ExtensionTypes())
	a := fmt.Sprintf("%s%s%s%02d%02d%s", proto, ja4Version(version), sni,
		min(len(ciphers), 99), min(len(exts), 99), ja4ALPN(ch.ALPN))

	sortedCiphers := slices.Sorted(slices.Values(ciphers))
	hashedExts := make([]uint16, 0, len(exts))
	for _, e := range exts {
		if e != tlscap.ExtServerName && e != tlscap.ExtALPN {
			hashedExts = append(hashedExts, e)
		}
	}
	slices.Sort(hashedExts)
	sigs := hexList(nonGREASE(ch.SignatureAlgorithms))

	withSigs := func(exts string) string {
		if sigs == "" || exts == "" {
			return exts
		}
		return exts + "_" + sigs
	}
	cRaw := withSigs(hexList(hashedExts))
	b, c := ja4Hash(hexList(sortedCiphers)), ja4Hash(cRaw)
	if len(hashedExts) == 0 {
		c = "000000000000"
	}
	// Original order: ciphers as sent, extensions as sent including SNI and ALPN.
	oCiphers, oExts := hexList(ciphers), withSigs(hexList(exts))
	oc := ja4Hash(oExts)
	if len(exts) == 0 {
		oc = "000000000000"
	}
	ja4 := a + "_" + b + "_" + c
	return value(ja4, map[string]any{
		"a":      a,
		"b":      b,
		"c":      c,
		"ja4_r":  joinNonEmpty(a, hexList(sortedCiphers), cRaw),
		"ja4_o":  a + "_" + ja4Hash(oCiphers) + "_" + oc,
		"ja4_ro": joinNonEmpty(a, oCiphers, oExts),
	})
}

// joinNonEmpty joins the JA4 raw sections with "_", keeping empty middle sections.
func joinNonEmpty(a, b, c string) string {
	if c == "" {
		return a + "_" + b
	}
	return a + "_" + b + "_" + c
}

// peetGREASE prints a list in wire order with GREASE values replaced by "GREASE".
func peetGREASE(values []uint16) []string {
	out := make([]string, len(values))
	for i, v := range values {
		if tlscap.IsGREASE(v) {
			out[i] = "GREASE"
		} else {
			out[i] = strconv.Itoa(int(v))
		}
	}
	return out
}

func computePeetPrint(in *Inputs) Result {
	ch := in.ClientHello
	if ch == nil {
		return missing(SignalTLSClientHello)
	}
	var protos []string
	for _, p := range ch.ALPN {
		switch strings.ToLower(p) {
		case "h2":
			protos = append(protos, "2")
		case "http/1.1":
			protos = append(protos, "1.1")
		case "http/1.0":
			protos = append(protos, "1.0")
		}
	}
	pskMode := "0"
	if len(ch.PSKKeyExchangeModes) > 0 {
		pskMode = strconv.Itoa(int(ch.PSKKeyExchangeModes[0]))
	}
	exts := peetGREASE(ch.ExtensionTypes())
	slices.Sort(exts) // string order, as tls.peet.ws prints it
	fp := strings.Join([]string{
		strings.Join(peetGREASE(ch.SupportedVersions), "-"),
		strings.Join(protos, "-"),
		strings.Join(peetGREASE(ch.SupportedGroups), "-"),
		strings.Join(peetGREASE(ch.SignatureAlgorithms), "-"),
		pskMode,
		joinDec(ch.CompressCertificate, "-"),
		strings.Join(peetGREASE(ch.CipherSuites), "-"),
		strings.Join(exts, "-"),
	}, "|")
	return value(md5Hex(fp), map[string]any{"string": fp})
}
