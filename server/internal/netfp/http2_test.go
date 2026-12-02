package netfp

import (
	"crypto/md5"
	"encoding/hex"
	"testing"

	"golang.org/x/net/http2"

	"github.com/nunchi-dev/nunchi/server/internal/h2cap"
	"github.com/nunchi-dev/nunchi/server/internal/h2cap/h2test"
)

func preface(t *testing.T, raw []byte) *h2cap.Preface {
	t.Helper()
	p, err := h2cap.ParsePreface(raw)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestAkamai(t *testing.T) {
	cases := []struct {
		name string
		raw  []byte
		want string
	}{
		// Values published by tls.peet.ws for Chrome and for Firefox's legacy priority tree.
		{"chrome", h2test.Chrome(), "1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p"},
		{"firefox-legacy", h2test.FirefoxLegacy(), "1:65536;4:131072;5:16384|12517377|3:0:0:201,5:0:0:101,7:0:0:1,9:0:7:1,11:0:3:1,13:0:0:241|m,p,a,s"},
		{"no window update, settings ack first", h2test.Preface(
			h2test.SettingsAck(),
			h2test.Settings(3, 100, 4, 65535),
			h2test.Headers(1, true, nil, 0, h2test.Header{Name: ":method", Value: "GET"}, h2test.Header{Name: ":scheme", Value: "https"},
				h2test.Header{Name: ":path", Value: "/"}, h2test.Header{Name: ":authority", Value: "a"}),
		), "3:100;4:65535|00|0|m,s,p,a"},
		{"exclusive priority frame", h2test.Preface(
			h2test.Settings(1, 4096),
			h2test.Priority(3, 1, true, 15),
			h2test.WindowUpdate(3, 5),
			h2test.Headers(3, true, &http2.PriorityParam{StreamDep: 0, Weight: 255}, 0, h2test.Header{Name: ":method", Value: "GET"}),
		), "1:4096|5|3:1:1:16|m"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := computeAkamai(&Inputs{HTTP2: preface(t, tc.raw)})
			if got := mustValue(t, r); got != tc.want {
				t.Fatalf("akamai = %s\nwant     %s", got, tc.want)
			}
			sum := md5.Sum([]byte(tc.want))
			if r.Components["hash"] != hex.EncodeToString(sum[:]) {
				t.Errorf("hash = %v", r.Components["hash"])
			}
		})
	}
	if got := computeAkamai(&Inputs{HTTP2: preface(t, h2test.Chrome())}).Components["headersPriority"]; got != "1:1:0:256" {
		t.Errorf("headers priority = %v", got)
	}
	if r := computeAkamai(&Inputs{}); r.Value != nil || r.Missing[0] != SignalHTTP2Frames {
		t.Errorf("missing input = %+v", r)
	}
}
