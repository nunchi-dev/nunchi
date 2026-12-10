package ingest

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

// A request body costs far more memory and time to parse than to send: a few KiB of gzip can hold
// millions of JSON values. So a payload is read once without keeping any of it (peekPayload), which
// counts its values and finds its session and nonce. It is parsed only when it holds at most
// Limits.MaxValues and the server issued its nonce to its session, and only so many values are
// parsed at once (gate), which bounds the memory. The time is measured (turn.go).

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
// bytes of any other. The request holds its bytes until it ends (request.hold).
func readWire(r *http.Request, wireMax, inflatedMax int64) (*requestBody, error) {
	b := &requestBody{max: inflatedMax, gz: r.Header.Get("Content-Encoding") == "gzip"}
	for ended := false; ; {
		b.gz = b.gz || bytes.HasPrefix(b.wire, []byte{0x1f, 0x8b})
		size, limit := int64(len(b.wire)), inflatedMax
		if b.gz {
			limit = wireMax
		}
		if size > limit || r.ContentLength > limit {
			return nil, fail(http.StatusRequestEntityTooLarge, "too-large", "the body exceeds %d bytes as it was sent", limit)
		}
		if ended {
			return b, nil
		}
		if size == int64(cap(b.wire)) {
			room := min(max(2*size, 16<<10), limit+1) // a byte past the limit shows that there is more
			if r.ContentLength >= size {
				room = min(room, r.ContentLength+1)
			}
			if err := requestOf(r.Context()).hold(room - size); err != nil {
				return nil, err
			}
			b.wire = append(make([]byte, 0, room), b.wire...)
		}
		n, err := r.Body.Read(b.wire[size:cap(b.wire)])
		b.wire = b.wire[:size+int64(n)]
		if ended = err == io.EOF; err != nil && !ended {
			return nil, fail(http.StatusBadRequest, "bad-body", "%v", err)
		}
	}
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
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return err
	case errors.Is(err, errTooManyValues):
		return fail(http.StatusRequestEntityTooLarge, "too-large", "%v", err)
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

// payloadPeek is what peekPayload reads of a payload.
type payloadPeek struct {
	sid, nonce, payloadID string
	// size is the bytes of the decompressed body, and values its JSON values, counted as the "{",
	// "[" and "," outside its strings. Every value but the first follows one of these.
	size, values int64
}

// peekPayload reads the session id, the nonce and the id of a payload, the last of each that the
// body's object names, and counts the body's bytes. It keeps no more of the body than these. They are ""
// when they are not strings of a usable length. The body need not be valid JSON: what is read
// decides only whether the body is parsed, and the parsed payload is checked again.
//
// The reading ends with errTooManyValues at more than maxValues, or with the error of ctx.
func peekPayload(ctx context.Context, r io.Reader, maxValues int64) (payloadPeek, error) {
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
				out.values++
			case '}', ']':
				depth--
			case ':':
				if depth == 1 {
					afterColon = true
				}
			case ',':
				out.values++
				if depth == 1 {
					afterColon = false
				}
			default:
				if depth == 1 && afterColon {
					set("")
				}
			}
		}
		switch {
		case out.values > maxValues:
			return payloadPeek{}, errTooManyValues
		case err == io.EOF:
			return out, nil
		case err != nil:
			return payloadPeek{}, err
		case ctx.Err() != nil:
			return payloadPeek{}, ctx.Err()
		}
	}
}

// errTooManyValues reports a payload of more JSON values than Limits.MaxValues.
var errTooManyValues = errors.New("the payload holds too many JSON values")

// parsedValues is how many JSON values are parsed at once, in all requests together.
const parsedValues = 4 * 400_000

// parseWeight is what parsing some JSON counts against parsedValues: its values, or, when it is
// longer than they explain, as many as the largest payload has for its bytes. The text, its
// strings and their copies take memory too.
func (l Limits) parseWeight(values, size int64) int64 {
	return max(values, size*l.MaxValues/l.MaxBody)
}

// gate admits work up to a total weight at once, in the order in which it came. A network has at
// most one piece of work here, inside or waiting, since each is of its turn.
type gate struct {
	mu          sync.Mutex
	free, total int64
	queue       []*gateWaiter
}

