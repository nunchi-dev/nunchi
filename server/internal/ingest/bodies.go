package ingest

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

// A request body costs far more memory and time to parse than to send: a few KiB of gzip can hold
// millions of JSON values. So a payload is parsed only for a session that the server issued its
// nonce to, which is read from the body first without keeping any of it (peekPayload). What one
// network makes the server read is bounded by the decompressed bytes (Rates.InflatedPerPrefix).

// errBodyTooLarge reports a body that decompresses to more than its limit.
var errBodyTooLarge = errors.New("the decompressed body is too large")

// requestBody is a request body as it was sent.
type requestBody struct {
	wire []byte
	gz   bool
	max  int64 // of the decompressed bytes
}

// readWire reads a request body without decompressing it: at most wireMax bytes of a gzip body
// (Content-Encoding: gzip, or gzip magic bytes as sendBeacon cannot set headers), or inflatedMax
// bytes of any other.
func readWire(r *http.Request, wireMax, inflatedMax int64) (*requestBody, error) {
	limit := max(wireMax, inflatedMax)
	if r.ContentLength > limit {
		return nil, fail(http.StatusRequestEntityTooLarge, "too-large", "body of %d bytes exceeds %d", r.ContentLength, limit)
	}
	wire, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		return nil, fail(http.StatusBadRequest, "bad-body", "%v", err)
	}
	b := &requestBody{wire: wire, max: inflatedMax}
	b.gz = r.Header.Get("Content-Encoding") == "gzip" || bytes.HasPrefix(wire, []byte{0x1f, 0x8b})
	if b.gz {
		limit = wireMax
	} else {
		limit = inflatedMax
	}
	if int64(len(wire)) > limit {
		return nil, fail(http.StatusRequestEntityTooLarge, "too-large", "body exceeds %d bytes as it was sent", limit)
	}
	return b, nil
}

// open returns a reader of the decompressed body, which ends with errBodyTooLarge past its limit.
func (b *requestBody) open() (io.Reader, error) {
	var r io.Reader = bytes.NewReader(b.wire)
	if b.gz {
		zr, err := gzip.NewReader(r)
		if err != nil {
			return nil, err
		}
		r = zr
	}
	return &limitReader{r: r, left: b.max}, nil
}

// bytes returns the decompressed body, which holds about size bytes.
func (b *requestBody) bytes(size int64) ([]byte, error) {
	if !b.gz {
		return b.wire, nil
	}
	r, err := b.open()
	if err != nil {
		return nil, b.problem(err)
	}
	buf := bytes.NewBuffer(make([]byte, 0, size+bytes.MinRead))
	if _, err := buf.ReadFrom(r); err != nil {
		return nil, b.problem(err)
	}
	return buf.Bytes(), nil
}

// problem is the answer to a body that cannot be read.
func (b *requestBody) problem(err error) error {
	var refused *httpError
	switch {
	case errors.As(err, &refused):
		return err
	case errors.Is(err, errBodyTooLarge):
		return fail(http.StatusRequestEntityTooLarge, "too-large", "decompressed body exceeds %d bytes", b.max)
	}
	return fail(http.StatusBadRequest, "bad-encoding", "%v", err)
}

type limitReader struct {
	r    io.Reader
	left int64
}

func (l *limitReader) Read(p []byte) (int, error) {
	if l.left < 0 {
		return 0, errBodyTooLarge
	}
	if int64(len(p)) > l.left+1 {
		p = p[:l.left+1]
	}
	n, err := l.r.Read(p)
	if l.left -= int64(n); l.left < 0 {
		return 0, errBodyTooLarge
	}
	return n, err
}

// meter charges the bytes that are read through it, in steps of meterStep, the last ones too when
// the reading ends or fails. It ends with the error of a charge.
type meter struct {
	r       io.Reader
	charge  func(n int64) error
	pending int64
}

const meterStep = 256 << 10

func (m *meter) Read(p []byte) (int, error) {
	n, err := m.r.Read(p)
	m.pending += int64(n)
	if m.pending >= meterStep || err != nil && m.pending > 0 {
		pending := m.pending
		m.pending = 0
		if cerr := m.charge(pending); cerr != nil {
			return 0, cerr
		}
	}
	return n, err
}

// payloadPeek is what peekPayload reads of a payload.
type payloadPeek struct {
	sid, nonce, payloadID string
	size                  int64 // of the decompressed body
}

