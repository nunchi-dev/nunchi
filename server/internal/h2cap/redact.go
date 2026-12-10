package h2cap

import (
	"bytes"
	"strings"

	"golang.org/x/net/http2/hpack"

	"github.com/nunchi-dev/nunchi/server/internal/h1cap"
)

// Redact applies p to every header block of a capture (the client preface and whole frames) and
// returns a copy, with the h1cap.Report of what it replaced. A replaced character becomes
// h1cap.Placeholder in a literal that is not Huffman-coded. In a Huffman-coded literal
// huffmanFill writes the replaced characters from their number and the literal's length alone,
// never from the characters themselves. Every string, frame and block therefore keeps its length,
// and the HPACK dynamic table its sizes: the capture decodes as before, with only the replaced
// values changed, and frame sizes, representations and field order stay as sent.
//
// A header block that cannot be decoded (malformed, or cut off by the end of the capture) may hold
// a credential that cannot be located. It is dropped together with everything after it, as is a
// trailing partial frame; dropped counts the bytes removed, and the report leaves out the values
// of a dropped block.
func Redact(raw []byte, p h1cap.Policy) (out []byte, report h1cap.Report, dropped int) {
	out = bytes.Clone(raw)
	if !bytes.HasPrefix(out, []byte(ClientPreface)) {
		return out, report, 0
	}
	var emitted []hpack.HeaderField
	dec := hpack.NewDecoder(4096, func(f hpack.HeaderField) { emitted = append(emitted, f) })
	pos := len(ClientPreface)
	for pos+frameHeaderLen <= len(out) {
		length := int(out[pos])<<16 | int(out[pos+1])<<8 | int(out[pos+2])
		if pos+frameHeaderLen+length > len(out) {
			break
		}
		switch out[pos+3] {
		case FrameHeaders:
			frags, next, ok := headerBlock(out, pos)
			before := report // to leave out the values of a block that does not decode
			if ok {
				emitted = emitted[:0]
				ok = redactBlock(out, frags, dec, &emitted, p, &report)
			}
			if !ok {
				return out[:pos], before, len(out) - pos
			}
			pos = next
		case FrameContinuation: // outside a block: nothing can decode it
			return out[:pos], report, len(out) - pos
		default:
			pos += frameHeaderLen + length
		}
	}
	if pos < len(out) {
		return out[:pos], report, len(out) - pos
	}
	return out, report, 0
}

func streamID(b []byte, pos int) uint32 {
	return (uint32(b[pos+5])<<24 | uint32(b[pos+6])<<16 | uint32(b[pos+7])<<8 | uint32(b[pos+8])) & 0x7fffffff
}

// headerBlock returns the fragments of the header block that starts with the HEADERS frame at
// pos, and the position after its last frame. ok is false when the block is malformed or ends
// before END_HEADERS.
func headerBlock(b []byte, pos int) (frags [][2]int, next int, ok bool) {
	stream := streamID(b, pos)
	for first := true; ; first = false {
		if pos+frameHeaderLen > len(b) {
			return nil, 0, false
		}
		length := int(b[pos])<<16 | int(b[pos+1])<<8 | int(b[pos+2])
		typ, flags := b[pos+3], b[pos+4]
		from, end := pos+frameHeaderLen, pos+frameHeaderLen+length
		if end > len(b) {
			return nil, 0, false
		}
		switch {
		case first:
			pad := 0
			if flags&FlagPadded != 0 {
				if from >= end {
					return nil, 0, false
				}
				pad = int(b[from])
				from++
			}
			if flags&FlagPriority != 0 {
				from += 5
			}
			if from > end-pad {
				return nil, 0, false
			}
			end -= pad
		case typ != FrameContinuation || streamID(b, pos) != stream:
			return nil, 0, false
		}
		frags = append(frags, [2]int{from, end})
		pos = pos + frameHeaderLen + length
		if flags&FlagEndHeaders != 0 {
			return frags, pos, true
		}
	}
}

// literal is one representation of an HPACK block.
type literal struct {
	emits  bool // it emits a field (every representation but a table size update)
	value  bool // a value string literal follows
	off, n int  // the value string's bytes in the block
	huff   bool
}

