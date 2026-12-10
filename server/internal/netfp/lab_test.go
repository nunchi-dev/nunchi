package netfp

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/h2cap"
	"github.com/nunchi-dev/nunchi/server/internal/netfp/labtest"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
)

// labFixture is testdata/lab/<name>.json: the reference values the public tools reported for the
// recorded connection (testdata/lab/README.md).
type labFixture struct {
	Client      string                       `json:"client"`
	CipherSuite string                       `json:"cipherSuite"`
	References  map[string]map[string]string `json:"references"`
}

func (f labFixture) ref(prefix, field string) string {
	for tool, values := range f.References {
		if strings.HasPrefix(tool, prefix) {
			return values[field]
		}
	}
	return ""
}

// TestLabCapturesMatchReferenceTools replays real connections recorded in the lab (curl, Chromium
// and Firefox fetching tls.peet.ws) through the capture parsers and compares every fingerprint
// with the values the public reference tools reported for the same pcapng: Wireshark's JA3/JA4,
// tls.peet.ws's JA3, JA4, PeetPrint and Akamai, and p0f's raw signature.
func TestLabCapturesMatchReferenceTools(t *testing.T) {
	for _, name := range []string{"curl", "chromium", "firefox"} {
		t.Run(name, func(t *testing.T) {
			dir := filepath.Join("testdata", "lab")
			var fx labFixture
			data, err := os.ReadFile(filepath.Join(dir, name+".json"))
			if err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(data, &fx); err != nil {
				t.Fatal(err)
			}
			pcap, err := os.ReadFile(filepath.Join(dir, name+".pcapng"))
			if err != nil {
				t.Fatal(err)
			}
			conn, err := labtest.ClientConnection(pcap)
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("%s: %d-byte client stream", fx.Client, len(conn.Stream))

			// TCP SYN: p0f 3.09b.
			if got, want := mustValue(t, computeP0F(&Inputs{SYN: conn.SYN})), fx.ref("p0f", "raw_sig"); got != want {
				t.Errorf("p0f = %s, p0f reported %s", got, want)
			}

			// TLS ClientHello, reassembled from the TCP stream.
			capture, err := tlscap.ReadClientHello(bytes.NewReader(conn.Stream), 0)
			if err != nil {
				t.Fatal(err)
			}
			ch, err := tlscap.ParseClientHello(capture.Message)
			if err != nil {
				t.Fatal(err)
			}
			in := &Inputs{ClientHello: ch}
			ja4 := computeJA4(in)
			for _, tool := range []string{"TShark", "tls.peet.ws"} {
				if want := fx.ref(tool, "ja4"); mustValue(t, ja4) != want {
					t.Errorf("ja4 = %s, %s reported %s", *ja4.Value, tool, want)
				}
				if want := fx.ref(tool, "ja4_r"); ja4.Components["ja4_r"] != want {
					t.Errorf("ja4_r = %s\n%s reported %s", ja4.Components["ja4_r"], tool, want)
				}
			}
			ja3 := computeJA3(in)
			if want := fx.ref("TShark", "ja3_full"); ja3.Components["string"] != want || fx.ref("tls.peet.ws", "ja3") != want {
				t.Errorf("ja3 string = %s, references %s / %s", ja3.Components["string"], want, fx.ref("tls.peet.ws", "ja3"))
			}
			if want := fx.ref("TShark", "ja3"); mustValue(t, ja3) != want || fx.ref("tls.peet.ws", "ja3_hash") != want {
				t.Errorf("ja3 = %s, references %s / %s", *ja3.Value, want, fx.ref("tls.peet.ws", "ja3_hash"))
			}
			pp := computePeetPrint(in)
			if want := fx.ref("tls.peet.ws", "peetprint"); pp.Components["string"] != want {
				t.Errorf("peetprint = %s\ntls.peet.ws reported %s", pp.Components["string"], want)
			}
			if want := fx.ref("tls.peet.ws", "peetprint_hash"); mustValue(t, pp) != want {
				t.Errorf("peetprint hash = %s, tls.peet.ws reported %s", *pp.Value, want)
			}

			// HTTP/2: decrypt the client's TLS 1.3 records with the recorded client secrets and
			// run the decrypted stream through the same capturer the server uses.
			keyData, err := os.ReadFile(filepath.Join(dir, name+".keys"))
			if err != nil {
				t.Fatal(err)
			}
			keys, err := labtest.ParseKeyLog(keyData)
			if err != nil {
				t.Fatal(err)
			}
			suite, err := strconv.ParseUint(strings.TrimPrefix(fx.CipherSuite, "0x"), 16, 16)
			if err != nil {
				t.Fatal(err)
			}
			plain, err := labtest.DecryptClient(conn.Stream[len(capture.Wire):], keys, uint16(suite))
			if err != nil {
				t.Fatal(err)
			}
			h2 := h2cap.NewCapturer(0)
			h2.Write(plain)
			if h2.Status() != h2cap.StatusComplete {
				t.Fatalf("HTTP/2 capture status %q after %d decrypted bytes", h2.Status(), len(plain))
			}
			preface, err := h2cap.ParsePreface(h2.Bytes())
			if err != nil {
				t.Fatal(err)
			}
			akamai := computeAkamai(&Inputs{HTTP2: preface})
			if want := fx.ref("tls.peet.ws", "akamai_fingerprint"); mustValue(t, akamai) != want {
				t.Errorf("akamai = %s, tls.peet.ws reported %s", *akamai.Value, want)
			}
			if want := fx.ref("tls.peet.ws", "akamai_fingerprint_hash"); akamai.Components["hash"] != want {
				t.Errorf("akamai hash = %v, tls.peet.ws reported %s", akamai.Components["hash"], want)
			}
		})
	}
}
