package h2cap

import (
	"errors"
	"fmt"
	"strings"

	"golang.org/x/net/http2/hpack"
)

// FrameInfo is the header of one captured frame.
type FrameInfo struct {
	Type     uint8  `json:"type"`
	Flags    uint8  `json:"flags"`
	StreamID uint32 `json:"streamId"`
	Length   int    `json:"length"`
}

// Setting is one SETTINGS parameter.
type Setting struct {
	ID    uint16 `json:"id"`
	Value uint32 `json:"value"`
}

// SettingsFrame is one SETTINGS frame with its parameters in wire order.
type SettingsFrame struct {
	Ack      bool      `json:"ack"`
	Settings []Setting `json:"settings"`
}

// WindowUpdate is one WINDOW_UPDATE frame.
type WindowUpdate struct {
	StreamID  uint32 `json:"streamId"`
	Increment uint32 `json:"increment"`
}

// Priority is RFC 7540 priority information. Weight is the wire value (0-255, weight minus one).
type Priority struct {
	StreamID  uint32 `json:"streamId"`
	Exclusive bool   `json:"exclusive"`
	DependsOn uint32 `json:"dependsOn"`
	Weight    uint8  `json:"weight"`
}

// HeaderField is one decoded header field in wire order.
type HeaderField struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// Representation describes how one header field was encoded (RFC 7541, section 6).
type Representation struct {
	// Kind is "indexed", "incremental", "without-indexing", "never-indexed" or "size-update".
	Kind string `json:"kind"`
	// Index is the static or dynamic table index of the field or its name; 0 for a literal name.
	Index uint64 `json:"index"`
	// NameHuffman and ValueHuffman report Huffman-coded string literals.
	NameHuffman  bool `json:"nameHuffman,omitempty"`
	ValueHuffman bool `json:"valueHuffman,omitempty"`
}

// MaxHeaderFields and MaxHeaderListSize bound the decoded fields of the captured header block.
// HPACK lets one byte stand for a field of the dynamic table, so the fields of a 64 KiB capture
// could otherwise take hundreds of megabytes once decoded. The size is that of RFC 7541, section
// 4.1: name, value and 32 bytes per field. A browser sends each cookie as a field of its own, and
// other fields after them, so the last cookies are left out first: Fields lists, in wire order,
// the fields besides them up to either limit and as many cookies as then fit, and FieldsOmitted
// counts the rest. Representations lists at most MaxHeaderFields, and
// RepresentationsOmitted counts the rest. PseudoHeaderOrder has bounds of its own, so that a long
// value, such as a request path, hides none of the order: it names at most maxPseudoHeaders
// pseudo-headers, each up to maxPseudoHeaderName bytes.
const (
	MaxHeaderFields   = 256
	MaxHeaderListSize = 16 << 10

	maxPseudoHeaders    = 32
	maxPseudoHeaderName = 64
)

// HeaderBlock is the first request's header block (HEADERS plus CONTINUATION frames).
type HeaderBlock struct {
	StreamID  uint32 `json:"streamId"`
	EndStream bool   `json:"endStream"`
	// Priority is set when the HEADERS frame carried the PRIORITY flag.
	Priority               *Priority        `json:"priority"`
	Fields                 []HeaderField    `json:"fields"`
	FieldsOmitted          int              `json:"fieldsOmitted,omitempty"`
	Representations        []Representation `json:"representations"`
	RepresentationsOmitted int              `json:"representationsOmitted,omitempty"`
	// PseudoHeaderOrder lists the pseudo-header names in wire order (":method", ":authority", ...).
	PseudoHeaderOrder []string `json:"pseudoHeaderOrder"`
	// Complete is false when the capture ended before END_HEADERS.
	Complete bool `json:"complete"`
}

// Preface is a decoded HTTP/2 client preface capture.
type Preface struct {
	Frames        []FrameInfo     `json:"frames"`
	Settings      []SettingsFrame `json:"settings"`
	WindowUpdates []WindowUpdate  `json:"windowUpdates"`
	Priorities    []Priority      `json:"priorities"`
	Headers       *HeaderBlock    `json:"headers"`
	// TrailingBytes counts bytes after the last whole frame (an incomplete frame).
	TrailingBytes int `json:"trailingBytes"`
	// Errors lists decoding problems that did not stop the parse (malformed frame payloads).
	Errors []string `json:"errors"`
}

// FirstSettings returns the first non-ACK SETTINGS frame, or nil.
func (p *Preface) FirstSettings() *SettingsFrame {
	for i := range p.Settings {
		if !p.Settings[i].Ack {
			return &p.Settings[i]
		}
	}
	return nil
}