// peekPayload reads the session id, the nonce and the id of a payload, the last of each that the
// body's object names, and counts the body's bytes. It keeps no more of the body than these. They are ""
// when they are not strings of a usable length. The body need not be valid JSON: what is read
// decides only whether the body is parsed, and the parsed payload is checked again.
func peekPayload(r io.Reader) (payloadPeek, error) {
	const longest = 1024 // bytes of a member name or value as it is written
	var (
		out        payloadPeek
		buf        = make([]byte, 32<<10)
		token      []byte // the string being read, at the top level
		name       string // the member whose value comes next
		depth      int
		inString   bool
		escaped    bool
		afterColon bool
	)
	set := func(v string) {
		switch name {
		case "sid":
			out.sid = v
		case "nonce":
			out.nonce = v
		case "payloadId":
			out.payloadID = v
		}
	}
	for {
		n, err := r.Read(buf)
		out.size += int64(n)
		for _, c := range buf[:n] {
			if inString {
				if depth == 1 && len(token) < longest {
					token = append(token, c)
				}
				switch {
				case escaped:
					escaped = false
				case c == '\\':
					escaped = true
				case c == '"':
					inString = false
					if depth != 1 {
						continue
					}
					var text string
					if len(token) >= longest || json.Unmarshal(token, &text) != nil {
						text = ""
					}
					if afterColon {
						set(text)
					} else {
						name = text
					}
				}
				continue
			}
			switch c {
			case ' ', '\t', '\r', '\n':
			case '"':
				inString, token = true, append(token[:0], c)
			case '{', '[':
				if depth == 1 && afterColon {
					set("")
				}
				depth++
			case '}', ']':
				depth--
			case ':':
				if depth == 1 {
					afterColon = true
				}
			case ',':
				if depth == 1 {
					afterColon = false
				}
			default:
				if depth == 1 && afterColon {
					set("")
				}
			}
		}
		if err == io.EOF {
			return out, nil
		}
		if err != nil {
			return payloadPeek{}, err
		}
	}
}

// parsePayload decompresses, checks and prepares a payload of peek.size bytes. It writes nothing.
// Of a member name that the body repeats, the last one counts, in what it returns and in what is
// stored (docs/specs/collect-payload.md).
func (s *Service) parsePayload(ctx context.Context, body *requestBody, peek payloadPeek, receivedAt time.Time) (*contract.CollectPayload, *preparedPayload, error) {
	// More at once than there are CPUs would not be done sooner, and take more memory.
	select {
	case s.parsing <- struct{}{}:
		defer func() { <-s.parsing }()
	case <-ctx.Done():
		return nil, nil, ctx.Err()
	}
	text, err := body.bytes(peek.size)
	if err != nil {
		return nil, nil, err
	}
	p, doc, err := s.decodePayload(text)
	if err != nil {
		return nil, nil, err
	}
	pp, err := s.preparePayload(ctx, p, doc, int64(len(text)), receivedAt)
	return p, pp, err
}

// decodePayload checks the text of a payload against the limits and the schema, and decodes it.
func (s *Service) decodePayload(text []byte) (*contract.CollectPayload, map[string]any, error) {
	invalid := func(format string, args ...any) error {
		return fail(http.StatusBadRequest, "invalid-payload", format, args...)
	}
	if err := canonjson.CheckDepth(text, MaxPayloadDepth); err != nil {
		return nil, nil, invalid("the payload is not I-JSON: %v", err)
	}
	dec := json.NewDecoder(bytes.NewReader(text))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return nil, nil, invalid("%v", err)
	}
	if len(bytes.TrimLeft(text[dec.InputOffset():], " \t\r\n")) > 0 {
		return nil, nil, invalid("data follows the payload")
	}
	// Everything below sees each number as the double it means, never as it is written.
	if err := roundNumbers(value); err != nil {
		return nil, nil, invalid("%v", err)
	}
	doc, _ := value.(map[string]any)
	if err := s.checkPayloadLimits(doc); err != nil {
		return nil, nil, err
	}
	if err := s.v.ValidateValue(SchemaCollectPayload, value); err != nil {
		return nil, nil, invalid("%v", err)
	}
	// The typed payload comes from the decoded one, in which no name is repeated: encoding/json
	// would mix the repeated arrays and objects of the text.
	once, err := canonjson.Marshal(doc)
	if err != nil {
		return nil, nil, invalid("%v", err)
	}
	p := &contract.CollectPayload{}
	if err := json.Unmarshal(once, p); err != nil {
		return nil, nil, invalid("%v", err)
	}
	return p, doc, nil
}
