package h2cap_test

import (
	"bytes"
	"encoding/json"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/h2cap"
	"github.com/nunchi-dev/nunchi/server/internal/h2cap/h2test"
)

func FuzzParsePreface(f *testing.F) {
	f.Add(h2test.Chrome())
	f.Add(h2test.FirefoxLegacy())
	f.Add([]byte(h2cap.ClientPreface + "\x00\x00\x06\x04\x00\x00\x00\x00\x00\x00\x02\x00\x00\x00\x00"))
	f.Fuzz(func(t *testing.T, raw []byte) {
		p, err := h2cap.ParsePreface(raw)
		if err != nil {
			return
		}
		total := len(h2cap.ClientPreface) + p.TrailingBytes
		for _, fr := range p.Frames {
			total += 9 + fr.Length
		}
		if total != len(raw) {
			t.Fatalf("frames account for %d of %d bytes", total, len(raw))
		}
		if _, err := json.Marshal(p); err != nil {
			t.Fatal(err)
		}
	})
}

// FuzzCapturer checks that chunking never changes the capture.
func FuzzCapturer(f *testing.F) {
	f.Add(h2test.Chrome(), uint8(1))
	f.Add(h2test.FirefoxLegacy(), uint8(13))
	f.Add([]byte("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n\x00\x00\x00\x00\x00"), uint8(2))
	f.Fuzz(func(t *testing.T, in []byte, chunk uint8) {
		step := int(chunk%32) + 1
		a, b := h2cap.NewCapturer(4096), h2cap.NewCapturer(4096)
		a.Write(in)
		for rest := in; len(rest) > 0; {
			n := min(step, len(rest))
			b.Write(rest[:n])
			rest = rest[n:]
		}
		if a.Status() != b.Status() || !bytes.Equal(a.Bytes(), b.Bytes()) {
			t.Fatalf("chunking changed the capture: %q vs %q", a.Status(), b.Status())
		}
		if len(a.Bytes()) > 4096 || !bytes.HasPrefix(in, a.Bytes()) {
			t.Fatalf("capture is not a bounded prefix of the input")
		}
		if a.Status() == h2cap.StatusComplete || a.Status() == h2cap.StatusTruncated {
			if _, err := h2cap.ParsePreface(a.Bytes()); err != nil {
				t.Fatalf("capture does not parse: %v", err)
			}
		}
	})
}
