package h2cap

import (
	"strings"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/h1cap"
)

// Every HPACK Huffman code length has a placeholder with a code of that length, and none is
// whitespace, a line break or a separator.
func TestPlaceholders(t *testing.T) {
	lengths := map[int]bool{}
	for c := range 256 {
		lengths[codeBits[c]] = true
	}
	if len(codeLengths) != len(lengths) {
		t.Fatalf("code lengths %v, want the %d lengths of the code", codeLengths, len(lengths))
	}
	for _, n := range codeLengths {
		if c := placeholders[n]; !lengths[n] || codeBits[c] != n || strings.IndexByte(notPlaceholders, c) >= 0 {
			t.Errorf("placeholder for %d bits: %#02x, whose code has %d bits", n, c, codeBits[c])
		}
	}
	for bits, want := range map[int]byte{5: '0', 7: h1cap.Placeholder, 24: 0x8e, 30: 0x16} {
		if placeholders[bits] != want {
			t.Errorf("placeholder for %d bits = %#02x, want %#02x", bits, placeholders[bits], want)
		}
	}
}

// fillPlan fits every literal an encoder can produce: for any number of replaced characters, any
// total their code lengths can make and any bits of the characters kept, the fill takes the bytes
// the literal took.
func TestFillPlanKeepsTheByteCount(t *testing.T) {
	totals := map[int]bool{0: true} // the totals that count code lengths can make
	for count := 1; count <= 12; count++ {
		next := map[int]bool{}
		for total := range totals {
			for _, n := range codeLengths {
				next[total+n] = true
			}
		}
		totals = next
		for kept := range 64 {
			for total := range totals {
				n := (kept + total + 7) / 8
				short, long, nLong := fillPlan(kept, count, n)
				bits := kept + (count-nLong)*codeBits[short] + nLong*codeBits[long]
				if nLong < 0 || nLong > count || bits <= 8*n-8 || bits > 8*n {
					t.Fatalf("%d characters of %d bits after %d kept bits: %d of %#02x and %d of %#02x take %d bits, not %d bytes",
						count, total, kept, count-nLong, short, nLong, long, bits, n)
				}
			}
		}
	}
}
