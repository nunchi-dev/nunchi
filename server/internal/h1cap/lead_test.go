package h1cap

import (
	"bytes"
	"testing"
)

// Leading empty lines cost each Write only its new bytes: a client sending CR bytes one at a time
// up to the size limit makes the capture scan a linear number of bytes, not a quadratic one.
func TestLeadingEmptyLinesScanLinearly(t *testing.T) {
	for _, limit := range []int{DefaultMaxHead, 4 * DefaultMaxHead} {
		for _, b := range []byte{'\r', '\n', 'A'} {
			c := NewCapturer(limit)
			writes := 0
			for c.Status() == StatusPending {
				c.Write([]byte{b})
				writes++
			}
			if c.Status() != StatusTruncated || c.scanned > 4*writes+8 {
				t.Errorf("limit %d, byte %q: status %q after %d writes, %d bytes scanned", limit, b, c.Status(), writes, c.scanned)
			}
		}
	}
	// Leading empty lines are still skipped: the head after them is found.
	c := NewCapturer(0)
	in := append(bytes.Repeat([]byte("\r\n"), 100), "GET / HTTP/1.1\r\nHost: a\r\n\r\n"...)
	for i := range in {
		c.Write(in[i : i+1])
	}
	if c.Status() != StatusComplete || !bytes.Equal(c.Bytes(), in) {
		t.Errorf("status %q, capture %q", c.Status(), c.Bytes())
	}
}