// literals walks the representations of a header block.
func literals(block []byte) ([]literal, error) {
	var out []literal
	for pos := 0; pos < len(block); {
		b := block[pos]
		r := literal{emits: true}
		var prefix uint8
		switch {
		case b&0x80 != 0:
			prefix = 7 // indexed field
		case b&0xc0 == 0x40:
			prefix, r.value = 6, true // literal with incremental indexing
		case b&0xe0 == 0x20:
			prefix, r.emits = 5, false // dynamic table size update
		default:
			prefix, r.value = 4, true // literal without indexing or never indexed
		}
		idx, n, err := hpackInt(block[pos:], prefix)
		if err != nil {
			return nil, err
		}
		pos += n
		if r.value {
			if idx == 0 { // a literal name
				_, n, err := hpackString(block[pos:])
				if err != nil {
					return nil, err
				}
				pos += n
			}
			huff, n, err := hpackString(block[pos:])
			if err != nil {
				return nil, err
			}
			_, prefixLen, _ := hpackInt(block[pos:], 7)
			r.huff, r.off, r.n = huff, pos+prefixLen, n-prefixLen
			pos += n
		}
		out = append(out, r)
	}
	return out, nil
}

// redactBlock decodes one header block (dec keeps the dynamic table across blocks), rewrites the
// covered value literals in out, where frags locates the block's bytes, and adds them to report.
// It reports whether the block decoded.
func redactBlock(out []byte, frags [][2]int, dec *hpack.Decoder, emitted *[]hpack.HeaderField, p h1cap.Policy, report *h1cap.Report) bool {
	size := 0
	for _, f := range frags {
		size += f[1] - f[0]
	}
	block, where := make([]byte, 0, size), make([]int, 0, size)
	for _, f := range frags {
		block = append(block, out[f[0]:f[1]]...)
		for i := f[0]; i < f[1]; i++ {
			where = append(where, i)
		}
	}
	if _, err := dec.Write(block); err != nil {
		return false
	}
	if err := dec.Close(); err != nil {
		return false
	}
	reps, err := literals(block)
	if err != nil {
		return false
	}
	i := 0
	for _, r := range reps {
		if !r.emits {
			continue
		}
		if i >= len(*emitted) {
			return false
		}
		f := (*emitted)[i]
		i++
		if !r.value {
			continue // an indexed field holds no string
		}
		fill := h1cap.Fill(nil)
		if r.huff {
			fill = huffmanFill(r.n)
		}
		value := f.Value
		switch {
		case f.Name == ":path":
			value = p.RedactTarget(":path", f.Value, fill, report)
		case p.Applies(f.Name):
			value = p.RedactValue(f.Name, f.Value, fill, report)
		}
		if value == f.Value {
			continue // nothing replaced, or the same bytes: a decoded literal's coding is canonical
		}
		enc := []byte(value)
		if r.huff {
			enc = hpack.AppendHuffmanString(nil, value)
		}
		if len(enc) != r.n {
			return false // cannot happen: every fill keeps the literal's length
		}
		for k, c := range enc {
			out[where[r.off+k]] = c
		}
	}
	return i == len(*emitted)
}

// huffmanFill returns the h1cap.Fill of a Huffman-coded literal of n bytes. A placeholder per
// character with the code length of the character it replaces would keep the code-length class
// of every replaced character, about a bit and a half of each, enough to test guesses of a
// low-entropy secret against. huffmanFill depends only on what the layout needs: the number of
// characters replaced, which the HPACK dynamic table counts, and the literal's n bytes, which its
// length prefix states, given the bits of the characters kept. It fills the characters of all the
// spans in order with at most two placeholders (see fillPlan).
func huffmanFill(n int) h1cap.Fill {
	return func(b []byte, spans [][2]int) {
		kept, count, prev := 0, 0, 0
		for _, s := range spans {
			kept += codeBitsOf(b[prev:s[0]])
			count += s[1] - s[0]
			prev = s[1]
		}
		kept += codeBitsOf(b[prev:])
		short, long, nLong := fillPlan(kept, count, n)
		i := 0
		for _, s := range spans {
			for k := s[0]; k < s[1]; k++ {
				b[k] = short
				if i >= count-nLong {
					b[k] = long
				}
				i++
			}
		}
	}
}