// ParsePreface decodes a capture: the client preface followed by whole frames.
func ParsePreface(raw []byte) (*Preface, error) {
	if !strings.HasPrefix(string(raw), ClientPreface) {
		return nil, ErrNoPreface
	}
	p := &Preface{
		Frames: []FrameInfo{}, Settings: []SettingsFrame{}, WindowUpdates: []WindowUpdate{},
		Priorities: []Priority{}, Errors: []string{},
	}
	rest := raw[len(ClientPreface):]
	var block []byte // header block fragments of the first request
	var blockDone bool
	for len(rest) >= frameHeaderLen {
		length := int(rest[0])<<16 | int(rest[1])<<8 | int(rest[2])
		if len(rest) < frameHeaderLen+length {
			break
		}
		f := FrameInfo{
			Type: rest[3], Flags: rest[4], Length: length,
			StreamID: (uint32(rest[5])<<24 | uint32(rest[6])<<16 | uint32(rest[7])<<8 | uint32(rest[8])) & 0x7fffffff,
		}
		payload := rest[frameHeaderLen : frameHeaderLen+length]
		rest = rest[frameHeaderLen+length:]
		p.Frames = append(p.Frames, f)
		if err := p.decodeFrame(f, payload, &block, &blockDone); err != nil {
			p.Errors = append(p.Errors, err.Error())
		}
	}
	p.TrailingBytes = len(rest)
	if p.Headers != nil {
		p.decodeHeaderBlock(block)
	}
	return p, nil
}

func (p *Preface) decodeFrame(f FrameInfo, payload []byte, block *[]byte, blockDone *bool) error {
	switch f.Type {
	case FrameSettings:
		if len(payload)%6 != 0 {
			return fmt.Errorf("SETTINGS length %d is not a multiple of 6", len(payload))
		}
		sf := SettingsFrame{Ack: f.Flags&FlagAck != 0, Settings: []Setting{}}
		for i := 0; i < len(payload); i += 6 {
			sf.Settings = append(sf.Settings, Setting{
				ID:    uint16(payload[i])<<8 | uint16(payload[i+1]),
				Value: uint32(payload[i+2])<<24 | uint32(payload[i+3])<<16 | uint32(payload[i+4])<<8 | uint32(payload[i+5]),
			})
		}
		p.Settings = append(p.Settings, sf)
	case FrameWindowUpdate:
		if len(payload) != 4 {
			return fmt.Errorf("WINDOW_UPDATE length %d", len(payload))
		}
		p.WindowUpdates = append(p.WindowUpdates, WindowUpdate{
			StreamID:  f.StreamID,
			Increment: (uint32(payload[0])<<24 | uint32(payload[1])<<16 | uint32(payload[2])<<8 | uint32(payload[3])) & 0x7fffffff,
		})
	case FramePriority:
		if len(payload) != 5 {
			return fmt.Errorf("PRIORITY length %d", len(payload))
		}
		p.Priorities = append(p.Priorities, priority(f.StreamID, payload))
	case FrameHeaders:
		if p.Headers != nil {
			return nil // only the first request is decoded
		}
		h := &HeaderBlock{StreamID: f.StreamID, EndStream: f.Flags&FlagEndStream != 0}
		p.Headers = h
		pad := 0
		if f.Flags&FlagPadded != 0 {
			if len(payload) < 1 {
				return errors.New("HEADERS padding length missing")
			}
			pad = int(payload[0])
			payload = payload[1:]
		}
		if f.Flags&FlagPriority != 0 {
			if len(payload) < 5 {
				return errors.New("HEADERS priority truncated")
			}
			pr := priority(f.StreamID, payload)
			h.Priority = &pr
			payload = payload[5:]
		}
		if pad > len(payload) {
			return errors.New("HEADERS padding exceeds the payload")
		}
		*block = append(*block, payload[:len(payload)-pad]...)
		*blockDone = f.Flags&FlagEndHeaders != 0
		h.Complete = *blockDone
	case FrameContinuation:
		if p.Headers == nil || *blockDone || f.StreamID != p.Headers.StreamID {
			return nil
		}
		*block = append(*block, payload...)
		*blockDone = f.Flags&FlagEndHeaders != 0
		p.Headers.Complete = *blockDone
	}
	return nil
}

func priority(stream uint32, b []byte) Priority {
	dep := uint32(b[0])<<24 | uint32(b[1])<<16 | uint32(b[2])<<8 | uint32(b[3])
	return Priority{StreamID: stream, Exclusive: dep&0x80000000 != 0, DependsOn: dep & 0x7fffffff, Weight: b[4]}
}

// decodeHeaderBlock decodes the first header block with a fresh HPACK decoder; it is the first
// block of the connection, so the dynamic table starts empty.
func (p *Preface) decodeHeaderBlock(block []byte) {
	h := p.Headers
	h.Fields = []HeaderField{}
	h.PseudoHeaderOrder = []string{}
	fields := fieldLists{}
	dec := hpack.NewDecoder(4096, func(f hpack.HeaderField) {
		if strings.HasPrefix(f.Name, ":") && len(h.PseudoHeaderOrder) < maxPseudoHeaders {
			h.PseudoHeaderOrder = append(h.PseudoHeaderOrder, f.Name[:min(len(f.Name), maxPseudoHeaderName)])
		}
		fields.add(HeaderField{Name: f.Name, Value: f.Value})
	})
	dec.SetEmitEnabled(true)
	if _, err := dec.Write(block); err != nil {
		p.Errors = append(p.Errors, "hpack: "+err.Error())
	} else if h.Complete {
		if err := dec.Close(); err != nil {
			p.Errors = append(p.Errors, "hpack: "+err.Error())
		}
	}
	h.Fields, h.FieldsOmitted = fields.merge()
	reps, omitted, err := representations(block)
	if err != nil {
		p.Errors = append(p.Errors, "hpack representations: "+err.Error())
	}
	h.Representations, h.RepresentationsOmitted = reps, omitted
}