type gateWaiter struct {
	weight int64
	ready  chan struct{}
}

func newGate(total int64) *gate { return &gate{free: total, total: total} }

// enter waits until weight fits, and returns the function that gives it back, or the error of a
// cancelled ctx. Work heavier than the whole gate takes all of it.
func (g *gate) enter(ctx context.Context, weight int64) (leave func(), err error) {
	w := &gateWaiter{weight: min(max(weight, 1), g.total), ready: make(chan struct{})}
	leave = sync.OnceFunc(func() { g.leave(w.weight) })
	g.mu.Lock()
	g.queue = append(g.queue, w)
	g.admit()
	g.mu.Unlock()
	select {
	case <-w.ready:
		return leave, nil
	case <-ctx.Done():
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	select {
	case <-w.ready: // admitted just now
		return leave, nil
	default:
	}
	g.queue = slices.DeleteFunc(g.queue, func(other *gateWaiter) bool { return other == w })
	g.admit() // those behind may fit
	return nil, ctx.Err()
}

func (g *gate) leave(weight int64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.free += weight
	g.admit()
}

// admit lets in what fits, in order. The caller holds mu.
func (g *gate) admit() {
	for len(g.queue) > 0 && g.queue[0].weight <= g.free {
		w := g.queue[0]
		g.free -= w.weight
		g.queue = g.queue[1:]
		close(w.ready)
	}
}

// parsePayload decompresses, checks and prepares a payload of peek.size bytes, in the turn of its
// network. It writes nothing.
// Of a member name that the body repeats, the last one counts, in what it returns and in what is
// stored (docs/specs/collect-payload.md).
func (s *Service) parsePayload(ctx context.Context, body *requestBody, peek payloadPeek, receivedAt time.Time) (*contract.CollectPayload, *preparedPayload, error) {
	leave, err := s.parse(ctx, s.cfg.Limits.parseWeight(peek.values, peek.size))
	if err != nil {
		return nil, nil, err
	}
	defer leave()
	text, err := body.bytes(peek.size)
	if err != nil {
		return nil, nil, err
	}
	p, stored, err := s.decodePayload(text)
	if err != nil {
		return nil, nil, err
	}
	pp, err := s.preparePayload(ctx, p, stored, receivedAt)
	return p, pp, err
}

// payloadText is the canonical JSON of a payload as it is stored.
type payloadText struct {
	lines []byte // its signal records, one a line
	doc   []byte // the payload without the data of its inline blobs, and a line feed
	// size is what the payload limits count (store.Segment.Bytes): the larger of the body's
	// decompressed size and the size of its canonical form, which is what ingest stores
	// (docs/specs/collect-payload.md, "Limits"). A number spelled 1e20 counts its 21 digits.
	size int64
}

// decodePayload checks the text of a payload against the limits and the schema, and decodes it.
func (s *Service) decodePayload(text []byte) (*contract.CollectPayload, *payloadText, error) {
	invalid := func(format string, args ...any) error {
		return fail(http.StatusBadRequest, "invalid-payload", format, args...)
	}
	if err := canonjson.CheckDepth(text, MaxPayloadDepth); err != nil {
		return nil, nil, invalid("the payload is not I-JSON: %v", err)
	}
	value, err := decodeRounded(text)
	if err != nil {
		return nil, nil, invalid("%v", err)
	}
	doc, _ := value.(map[string]any)
	if err := s.checkPayloadLimits(doc); err != nil {
		return nil, nil, err
	}
	if err := checkStrings(doc, s.cfg.Limits.MaxString); err != nil {
		return nil, nil, err
	}
	if err := checkLengths(doc); err != nil {
		return nil, nil, invalid("%v", err)
	}
	if err := s.v.ValidateValue(SchemaCollectPayload, value); err != nil {
		return nil, nil, invalid("%v", err)
	}
	p, stored, err := canonicalPayload(doc)
	if err != nil {
		return nil, nil, invalid("%v", err)
	}
	stored.size = max(stored.size, int64(len(text)))
	return p, stored, nil
}

// canonicalPayload writes a decoded payload in canonical form, each part of it once, and decodes
// the typed payload from that: of a member name that the body repeated only the last is left,
// where encoding/json would mix the repeated arrays and objects of the body.
func canonicalPayload(doc map[string]any) (*contract.CollectPayload, *payloadText, error) {
	doc = maps.Clone(doc)
	stored := &payloadText{}
	var lines bytes.Buffer
	signals := slices.Clone(list(doc, "signals"))
	for i, sig := range signals {
		text, err := canonjson.Marshal(sig)
		if err != nil {
			return nil, nil, err
		}
		signals[i] = canonjson.Text(text)
		lines.Write(text)
		lines.WriteByte('\n')
	}
	stored.lines, doc["signals"] = lines.Bytes(), signals
	blobs := slices.Clone(list(doc, "blobs"))
	data := make([]string, len(blobs)) // of the inline ones, which the stored document leaves out
	for i, v := range blobs {
		blob, _ := v.(map[string]any)
		text, isText := str(blob, "data")
		if blob["encoding"] != "base64" || !isText {
			continue
		}
		canon, err := canonjson.Marshal(text)
		if err != nil {
			return nil, nil, err
		}
		// A blob object has other members, so its data adds one comma.
		stored.size += int64(len(`,"data":`) + len(canon))
		blob = maps.Clone(blob)
		delete(blob, "data")
		blobs[i], data[i] = blob, text
	}
	if doc["blobs"] != nil {
		doc["blobs"] = blobs
	}
	var err error
	if stored.doc, err = canonjson.Line(doc); err != nil {
		return nil, nil, err
	}
	stored.size += int64(len(stored.doc) - 1)
	p := &contract.CollectPayload{}
	if err := json.Unmarshal(stored.doc, p); err != nil {
		return nil, nil, err
	}
	for i, text := range data {
		if text != "" {
			p.Blobs[i].Data = text
		}
	}
	return p, stored, nil
}

// checkLengths refuses a payload with an array that is longer than its schema allows and that
// checkPayloadLimits does not know. The schema library goes on into an array that is too long, and
// keeps an error for each of its elements.
func checkLengths(doc map[string]any) error {
	grants := list(doc, "grantedPermissions")
	if n := len(grants); n > 64 {
		return fmt.Errorf("grantedPermissions has %d elements, more than 64", n)
	}
	for i, v := range grants { // the schema library compares each with each, deeply
		if _, ok := v.(string); !ok {
			return fmt.Errorf("grantedPermissions[%d] is not a string", i)
		}
	}
	for i, v := range list(doc, "signals") {
		sig, _ := v.(map[string]any)
		if n := len(list(sig, "blobRefs")); n > 32 {
			return fmt.Errorf("signals[%d].blobRefs has %d elements, more than 32", i, n)
		}
	}
	return nil
}

// checkStrings refuses a payload with a string of more than most bytes, other than in what the
// browser measured (the raw values and the errors of signals), the page's address and the data of
// blobs: the others are copied into the session's records and its manifest.
func checkStrings(doc map[string]any, most int) error {
	var walk func(v any, path string, skip ...string) error
	walk = func(v any, path string, skip ...string) error {
		switch v := v.(type) {
		case string:
			if len(v) > most {
				return fail(http.StatusRequestEntityTooLarge, "too-large", "%s: %d bytes exceed the limit of %d", path, len(v), most)
			}
		case []any:
			for _, item := range v {
				if err := walk(item, path, skip...); err != nil {
					return err
				}
			}
		case map[string]any:
			for name, item := range v {
				if slices.Contains(skip, name) {
					continue
				}
				if err := walk(item, path, skip...); err != nil {
					return err
				}
			}
		}
		return nil
	}
	for name, v := range doc {
		var skip []string
		switch name {
		case "page": // a path is as long as it is, and percent-encoded
			continue
		case "signals":
			skip = []string{"raw", "rawRuns", "err"}
		case "blobs":
			skip = []string{"data"}
		}
		if err := walk(v, name[:min(len(name), 32)], skip...); err != nil {
			return err
		}
	}
	return nil
}