// fillPlan chooses the placeholders of count characters that fill a Huffman-coded literal of n
// bytes whose other characters take kept bits: count-nLong characters with the code length of
// short, followed by nLong with the next code length, long. The bits of the literal must again lie
// in (8n-8, 8n], the EOS padding taking the at most 7 bits left. Starting from the shortest
// codes, every character is lengthened to the longest code length that keeps all of them within
// the bits needed, and the last ones take the next length until the bits are enough. Successive
// code lengths are at most 4 bits apart, so the bits end at most 3 past the least that fits,
// within the 8 that a byte allows. A literal the decoder accepted, whose padding is at most 7
// bits, always leaves such a fit; were there none, the literal would change length and the caller
// would drop the block. Replaced characters whose codes take at most 6 bits, such as hex digits,
// get only '0' and '_': word characters, so a Target pattern finds the same word boundaries in
// the result.
func fillPlan(kept, count, n int) (short, long byte, nLong int) {
	need := 8*n - 7 - kept - codeLengths[0]*count // bits beyond the shortest codes, at least
	a := 0
	for a+1 < len(codeLengths) && (codeLengths[a+1]-codeLengths[0])*count <= need {
		a++
	}
	short = placeholders[codeLengths[a]]
	rest := need - (codeLengths[a]-codeLengths[0])*count
	if rest <= 0 || a+1 == len(codeLengths) {
		return short, short, 0
	}
	step := codeLengths[a+1] - codeLengths[a]
	return short, placeholders[codeLengths[a+1]], (rest + step - 1) / step
}

// codeBits holds the length in bits of the HPACK Huffman code of every byte.
var codeBits = func() (m [256]int) {
	for c := range 256 {
		// Eight copies make whole bytes: their encoded length in bytes is the code length in bits.
		m[c] = int(hpack.HuffmanEncodeLength(string(bytes.Repeat([]byte{byte(c)}, 8))))
	}
	return m
}()

// codeBitsOf returns the length in bits of the HPACK Huffman coding of b, without padding.
func codeBitsOf(b []byte) (n int) {
	for _, c := range b {
		n += codeBits[c]
	}
	return n
}

// placeholderPreference orders the printable characters a Huffman-coded placeholder may be.
const placeholderPreference = "x0_*!|#$~^`<{&'+-.ABCDEFGHIJKLMNOPQRSTUVWYZabcdefghijklmnopqrstuvwz123456789%/:?[]()>}@"

// notPlaceholders are the bytes a placeholder must never be: whitespace and line breaks, which
// RedactValue trims or takes for the end of an Authorization scheme, and the separators of
// cookies and header values. A second Redact would read such a placeholder as structure and
// replace something else, such as the scheme.
const notPlaceholders = " \t\r\n\v\f;,=\""

// placeholders maps every HPACK Huffman code length to the character a fill writes where it needs
// a code of that length, and lengths no code has to zero: h1cap.Placeholder for 7 bits, the first
// match in placeholderPreference otherwise, and for code lengths no printable character has, the
// lowest byte with that length that is not in notPlaceholders: 0x8e for 24 bits, whose lowest is
// HTAB, and 0x16 for 30 bits, whose others are LF and CR.
var placeholders = func() (m [31]byte) {
	for _, c := range []byte(placeholderPreference) {
		if m[codeBits[c]] == 0 {
			m[codeBits[c]] = c
		}
	}
	for c := range 256 {
		if m[codeBits[c]] == 0 && strings.IndexByte(notPlaceholders, byte(c)) < 0 {
			m[codeBits[c]] = byte(c)
		}
	}
	return m
}()

// codeLengths lists the HPACK Huffman code lengths in increasing order: 5 to 8, 10 to 15, 19 to
// 28 and 30 bits.
var codeLengths = func() (l []int) {
	for n, c := range placeholders {
		if c != 0 {
			l = append(l, n)
		}
	}
	return l
}()