// fieldLists collects the fields of a header block within MaxHeaderFields and MaxHeaderListSize:
// its cookies, and the others.
type fieldLists struct {
	n       int // fields added
	cookies fieldList
	others  fieldList
}

// fieldList is the first fields of one kind, with their places in the block. Once one does not
// fit, none after it is taken.
type fieldList struct {
	fields []HeaderField
	at     []int
	size   int // of every field offered
}

func fieldSize(f HeaderField) int { return len(f.Name) + len(f.Value) + 32 }

func (l *fieldLists) add(f HeaderField) {
	list := &l.others
	if f.Name == "cookie" {
		list = &l.cookies
	}
	list.size += fieldSize(f)
	if len(list.fields) < MaxHeaderFields && list.size <= MaxHeaderListSize {
		list.fields, list.at = append(list.fields, f), append(list.at, l.n)
	}
	l.n++
}

// merge returns the fields that are kept, in the block's order, and how many are not.
func (l *fieldLists) merge() (kept []HeaderField, omitted int) {
	size := 0
	for _, f := range l.others.fields {
		size += fieldSize(f)
	}
	kept = make([]HeaderField, 0, len(l.others.fields)+len(l.cookies.fields))
	cookies := 0 // that fit beside the others
	for _, f := range l.cookies.fields {
		if size += fieldSize(f); size > MaxHeaderListSize || len(l.others.fields)+cookies >= MaxHeaderFields {
			break
		}
		cookies++
	}
	next := 0 // of the others
	for i, f := range l.cookies.fields[:cookies] {
		for ; next < len(l.others.fields) && l.others.at[next] < l.cookies.at[i]; next++ {
			kept = append(kept, l.others.fields[next])
		}
		kept = append(kept, f)
	}
	kept = append(kept, l.others.fields[next:]...)
	return kept, l.n - len(kept)
}

// representations lists how the fields of an HPACK block are encoded, without decoding strings:
// the first MaxHeaderFields, and how many more there are.
func representations(block []byte) (out []Representation, omitted int, err error) {
	out = []Representation{}
	for len(block) > 0 {
		b := block[0]
		var r Representation
		var prefix uint8
		switch {
		case b&0x80 != 0:
			r.Kind, prefix = "indexed", 7
		case b&0xc0 == 0x40:
			r.Kind, prefix = "incremental", 6
		case b&0xe0 == 0x20:
			r.Kind, prefix = "size-update", 5
		case b&0xf0 == 0x10:
			r.Kind, prefix = "never-indexed", 4
		default:
			r.Kind, prefix = "without-indexing", 4
		}
		idx, n, err := hpackInt(block, prefix)
		if err != nil {
			return out, omitted, err
		}
		block = block[n:]
		r.Index = idx
		if r.Kind != "indexed" && r.Kind != "size-update" {
			if idx == 0 {
				huff, n, err := hpackString(block)
				if err != nil {
					return out, omitted, err
				}
				r.NameHuffman = huff
				block = block[n:]
			}
			huff, n, err := hpackString(block)
			if err != nil {
				return out, omitted, err
			}
			r.ValueHuffman = huff
			block = block[n:]
		}
		if len(out) < MaxHeaderFields {
			out = append(out, r)
		} else {
			omitted++
		}
	}
	return out, omitted, nil
}

var errHPACKTruncated = errors.New("truncated")

// hpackInt decodes an HPACK integer with an n-bit prefix (RFC 7541, section 5.1).
func hpackInt(b []byte, n uint8) (uint64, int, error) {
	if len(b) == 0 {
		return 0, 0, errHPACKTruncated
	}
	max := uint64(1)<<n - 1
	v := uint64(b[0]) & max
	if v < max {
		return v, 1, nil
	}
	var shift uint
	for i := 1; i < len(b); i++ {
		if shift > 56 {
			return 0, 0, errors.New("integer overflow")
		}
		v += uint64(b[i]&0x7f) << shift
		shift += 7
		if b[i]&0x80 == 0 {
			return v, i + 1, nil
		}
	}
	return 0, 0, errHPACKTruncated
}

// hpackString skips a string literal and reports whether it is Huffman-coded.
func hpackString(b []byte) (bool, int, error) {
	if len(b) == 0 {
		return false, 0, errHPACKTruncated
	}
	huff := b[0]&0x80 != 0
	length, n, err := hpackInt(b, 7)
	if err != nil {
		return false, 0, err
	}
	if uint64(len(b)-n) < length {
		return false, 0, errHPACKTruncated
	}
	return huff, n + int(length), nil
}
