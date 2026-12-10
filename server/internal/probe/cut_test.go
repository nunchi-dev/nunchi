package probe

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"
)

// The JSON form of what CutString keeps never exceeds the limit, whatever the input: the cases
// are the characters encoding/json expands (to two or six bytes) and plain text around them.
func TestCutStringBoundsTheJSONForm(t *testing.T) {
	inputs := []string{
		"",
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
		strings.Repeat("a", 5000),
		strings.Repeat("<", 5000),
		strings.Repeat("\"\\", 5000),
		strings.Repeat("\xff", 5000),
		strings.Repeat("a\xff", 5000),
		strings.Repeat("\x01\t\n", 5000),
		strings.Repeat(" é한🙂&", 2000),
		strings.Repeat("한", 341) + "\xed\x95", // ends inside a character
	}
	for _, max := range []int{0, 1, 5, 6, 64, 1024} {
		for _, in := range inputs {
			out, cut := CutString(in, max)
			enc, err := json.Marshal(out)
			if err != nil {
				t.Fatal(err)
			}
			if got := len(enc) - 2; got > max {
				t.Errorf("max %d: kept %d JSON bytes of %.20q", max, got, in)
			}
			if !strings.HasPrefix(in, out) {
				t.Errorf("max %d: %.20q is not a prefix of the input", max, out)
			}
			if rest := in[len(out):]; len(rest) > 0 && !utf8.RuneStart(rest[0]) {
				t.Errorf("max %d: cut inside a character of %.20q", max, in)
			}
			if (cut != nil) != (out != in) {
				t.Errorf("max %d: cut = %v for %.20q kept as %.20q", max, cut, in, out)
			}
			if cut != nil {
				sum := sha256.Sum256([]byte(in))
				if cut.Size != len(in) || cut.SHA256 != hex.EncodeToString(sum[:]) {
					t.Errorf("max %d: cut %+v does not describe %.20q", max, cut, in)
				}
			}
		}
	}
}

// A value that fits is kept whole, to the byte, and nothing is noted.
func TestCutsNoteOnlyWhatWasCut(t *testing.T) {
	var cuts Cuts
	ua := "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"
	if got := cuts.String("headers.user-agent", ua, 1024); got != ua || cuts != nil {
		t.Fatalf("a short value was changed or noted: %q %v", got, cuts)
	}
	long := strings.Repeat("x", 2000)
	if got := cuts.String("path", long, 512); got != long[:512] {
		t.Fatalf("kept %d bytes", len(got))
	}
	if c, ok := cuts["path"]; !ok || c.Size != 2000 || len(c.SHA256) != 64 || len(cuts) != 1 {
		t.Fatalf("cuts = %+v", cuts)
	}
}
