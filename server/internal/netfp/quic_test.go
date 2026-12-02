package netfp

import (
	"slices"
	"strings"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap/tlstest"
)

func TestJA4QuicIsSeparate(t *testing.T) {
	ch, err := tlscap.ParseClientHello(tlstest.ChromeLike(0x0a0a, 0x1a1a, nil).Message())
	if err != nil {
		t.Fatal(err)
	}
	tcp := ComputeAll(&Inputs{ClientHello: ch})
	quic := ComputeAll(&Inputs{ClientHello: ch, QUIC: true})
	if v := tcp["ja4"].Value; v == nil || !strings.HasPrefix(*v, "t13") {
		t.Errorf("ja4 over TCP = %v", tcp["ja4"])
	}
	if tcp["ja4Quic"].Value != nil || !slices.Equal(tcp["ja4Quic"].Missing, []string{SignalHTTP3QUIC}) {
		t.Errorf("ja4Quic over TCP = %+v", tcp["ja4Quic"])
	}
	if v := quic["ja4Quic"].Value; v == nil || !strings.HasPrefix(*v, "q13") {
		t.Errorf("ja4Quic = %v", quic["ja4Quic"])
	}
	if quic["ja4"].Value != nil {
		t.Errorf("ja4 of a QUIC connection = %v", *quic["ja4"].Value)
	}
	// Same algorithm, same parts after the protocol letter.
	if *quic["ja4Quic"].Value != "q"+(*tcp["ja4"].Value)[1:] {
		t.Errorf("ja4Quic %s and ja4 %s differ beyond the protocol", *quic["ja4Quic"].Value, *tcp["ja4"].Value)
	}
	if Algorithms()["ja4Quic"] != "ja4-v1" {
		t.Errorf("algorithms = %v", Algorithms())
	}
	for _, a := range Adapters() {
		if want := TransportTCP; a.ID == "ja4Quic" && a.Transport != TransportQUIC || a.ID != "ja4Quic" && a.Transport != want {
			t.Errorf("%s transport = %q", a.ID, a.Transport)
		}
	}
}
